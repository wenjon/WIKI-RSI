/**
 * v0.9 资料请求与自助上传（business-user-material-request）。
 *
 * 单一事实源：资料请求的状态流转全部集中在本模块，每次流转写审计并追加通知（能发送时）。
 * 状态机：requested → notified → uploaded → validating → linked → closed / cancelled
 *
 * 技术校验（类型/大小/哈希/内容可读性/上传人/关联请求）在本模块自动完成；
 * 内容质量不在这里人工审核，交给周期扫描或手动扫描发现（+后续由周期/手动扫描发现）。
 *
 * 注意：本文件与 notify.mjs 存在刻意保留的循环引用，跨模块调用都发生在函数内部，运行期安全。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, workPaths, writeJson } from './state.mjs';
import { auditAction, resolveRole } from './users.mjs';
import { buildNotificationContent, notificationConfig, sendNotification } from './notify.mjs';

export const REQUEST_STATES = ['requested', 'notified', 'uploaded', 'validating', 'linked', 'closed', 'cancelled'];
export const ALLOWED_EXTENSIONS = ['docx', 'md', 'pptx', 'pdf', 'xlsx'];
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const UPLOADABLE_STATES = ['requested', 'notified'];
const CANCELLABLE_STATES = ['requested', 'notified', 'uploaded', 'validating'];
const LINKABLE_STATES = ['validating'];
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46]);

function requestsFile(workDir) {
  return workPaths(workDir).materialRequests;
}

function fail(message, code, detail = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, detail);
  return error;
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) throw fail('时间格式不正确', 'INVALID_TIME');
  return date;
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function loadRequests(workDir) {
  const raw = readJson(requestsFile(workDir), null);
  const requests = raw && typeof raw === 'object' && Array.isArray(raw.requests) ? raw.requests : [];
  return { version: (raw && raw.version) ?? 1, requests };
}

function saveRequests(workDir, requests) {
  writeJson(requestsFile(workDir), {
    version: 1,
    updated_at: new Date().toISOString(),
    requests,
  });
}

/** 读取资料请求集合；缺文件时返回 { version: 1, requests: [] }。 */
export function readMaterialRequests(workDir) {
  const loaded = loadRequests(workDir);
  return { version: loaded.version, requests: loaded.requests };
}

/** 按 id 取单个资料请求，不存在返回 null。 */
export function getMaterialRequest(workDir, id) {
  return loadRequests(workDir).requests.find((request) => request.request_id === id) ?? null;
}

function nextRequestId(requests) {
  const used = new Set(requests.map((request) => request.request_id));
  let number = requests.length + 1;
  const maxUsed = requests
    .map((request) => Number(String(request.request_id ?? '').match(/^mr-(\d+)$/)?.[1] ?? 0))
    .reduce((max, value) => Math.max(max, value), 0);
  number = Math.max(number, maxUsed + 1);
  let id = `mr-${String(number).padStart(4, '0')}`;
  while (used.has(id)) {
    number += 1;
    id = `mr-${String(number).padStart(4, '0')}`;
  }
  return id;
}

function appendHistory(request, { status, actor, at, note = null, detail = null }) {
  request.history = [...(request.history ?? []), {
    status,
    at,
    actor: actor ?? null,
    note: note ?? null,
    detail: detail ?? null,
  }];
  request.status = status;
  request.updated_at = at;
}

function plainNotify(workDir, { subject, body, kind = 'info', object, to = null, now, transport = null }) {
  try {
    return sendNotification(workDir, { channel: 'email', to, subject, body, kind, object, now, transport });
  } catch {
    return null;
  }
}

/** 把资料请求回写到决策窗口状态（只写链接，不改变投影规则本身）。 */
function linkDecisionWindowItem(workDir, { itemId, requestId }) {
  if (!itemId) return;
  const file = workPaths(workDir).decisionWindow;
  const raw = readJson(file, null);
  const state = raw && typeof raw === 'object' ? raw : { version: 1, items: {} };
  if (!state.items || typeof state.items !== 'object') state.items = {};
  const existing = state.items[itemId] && typeof state.items[itemId] === 'object' ? state.items[itemId] : {};
  state.version = state.version ?? 1;
  state.items[itemId] = {
    // state 保持信息性：没有存量时按“仍有缺失”记录，实际投影仍由 decision-window.mjs 决定。
    state: existing.state ?? 'still_missing',
    decision: existing.decision ?? null,
    material_request_id: requestId,
    sla: existing.sla ?? null,
  };
  state.updated_at = new Date().toISOString();
  writeJson(file, state);
}

/**
 * 创建资料请求：关联缺口/决策项，给出截止时间，通知知识 Owner，状态推进到 notified。
 */
export function createMaterialRequest(workDir, {
  title,
  description = null,
  gap_id = null,
  decision_item_id = null,
  page_id = null,
  claim_id = null,
  query = null,
  candidate_id = null,
  owner = 'owner',
  actor = null,
  delegated = false,
  now = new Date(),
} = {}) {
  const cleanTitle = textOr(title, null);
  if (!cleanTitle) throw fail('资料请求的标题不能为空', 'INVALID_TITLE');
  const at = toDate(now).toISOString();
  const loaded = loadRequests(workDir);
  const config = notificationConfig(workDir);
  const requestId = nextRequestId(loaded.requests);
  const resolved = resolveRole(workDir, actor);
  const dueAt = new Date(new Date(at).getTime() + config.sla_hours * 3_600_000).toISOString();
  const request = {
    request_id: requestId,
    title: cleanTitle,
    description: textOr(description, null),
    gap_id: textOr(gap_id, null),
    decision_item_id: textOr(decision_item_id, null),
    page_id: textOr(page_id, null),
    claim_id: textOr(claim_id, null),
    query: textOr(query, null),
    candidate_id: textOr(candidate_id, null),
    owner: textOr(owner, 'owner'),
    // 代发起：系统用户为他人创建时为 true；业务用户自建恒为 false。
    delegated: Boolean(delegated),
    status: 'requested',
    created_at: at,
    updated_at: at,
    created_by: resolved.actor,
    due_at: dueAt,
    sla_hours: config.sla_hours,
    history: [],
    notifications: [],
    upload: null,
    uploads: [],
    link: null,
    cancel: null,
  };
  appendHistory(request, { status: 'requested', actor: resolved.actor, at, note: '创建资料请求' });

  const content = buildNotificationContent('material_request', {
    title: cleanTitle,
    description: request.description,
    owner: request.owner,
    due_at: dueAt,
    request_id: requestId,
  });
  const sent = [];
  const email = sendNotification(workDir, {
    channel: 'email',
    to: request.owner,
    subject: content.subject,
    body: content.body,
    kind: 'material_request',
    object: requestId,
    now: at,
  });
  sent.push(email);
  if (config.channels.im.enabled) {
    sent.push(sendNotification(workDir, {
      channel: 'im',
      to: config.channels.im.to ?? request.owner,
      subject: content.subject,
      body: content.body,
      kind: 'material_request',
      object: requestId,
      now: at,
    }));
  }
  request.notifications = sent.map((item) => item.notification.notification_id);
  request.notification_status = sent.some((item) => item.ok) ? 'sent' : 'failed';
  appendHistory(request, {
    status: 'notified',
    actor: resolved.actor,
    at,
    note: `已通过${sent.map((item) => item.notification.channel).join('、') || '邮件'}通知 ${request.owner}`,
    detail: { notifications: request.notifications, notification_status: request.notification_status },
  });

  loaded.requests.push(request);
  saveRequests(workDir, loaded.requests);
  linkDecisionWindowItem(workDir, { itemId: request.decision_item_id, requestId });
  auditAction(workDir, {
    actor: resolved.actor,
    action: 'material-request.create',
    object: requestId,
    detail: {
      title: cleanTitle,
      gap_id: request.gap_id,
      decision_item_id: request.decision_item_id,
      owner: request.owner,
      delegated: request.delegated,
      due_at: dueAt,
      notifications: request.notifications,
    },
  });
  return { ok: true, request };
}

/**
 * 双视角隔离：view='business' 只看自己的请求（actor 为 null 时按缺省业务用户 owner）；
 * view='system' 看全部。界面层据此分门户展示。
 */
export function listMaterialRequests(workDir, { view = 'system', actor = null } = {}) {
  const { requests } = loadRequests(workDir);
  if (view === 'business') {
    const who = actor ?? 'owner';
    return requests.filter((request) => request.owner === who);
  }
  return requests;
}

function splitFilename(filename) {
  const base = String(filename ?? '');
  const last = base.split(/[\\/]/).pop() ?? '';
  const dot = last.lastIndexOf('.');
  const rawExt = dot > 0 ? last.slice(dot + 1) : '';
  const rawStem = dot > 0 ? last.slice(0, dot) : last;
  const stem = rawStem
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\w\-\u4e00-\u9fff]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80) || 'upload';
  const ext = rawExt.replace(/[^\w]/g, '').toLowerCase().slice(0, 10);
  return { stem, ext };
}

function decodeContent(content) {
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (typeof content === 'string') {
    const payload = content.replace(/^data:[^,]*;base64,/, '');
    return Buffer.from(payload, 'base64');
  }
  throw fail('上传内容格式不正确：需要文件内容（Buffer）或以 base64 编码的字符串', 'INVALID_CONTENT');
}

function checkMagic(ext, buffer) {
  if (ext === 'pdf') return buffer.length >= 4 && buffer.subarray(0, 4).equals(PDF_MAGIC);
  if (ext === 'docx' || ext === 'pptx' || ext === 'xlsx') return buffer.length >= 4 && buffer.subarray(0, 4).equals(ZIP_MAGIC);
  if (ext === 'md') {
    const text = buffer.toString('utf8');
    // 往返编码一致才认为是可解码的文本，且不能是空内容。
    return text.trim().length > 0 && Buffer.from(text, 'utf8').equals(buffer);
  }
  return false;
}

function buildValidation({ ext, buffer, actor, request }) {
  const typeOk = ALLOWED_EXTENSIONS.includes(ext);
  const sizeOk = buffer.length > 0 && buffer.length <= MAX_UPLOAD_BYTES;
  const contentOk = checkMagic(ext, buffer);
  const checks = [
    { name: '文件类型', ok: typeOk, detail: typeOk ? `${ext} 在允许的格式内` : `不在允许的格式内：${ext || '未知'}` },
    { name: '文件大小', ok: sizeOk, detail: `${buffer.length} 字节（上限 ${MAX_UPLOAD_BYTES} 字节）` },
    { name: '文件内容', ok: contentOk, detail: contentOk ? '文件内容可以正常读取' : '文件内容无法识别，可能已损坏或扩展名与实际内容不符' },
    {
      name: '上传人',
      ok: Boolean(actor),
      detail: actor ? `由 ${actor} 上传` : '缺少上传人信息',
    },
    {
      name: '关联请求',
      ok: Boolean(request?.request_id),
      detail: request ? `已关联到资料请求 ${request.request_id}` : '没有关联到资料请求',
    },
  ];
  return { valid: checks.every((item) => item.ok), checks };
}

function saveUpload(workDir, requestId, stem, ext, buffer) {
  const p = workPaths(workDir);
  const dir = path.join(p.uploads, requestId);
  fs.mkdirSync(dir, { recursive: true });
  let filename = ext ? `${stem}.${ext}` : stem;
  let candidate = path.join(dir, filename);
  let suffix = 2;
  while (fs.existsSync(candidate)) {
    filename = ext ? `${stem}-${suffix}.${ext}` : `${stem}-${suffix}`;
    candidate = path.join(dir, filename);
    suffix += 1;
  }
  // 再兜底校验一次：解析后的路径必须落在 uploads/<request_id>/ 内，防路径穿越。
  const resolvedDir = path.resolve(dir);
  const resolvedFile = path.resolve(candidate);
  if (!resolvedFile.startsWith(`${resolvedDir}${path.sep}`)) {
    throw fail('文件保存路径不合法', 'INVALID_FILENAME');
  }
  fs.writeFileSync(resolvedFile, buffer);
  const relative = path.relative(workDir, resolvedFile).split(path.sep).join('/');
  return { filename, absolutePath: resolvedFile, relativePath: relative };
}

/**
 * 知识 Owner 亲手上传：
 * - 只有可上传状态允许（否则 INVALID_STATE）；
 * - 类型白名单、大小上限、空文件分别给出明确原因；
 * - 文件名净化并保存到 uploads/<request_id>/ 下，绝不覆盖 wiki；
 * - 自动技术校验（类型/大小/哈希/内容可读性/上传人/关联请求），通过后 uploaded → validating。
 */
export function uploadMaterial(workDir, {
  requestId,
  filename,
  content,
  actor = null,
  delegated = false,
  now = new Date(),
} = {}) {
  const at = toDate(now).toISOString();
  const loaded = loadRequests(workDir);
  const request = loaded.requests.find((item) => item.request_id === requestId) ?? null;
  if (!request) throw fail(`资料请求不存在：${requestId ?? '未指定'}`, 'NOT_FOUND');
  if (!UPLOADABLE_STATES.includes(request.status)) {
    throw fail(`资料请求 ${requestId} 当前状态是 ${request.status}，此时不接受上传`, 'INVALID_STATE', { status: request.status });
  }
  if (!textOr(filename, null)) throw fail('上传文件缺少文件名', 'INVALID_FILENAME');

  const { stem, ext } = splitFilename(filename);
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    throw fail(`不支持这种文件类型（${ext || '未知'}）；只能上传 docx、md、pptx、pdf、xlsx`, 'UNSUPPORTED_TYPE', { extension: ext });
  }
  const buffer = decodeContent(content);
  if (buffer.length === 0) throw fail('上传的文件是空的，请选择有内容的文件', 'EMPTY_FILE');
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw fail(`文件太大：${(buffer.length / 1024 / 1024).toFixed(1)} MB，上限是 20 MB`, 'TOO_LARGE', { size: buffer.length });
  }

  const resolved = resolveRole(workDir, actor);
  const validation = buildValidation({ ext, buffer, actor: resolved.actor, request });
  if (!validation.valid) {
    const failed = validation.checks.filter((item) => !item.ok).map((item) => item.name).join('、');
    throw fail(`上传资料没通过自动检查（${failed}）`, 'VALIDATION_FAILED', { validation });
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const saved = saveUpload(workDir, requestId, stem, ext, buffer);
  const upload = {
    original_filename: String(filename),
    stored_filename: saved.filename,
    stored_path: saved.relativePath,
    size: buffer.length,
    sha256,
    uploaded_by: resolved.actor,
    uploaded_by_name: resolved.name,
    uploaded_at: at,
    delegated: Boolean(delegated),
    validation,
    // 内容质量不在这里人工审核：后续由周期/手动扫描发现。
    content_review: '内容质量不做人工审核，后续由周期扫描或手动扫描发现',
  };
  request.upload = upload;
  request.uploads = [...(request.uploads ?? []), upload];
  appendHistory(request, { status: 'uploaded', actor: resolved.actor, at, note: '文件已保存到隔离目录', detail: { sha256, size: buffer.length, stored_path: saved.relativePath } });
  appendHistory(request, { status: 'validating', actor: resolved.actor, at, note: '自动校验通过，等待接入知识库', detail: { checks: validation.checks } });
  saveRequests(workDir, loaded.requests);

  auditAction(workDir, {
    actor: resolved.actor,
    action: 'material.upload',
    object: requestId,
    detail: {
      status: 'uploaded',
      filename: upload.original_filename,
      stored_path: upload.stored_path,
      size: upload.size,
      sha256,
      delegated: upload.delegated,
    },
  });
  auditAction(workDir, {
    actor: resolved.actor,
    action: 'material.validate',
    object: requestId,
    detail: { status: 'validating', valid: validation.valid, checks: validation.checks.map((item) => ({ name: item.name, ok: item.ok })) },
  });

  const config = notificationConfig(workDir);
  plainNotify(workDir, {
    subject: `【资料已收到】${request.title}`,
    body: [
      `我们已收到资料请求 ${requestId} 的文件「${upload.original_filename}」，自动检查已通过。`,
      '接下来会把它接入知识库，处理结果会再通知您。',
      '提醒：文件内容的质量不在这里人工审核，会由后续的定期检查或手动检查来发现。',
    ].join('\n'),
    kind: 'info',
    object: requestId,
    to: request.owner,
    now: at,
  });
  return { ok: true, request, validation };
}

/** 把上传资料接入知识库：validating → linked，并记录同步/抽取结果。 */
export function linkMaterial(workDir, {
  requestId,
  syncResult = null,
  ingestResult = null,
  actor = null,
  now = new Date(),
} = {}) {
  const at = toDate(now).toISOString();
  const loaded = loadRequests(workDir);
  const request = loaded.requests.find((item) => item.request_id === requestId) ?? null;
  if (!request) throw fail(`资料请求不存在：${requestId ?? '未指定'}`, 'NOT_FOUND');
  if (!LINKABLE_STATES.includes(request.status)) {
    throw fail(`资料请求 ${requestId} 当前状态是 ${request.status}，不能接入知识库`, 'INVALID_STATE', { status: request.status });
  }
  const resolved = resolveRole(workDir, actor);
  request.link = {
    at,
    actor: resolved.actor,
    sync_result: syncResult ?? null,
    ingest_result: ingestResult ?? null,
  };
  appendHistory(request, { status: 'linked', actor: resolved.actor, at, note: '已接入知识库', detail: { sync_result: syncResult ?? null, ingest_result: ingestResult ?? null } });
  saveRequests(workDir, loaded.requests);
  auditAction(workDir, {
    actor: resolved.actor,
    action: 'material.link',
    object: requestId,
    detail: { status: 'linked', sync_result: syncResult ?? null, ingest_result: ingestResult ?? null },
  });
  plainNotify(workDir, {
    subject: `【资料已接入】${request.title}`,
    body: [
      `资料请求 ${requestId} 的文件已经接入知识库，关联的关系和结果都记录下来了。`,
      '如果后续检查发现内容还有问题，会和您确认。',
    ].join('\n'),
    kind: 'info',
    object: requestId,
    to: request.owner,
    now: at,
  });
  return { ok: true, request };
}

/** 取消资料请求：任意处理中状态 → cancelled，保留原因与审计。 */
export function cancelMaterialRequest(workDir, {
  requestId,
  actor = null,
  reason = null,
  now = new Date(),
} = {}) {
  const at = toDate(now).toISOString();
  const loaded = loadRequests(workDir);
  const request = loaded.requests.find((item) => item.request_id === requestId) ?? null;
  if (!request) throw fail(`资料请求不存在：${requestId ?? '未指定'}`, 'NOT_FOUND');
  if (!CANCELLABLE_STATES.includes(request.status)) {
    throw fail(`资料请求 ${requestId} 当前状态是 ${request.status}，不能取消`, 'INVALID_STATE', { status: request.status });
  }
  const resolved = resolveRole(workDir, actor);
  request.cancel = { at, actor: resolved.actor, reason: textOr(reason, null) };
  appendHistory(request, {
    status: 'cancelled',
    actor: resolved.actor,
    at,
    note: '取消资料请求',
    detail: { reason: request.cancel.reason },
  });
  saveRequests(workDir, loaded.requests);
  auditAction(workDir, {
    actor: resolved.actor,
    action: 'material-request.cancel',
    object: requestId,
    detail: { status: 'cancelled', reason: request.cancel.reason },
  });
  plainNotify(workDir, {
    subject: `【资料请求已取消】${request.title}`,
    body: [
      `资料请求 ${requestId} 已经取消${request.cancel.reason ? `，原因：${request.cancel.reason}` : ''}。`,
      '如果之后还需要这批资料，可以重新发起请求。',
    ].join('\n'),
    kind: 'info',
    object: requestId,
    to: request.owner,
    now: at,
  });
  return { ok: true, request };
}
