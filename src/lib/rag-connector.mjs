/**
 * v0.9 远程 RAG 知识库连接器（7.x）
 *
 * 远程知识库可以覆盖五类内容：页面（page）、问答（faq）、政策（policy）、
 * 术语表（glossary）、附件（attachment）。替换远程内容时优先调用远程接口；
 * 接口未配置或对方明确不支持时，降级为“手动上传”：先把内容放进临时暂存目录，
 * 再交给 connectors.mjs 的外部源同步走常规入库链路（raw/ → 索引 → Git 提交），
 * 绝不直接改写 wiki 页面。
 *
 * 所有路径统一取自 state.mjs 的 workPaths()，配置存放在
 * `.work/state/rag-sources.json`，降级记录追加在同一文件的 fallbacks 数组里，
 * 并同步写入审计事件（events.jsonl）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workPaths, readJson, writeJson, todayISO } from './state.mjs';
import { syncExternalSources } from './connectors.mjs';
import { ingestAll } from './ingest.mjs';
import { runScan } from './scanner.mjs';
import { auditAction } from './users.mjs';
import { loadStore } from './store.mjs';

/** 远程 RAG 内容五类。 */
export const RAG_CONTENT_CLASSES = ['page', 'faq', 'policy', 'glossary', 'attachment'];

/** 降级记录最多保留条数，避免状态文件无限增长。 */
const MAX_FALLBACKS = 50;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function slugify(text, fallback = 'doc') {
  const value = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return value || fallback;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function defaultContentClasses() {
  return Object.fromEntries(RAG_CONTENT_CLASSES.map((name) => [name, true]));
}

/** 配置默认值：接口未配置、五类内容默认全部允许替换。 */
function defaultRagConfig() {
  return {
    version: 1,
    api: { endpoint: null, token: null, enabled: false },
    content_classes: defaultContentClasses(),
    manual_upload_dir: null,
  };
}

function assertContentClass(contentClass) {
  if (!RAG_CONTENT_CLASSES.includes(contentClass)) {
    throw new Error(`不支持的内容分类：${contentClass}，可选：${RAG_CONTENT_CLASSES.join('、')}`);
  }
}

/**
 * 读取远程 RAG 配置。文件缺失或格式非法时返回默认值，不抛错。
 */
export function loadRagConfig(workDir) {
  const file = workPaths(workDir).ragSources;
  const raw = readJson(file, null);
  const base = defaultRagConfig();
  const config = {
    version: Number(raw?.version ?? base.version) || base.version,
    api: {
      endpoint: raw?.api?.endpoint ? String(raw.api.endpoint) : null,
      token: raw?.api?.token ? String(raw.api.token) : null,
      enabled: raw?.api?.enabled === true,
    },
    content_classes: { ...base.content_classes },
    manual_upload_dir: raw?.manual_upload_dir ? String(raw.manual_upload_dir) : null,
  };
  for (const name of RAG_CONTENT_CLASSES) {
    if (raw?.content_classes && typeof raw.content_classes[name] === 'boolean') {
      config.content_classes[name] = raw.content_classes[name];
    }
  }
  if (Array.isArray(raw?.fallbacks)) config.fallbacks = raw.fallbacks.slice(-MAX_FALLBACKS);
  return config;
}

/**
 * 保存远程 RAG 配置。未显式传入 fallbacks 时保留文件里已有的降级记录，
 * 避免保存其它字段时把降级审计悄悄清空。
 */
export function saveRagConfig(workDir, config = {}) {
  const file = workPaths(workDir).ragSources;
  const existing = readJson(file, null);
  const base = defaultRagConfig();
  const contentClasses = { ...base.content_classes };
  for (const name of RAG_CONTENT_CLASSES) {
    if (typeof config?.content_classes?.[name] === 'boolean') {
      contentClasses[name] = config.content_classes[name];
    }
  }
  const fallbacks = Array.isArray(config?.fallbacks)
    ? config.fallbacks
    : (Array.isArray(existing?.fallbacks) ? existing.fallbacks : []);
  const payload = {
    version: Number(config?.version ?? base.version) || base.version,
    updated_at: toIso(config?.updated_at ?? new Date()),
    api: {
      endpoint: config?.api?.endpoint ? String(config.api.endpoint) : null,
      token: config?.api?.token ? String(config.api.token) : null,
      enabled: config?.api?.enabled === true,
    },
    content_classes: contentClasses,
    manual_upload_dir: config?.manual_upload_dir ? String(config.manual_upload_dir) : null,
    fallbacks: fallbacks.slice(-MAX_FALLBACKS),
  };
  writeJson(file, payload);
  return payload;
}

/**
 * 内置远程接口连接器：按配置的 endpoint/token 调用远程 RAG 服务。
 * replace() 用于内容替换，search() 用于联合查询召回；可用 fetchImpl 注入测试替身。
 */
export function createRagApiConnector(workDir, { fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  const config = loadRagConfig(workDir);
  const endpoint = String(config.api?.endpoint ?? '').replace(/\/+$/, '');
  const token = config.api?.token ?? null;

  async function post(pathname, payload) {
    if (typeof fetchImpl !== 'function') throw new Error('当前环境缺少访问远程接口的能力');
    const res = await fetchImpl(`${endpoint}${pathname}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      throw new Error(`远程知识库接口返回失败：HTTP ${res?.status ?? 'unknown'}`);
    }
    try {
      return await res.json();
    } catch {
      return {};
    }
  }

  return {
    supports() {
      return Boolean(endpoint) && config.api?.enabled !== false;
    },
    async replace({ contentClass = 'page', items = [], now = new Date() } = {}) {
      const data = await post('/replace', {
        content_class: contentClass,
        items: Array.isArray(items) ? items : [],
        at: toIso(now),
      });
      return {
        ok: data?.ok !== false,
        staged: Array.isArray(data?.staged) ? data.staged : (Array.isArray(data?.items) ? data.items : []),
      };
    },
    async search({ query, question = query, k = 8 } = {}) {
      const data = await post('/query', { query: question ?? '', k });
      const results = Array.isArray(data?.results) ? data.results
        : (Array.isArray(data?.items) ? data.items : []);
      return { results };
    },
  };
}

function normalizeApiStaged(raw, contentClass, at) {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((item) => {
    const title = String(item?.title ?? item?.page_title ?? item?.url ?? '远程内容').trim();
    return {
      content_class: contentClass,
      title,
      url: item?.url ? String(item.url) : null,
      doc_id: item?.doc_id ? String(item.doc_id) : `RAG-${slugify(title || contentClass)}`,
      authority: item?.authority ? String(item.authority) : 'external',
      at,
    };
  });
}

/**
 * 通过远程接口替换内容。未配置接口、内容分类被关闭或连接器明确不支持时，
 * 返回 supported:false 与明确的 fallback_reason，绝不抛错，交由调用方降级。
 */
export async function replaceViaApi(workDir, {
  contentClass = 'page',
  items = [],
  connector = null,
  now = new Date(),
} = {}) {
  assertContentClass(contentClass);
  const at = toIso(now);
  const config = loadRagConfig(workDir);
  const base = { supported: false, ok: false, mode: 'api', staged: [], fallback_reason: null };

  if (config.content_classes?.[contentClass] === false) {
    return { ...base, fallback_reason: 'content_class_disabled' };
  }
  if (!config.api?.endpoint || config.api.enabled === false) {
    return { ...base, fallback_reason: 'api_not_configured' };
  }

  const active = connector ?? createRagApiConnector(workDir);
  if (!active || typeof active.replace !== 'function'
    || (typeof active.supports === 'function' && active.supports() === false)) {
    return { ...base, fallback_reason: 'api_unsupported' };
  }

  try {
    const replaced = await active.replace({
      contentClass,
      items: Array.isArray(items) ? items : [],
      now: at,
    });
    if (replaced && replaced.ok === false) {
      return { ...base, fallback_reason: String(replaced.reason ?? 'api_rejected') };
    }
    const staged = normalizeApiStaged(replaced?.staged ?? replaced?.items ?? items, contentClass, at);
    auditAction(workDir, {
      action: 'rag.replace',
      object: contentClass,
      result: 'ok',
      detail: { mode: 'api', staged: staged.length },
    });
    return { supported: true, ok: true, mode: 'api', staged, fallback_reason: null };
  } catch (error) {
    // 接口调用失败同样进入降级路径，并把原因带回去，避免静默丢失内容。
    return { ...base, fallback_reason: `api_error:${error?.message ?? 'unknown'}` };
  }
}

function safeFileName(filename, title) {
  const raw = String(filename ?? '').trim() || `${slugify(title ?? 'rag-upload', 'rag-upload')}.md`;
  const base = path.basename(raw).replace(/[^\w\u4e00-\u9fa5.-]+/g, '-').replace(/^-+/, '');
  const name = base || 'rag-upload.md';
  return /\.(md|txt)$/i.test(name) ? name : `${name}.md`;
}

/**
 * 手动替换：把内容写入临时暂存目录，再交给外部源同步走常规入库链路。
 * 只产出 raw/ 文档与索引，不直接写 wiki 页面。
 */
export async function manualReplace(workDir, {
  contentClass = 'page',
  filename = null,
  content = null,
  title = null,
  authority = 'internal',
  now = new Date(),
} = {}) {
  assertContentClass(contentClass);
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('手动替换需要提供非空的内容');
  }
  const at = toIso(now);
  const p = workPaths(workDir);
  const config = loadRagConfig(workDir);
  if (config.content_classes?.[contentClass] === false) {
    return {
      ok: false,
      mode: 'manual',
      staged: [],
      steps: [{ name: 'sync', ok: false, detail: `内容分类 ${contentClass} 已关闭，不能替换` }],
    };
  }

  // 暂存目录默认放在 .work/staging 下；若配置了 manual_upload_dir 则按配置走。
  const stagingBase = config.manual_upload_dir
    ? path.resolve(workDir, config.manual_upload_dir)
    : p.staging;
  fs.mkdirSync(stagingBase, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(stagingBase, 'rag-manual-'));
  const stagedName = safeFileName(filename, title);
  const stagedPath = path.join(stagingDir, stagedName);
  fs.writeFileSync(stagedPath, content, 'utf8');

  const docTitle = String(title ?? '').trim() || stagedName.replace(/\.(md|txt)$/i, '');
  let syncResult;
  try {
    syncResult = await syncExternalSources(workDir, {
      sources: [{ type: 'local', path: stagingDir, title: docTitle, authority }],
      today: todayISO(),
      now: at,
    });
  } catch (error) {
    return {
      ok: false,
      mode: 'manual',
      staged: [],
      steps: [{ name: 'sync', ok: false, detail: `暂存内容同步失败：${error?.message ?? 'unknown'}` }],
    };
  }

  const synced = Array.isArray(syncResult?.synced) ? syncResult.synced : [];
  const errors = Array.isArray(syncResult?.errors) ? syncResult.errors : [];
  const ok = errors.length === 0;
  const detail = synced.length > 0
    ? `已暂存并经常规外部源同步入库 ${synced.length} 篇：${synced.map((d) => d.doc_id).join('、')}`
    : `同步完成，但没有产生新文档${syncResult?.skipped?.length ? `（内容未变化：${syncResult.skipped.map((d) => d.doc_id).join('、')}）` : ''}`;
  const staged = synced.length > 0
    ? synced.map((doc) => ({
      content_class: contentClass,
      title: doc.title,
      doc_id: doc.doc_id,
      version: doc.version,
      path: doc.path,
      authority,
      at,
    }))
    : [{
      content_class: contentClass,
      title: docTitle,
      doc_id: syncResult?.skipped?.[0]?.doc_id ?? null,
      version: null,
      path: `staging/${path.basename(stagingDir)}/${stagedName}`,
      authority,
      at,
    }];

  auditAction(workDir, {
    action: 'rag.manual-upload',
    object: contentClass,
    result: ok ? 'ok' : 'failed',
    detail: { filename: stagedName, staged: staged.map((item) => item.doc_id) },
  });

  return {
    ok,
    mode: 'manual',
    staged,
    steps: [{ name: 'sync', ok, detail: errors.length ? `${detail}；错误：${errors.map((e) => e.error).join('、')}` : detail }],
  };
}

/**
 * 记录一次降级：写入 .work/state/rag-sources.json 的 fallbacks 数组，
 * 同时追加同目录的 rag-fallbacks.jsonl（两处内容保持一致），并写审计事件。
 */
export function recordFallback(workDir, { reason, detail = null, at = new Date() } = {}) {
  const entry = {
    reason: String(reason ?? 'unknown'),
    detail: detail === null || detail === undefined ? null : String(detail),
    at: toIso(at),
  };
  const config = loadRagConfig(workDir);
  const fallbacks = [...(config.fallbacks ?? []), entry].slice(-MAX_FALLBACKS);
  config.fallbacks = fallbacks;
  saveRagConfig(workDir, config);
  const fallbackLog = path.join(path.dirname(workPaths(workDir).ragSources), 'rag-fallbacks.jsonl');
  fs.mkdirSync(path.dirname(fallbackLog), { recursive: true });
  fs.appendFileSync(fallbackLog, `${JSON.stringify(entry)}\n`, 'utf8');
  auditAction(workDir, {
    action: 'rag.fallback',
    object: entry.reason,
    result: 'degraded',
    detail: { reason: entry.reason, detail: entry.detail, at: entry.at },
  });
  return entry;
}

/**
 * 远程内容替换总入口：
 *   1. 先尝试远程接口；
 *   2. 接口不可用时降级手动上传，并记录 fallback_reason；
 *   3. 随后依次执行 ingestAll 与 nightly 扫描，逐步记录 ok/detail。
 * 单步失败不会掩盖前序成功，返回值里每一步都与实际结果对应。
 */
export async function replaceRemoteContent(workDir, options = {}) {
  const {
    contentClass = 'page',
    items = [],
    filename = null,
    content = null,
    title = null,
    authority = 'internal',
    connector = null,
    now = new Date(),
  } = options;
  const at = toIso(now);
  const atDate = new Date(at);

  const api = await replaceViaApi(workDir, { contentClass, items, connector, now: atDate });
  let mode;
  let fallbackReason = null;
  let staged = [];
  let syncStep;

  if (api.supported) {
    mode = 'api';
    staged = api.staged ?? [];
    syncStep = {
      name: 'sync',
      ok: api.ok === true,
      detail: api.ok
        ? `已通过远程接口替换 ${staged.length} 条内容（分类：${contentClass}）`
        : `远程接口替换失败：${api.fallback_reason ?? 'unknown'}`,
    };
    if (!api.ok) fallbackReason = api.fallback_reason ?? null;
  } else {
    mode = 'manual';
    fallbackReason = api.fallback_reason ?? 'api_not_configured';
    recordFallback(workDir, {
      reason: fallbackReason,
      detail: `内容分类 ${contentClass} 的远程接口不可用，已改用手动上传走常规入库`,
      at: atDate,
    });
    try {
      const manual = await manualReplace(workDir, {
        contentClass,
        filename,
        content,
        title,
        authority,
        now: atDate,
      });
      staged = manual.staged ?? [];
      const found = (manual.steps ?? []).find((step) => step.name === 'sync');
      syncStep = found ?? { name: 'sync', ok: manual.ok === true, detail: '手动上传未返回同步结果' };
    } catch (error) {
      syncStep = { name: 'sync', ok: false, detail: `手动上传失败：${error?.message ?? 'unknown'}` };
      staged = [];
    }
  }

  // 入库：把 raw/ 新文档转成知识库页面与事实账本。
  let ingestStep;
  try {
    const ingested = await ingestAll(workDir);
    ingestStep = {
      name: 'ingest',
      ok: true,
      detail: `入库完成：处理 ${ingested?.summary?.total ?? 0} 篇，更新 ${ingested?.summary?.ingested ?? 0} 篇，跳过 ${ingested?.summary?.skipped ?? 0} 篇`,
    };
  } catch (error) {
    ingestStep = { name: 'ingest', ok: false, detail: `入库失败：${error?.message ?? 'unknown'}` };
  }

  // 扫描：nightly 层级、手动触发，产出的候选仍走既有评审门禁。
  let scanStep;
  try {
    const scanned = runScan(workDir, { tier: 'nightly', trigger: 'manual', now: atDate });
    scanStep = {
      name: 'scan',
      ok: scanned?.status === 'success',
      detail: `扫描状态 ${scanned?.status ?? 'unknown'}：扫描 ${scanned?.pages_scanned ?? 0} 个页面，发现 ${scanned?.gaps_detected ?? 0} 个缺口，生成 ${scanned?.candidates_created ?? 0} 个候选`,
    };
  } catch (error) {
    scanStep = { name: 'scan', ok: false, detail: `扫描失败：${error?.message ?? 'unknown'}` };
  }

  return {
    ok: syncStep.ok === true,
    mode,
    fallback_reason: fallbackReason,
    staged,
    steps: [syncStep, ingestStep, scanStep],
  };
}

/** 远程来源废止记录文件（与 rag-sources.json 同目录）。 */
const DEPRECATION_FILE = 'rag-deprecations.jsonl';

function deprecationsFile(workDir) {
  return path.join(path.dirname(workPaths(workDir).ragSources), DEPRECATION_FILE);
}

/** 读取全部远程来源废止记录。 */
export function readRagDeprecations(workDir) {
  const file = deprecationsFile(workDir);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

/**
 * 7.4 远程来源废止：标记对应 raw 文档过期，列出受影响页面，给出重编译建议。
 * 只标记状态与给出建议，不替换页面正文；重新抽取仍需走候选审核与 Git。
 */
export function deprecateRemoteContent(workDir, { docId = null, reason = null, actor = null, now = new Date() } = {}) {
  const docIdValue = String(docId ?? '').trim();
  if (!docIdValue) {
    const error = new Error('需要提供要废止的远程来源 doc_id');
    error.code = 'INVALID_DOC_ID';
    throw error;
  }
  const at = toIso(now);
  const p = workPaths(workDir);
  const store = loadStore(workDir);
  const affected = [];
  const pages = store?.pages instanceof Map ? store.pages : new Map();
  for (const page of pages.values()) {
    const sources = Array.isArray(page.sources) ? page.sources : [];
    const linked = sources.some((source) => String(source?.doc_id ?? source?.docId ?? '') === docIdValue);
    if (linked) affected.push({ page_id: page.id, title: page.title ?? page.id });
  }

  const rawIndex = readJson(p.rawIndex, { docs: [] });
  const rawDocs = Array.isArray(rawIndex.docs) ? rawIndex.docs : [];
  const rawDoc = rawDocs.find((doc) => String(doc?.doc_id ?? '') === docIdValue) ?? null;
  if (rawDoc) {
    rawDoc.status = 'deprecated';
    rawDoc.deprecated_at = at;
    rawDoc.deprecation_reason = String(reason ?? '').trim() || null;
    writeJson(p.rawIndex, { ...rawIndex, docs: rawDocs });
  }

  const suggestion = {
    message: affected.length
      ? `远程来源 ${docIdValue} 已废止，本地有 ${affected.length} 个页面依赖它。建议先跑一次扫描确认影响，再按需重新抽取或替换来源。`
      : `远程来源 ${docIdValue} 已废止，本地暂未发现依赖页面。建议跑一次扫描确认后再归档。`,
    actions: [
      { name: 'scan', hint: '扫描受影响页面并生成候选' },
      { name: 'ingest', hint: '按新来源重新抽取页面' },
    ],
    pages: affected.map((page) => page.page_id),
  };

  const record = {
    doc_id: docIdValue,
    reason: String(reason ?? '').trim() || null,
    at,
    actor: actor ?? null,
    affected_pages: affected.map((page) => page.page_id),
    suggestion,
  };
  const file = deprecationsFile(workDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);

  auditAction(workDir, {
    actor,
    action: 'rag.deprecate',
    object: docIdValue,
    result: 'ok',
    detail: { reason: record.reason, affected_pages: record.affected_pages },
  });

  return { ok: true, deprecation: record };
}
