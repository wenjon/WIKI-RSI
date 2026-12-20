/**
 * v0.9 告知与通知（decision-window 的通知部分）。
 *
 * 约定：
 * - 邮件是必选通道，配置里不允许关闭；IM 是“具备时”通道，缺省关闭。
 * - 发送失败不抛错，返回 ok:false 并把原因写进 notification.error，供界面提示。
 * - 所有通知只是“记录发送尝试”：内置 transport 不真的发邮件/消息（零外部依赖），
 *   测试或集成时可注入 transport。
 * - 话术一律平白：说清楚“要做什么、什么时候截止、不做会怎样”，不使用技术术语。
 *
 * 注意：本文件与 decision-window.mjs / material-request.mjs 存在循环引用。
 * 循环是刻意保留的：顶层只声明常量与函数，所有跨模块调用都发生在函数内部，
 * Node.js ESM 的函数声明会先于模块执行完成初始化，因此运行期安全。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJson, workPaths, writeJson } from './state.mjs';
import { auditAction } from './users.mjs';
import { buildDecisionWindow } from './decision-window.mjs';
import { readMaterialRequests } from './material-request.mjs';

export const CHANNELS = ['email', 'im'];

const CONFIG_NAME = 'notify-config.json';
const DEFAULT_CONFIG = {
  version: 1,
  channels: {
    email: { enabled: true, to: 'maintainer@wiki-rsi.local' },
    im: { enabled: false, to: null },
  },
  sla_hours: 24,
  escalate_after_hours: 48,
  escalate_to: null,
};

const SUBJECT_PREFIX = {
  decision_required: '【请确认】',
  material_request: '【请补充资料】',
  sla_reminder: '【再次提醒】',
  escalation: '【需要升级处理】',
  claimed: '【已有人认领】',
  auto_updated: '【已自动更新】',
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function configFile(workDir) {
  return path.join(workPaths(workDir).state, CONFIG_NAME);
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) {
    const error = new Error('时间格式不正确');
    error.code = 'INVALID_TIME';
    throw error;
  }
  return date;
}

function plainTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '未设定';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}年${pad(date.getMonth() + 1)}月${pad(date.getDate())}日 ${pad(date.getHours())}时${pad(date.getMinutes())}分`;
}

/** 统一把配置归一化：邮件永远启用（必选通道），IM 可关闭。 */
function normalizeConfig(raw) {
  const base = clone(DEFAULT_CONFIG);
  const incoming = raw && typeof raw === 'object' ? raw : {};
  const channels = incoming.channels && typeof incoming.channels === 'object' ? incoming.channels : {};
  const email = channels.email && typeof channels.email === 'object' ? channels.email : {};
  const im = channels.im && typeof channels.im === 'object' ? channels.im : {};
  const slaHours = positiveNumber(incoming.sla_hours, base.sla_hours);
  return {
    version: incoming.version ?? base.version,
    channels: {
      // 邮件为必选通道：无论配置怎么写，都强制启用。
      email: { enabled: true, to: textOr(email.to, base.channels.email.to) },
      im: { enabled: Boolean(im.enabled), to: textOr(im.to, null) },
    },
    sla_hours: slaHours,
    escalate_after_hours: Math.max(slaHours, positiveNumber(incoming.escalate_after_hours, base.escalate_after_hours)),
    escalate_to: textOr(incoming.escalate_to, null),
  };
}

/** 读取通知配置；缺文件时返回缺省配置（邮件启用、IM 关闭）。 */
export function notificationConfig(workDir) {
  return normalizeConfig(readJson(configFile(workDir), null));
}

/** 保存通知配置；返回值是归一化后的实际配置。 */
export function saveNotificationConfig(workDir, config) {
  const normalized = normalizeConfig(config);
  writeJson(configFile(workDir), normalized);
  return normalized;
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** 读取全部通知记录（JSONL，按写入顺序）。 */
export function readNotifications(workDir) {
  return readLines(workPaths(workDir).notifications);
}

function appendNotification(workDir, record) {
  const file = workPaths(workDir).notifications;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

function nextNotificationId(workDir) {
  const existing = readNotifications(workDir);
  const used = new Set(existing.map((item) => item.notification_id));
  let number = existing.length + 1;
  let id = `ntf-${String(number).padStart(4, '0')}`;
  while (used.has(id)) {
    number += 1;
    id = `ntf-${String(number).padStart(4, '0')}`;
  }
  return id;
}

/**
 * 内置 transport：只记录“发送尝试”，不真的发邮件/消息，也不依赖任何外部库。
 * 返回结构：{ ok, transport, detail }。
 */
function builtinTransport(payload) {
  return {
    ok: true,
    transport: 'builtin',
    detail: `内置发送器只记录发送尝试（${payload.channel}），比赛环境不真实外发`,
  };
}

function pickTransport(transport) {
  if (!transport) return builtinTransport;
  if (typeof transport === 'function') return transport;
  if (typeof transport.send === 'function') return (payload) => transport.send(payload);
  return builtinTransport;
}

/**
 * 发送一条通知并追加到 notifications.jsonl。
 * 失败（通道未开通、transport 报错等）不抛错，只把原因记录在 notification.error。
 */
export function sendNotification(workDir, {
  channel,
  to = null,
  subject,
  body,
  kind = 'info',
  object = null,
  now = new Date(),
  transport = null,
} = {}) {
  const config = notificationConfig(workDir);
  const at = toDate(now).toISOString();
  const defaultTo = channel === 'im' ? config.channels.im.to : config.channels.email.to;
  const notification = {
    notification_id: nextNotificationId(workDir),
    channel,
    to: textOr(to, defaultTo),
    subject: String(subject ?? ''),
    body: String(body ?? ''),
    kind,
    object,
    at,
    status: 'sent',
    ok: true,
    error: null,
    transport: transport ? 'custom' : 'builtin',
  };

  let failure = null;
  if (!CHANNELS.includes(channel)) {
    failure = { code: 'INVALID_CHANNEL', message: `不支持的发送通道：${channel ?? '未指定'}，目前只有邮件和即时消息` };
  } else if (!notification.subject.trim()) {
    failure = { code: 'MISSING_SUBJECT', message: '通知缺少标题，无法发送' };
  } else if (channel === 'im' && !config.channels.im.enabled) {
    failure = { code: 'CHANNEL_DISABLED', message: '即时消息通道未开通，本次只走邮件' };
  } else if (!notification.to) {
    failure = { code: 'MISSING_RECIPIENT', message: '通知没有收件人，无法发送' };
  } else {
    const sender = pickTransport(transport);
    try {
      const outcome = sender({
        channel: notification.channel,
        to: notification.to,
        subject: notification.subject,
        body: notification.body,
        kind: notification.kind,
        object: notification.object,
        at: notification.at,
      });
      if (outcome && typeof outcome.then === 'function') {
        // 约定同步 transport；如果调用方传了异步 transport，只记录尝试，不阻塞流程。
        notification.transport = 'async';
      } else if (outcome && outcome.ok === false) {
        failure = {
          code: outcome.code ?? 'TRANSPORT_FAILED',
          message: String(outcome.error ?? outcome.message ?? '发送失败'),
        };
      } else if (outcome && outcome.transport) {
        notification.transport = String(outcome.transport);
      }
    } catch (error) {
      failure = {
        code: error?.code ?? 'TRANSPORT_FAILED',
        message: String(error?.message ?? '发送失败'),
      };
    }
  }

  if (failure) {
    notification.ok = false;
    notification.status = 'failed';
    notification.error = failure;
  }
  appendNotification(workDir, notification);
  return { ok: notification.ok, notification };
}

/**
 * 平白话术模板：说明“要做什么、什么时候截止、不做会怎样”。
 * kind 支持 decision_required / material_request / sla_reminder / escalation / claimed / auto_updated。
 */
export function buildNotificationContent(kind, payload = {}) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const title = String(data.title ?? data.page_title ?? data.query ?? data.object ?? '相关事项');
  const due = data.due_at ? plainTime(data.due_at) : null;
  const owner = String(data.owner ?? '知识 Owner');
  const hoursPending = Number.isFinite(Number(data.hours_pending)) ? Number(data.hours_pending) : null;
  const prefix = SUBJECT_PREFIX[kind] ?? '【通知】';
  const subject = `${prefix}${title}`;

  if (kind === 'decision_required') {
    const lines = [
      '有一处内容需要您确认，系统没有自动写入，等您做决定。',
      `内容：${title}`,
    ];
    if (data.reason) lines.push(`为什么需要确认：${data.reason}`);
    if (data.summary) lines.push(`说明：${data.summary}`);
    lines.push(
      '可以做什么：打开决策窗口，选择批准、驳回（驳回必须写原因）、修改后通过、要求补充资料，或稍后处理。',
      due ? `截止时间：${due}` : '截止时间：请在 24 小时内处理，具体以决策窗口显示为准。',
      '不处理会怎样：这条内容会一直停在待确认；超过约定时间会再次提醒，并升级给上级处理。',
    );
    return { subject, body: lines.join('\n') };
  }

  if (kind === 'material_request') {
    const lines = [
      `我们需要您提供一份资料，用来补齐知识库里的一块空缺。`,
      `主题：${title}`,
    ];
    if (data.description) lines.push(`缺少的内容：${data.description}`);
    lines.push(
      '希望的形式：Word、Markdown、PPT、PDF 或 Excel 文件，单个文件不超过 20 MB。',
      due ? `希望什么时候给到：${due}` : '希望什么时候给到：请在 3 个工作日内提供。',
      '怎么上传：打开资料请求页面，按提示上传即可；上传后不需要您手动做质量检查。',
      '不处理会怎样：相关内容会继续显示为“仍有缺失”，其他人的提问可能得不到答案。',
    );
    return { subject, body: lines.join('\n') };
  }

  if (kind === 'sla_reminder') {
    const lines = [`这件事已经超过约定处理时间${hoursPending !== null ? `（约 ${hoursPending} 小时）` : ''}，再提醒您一次。`, `事项：${title}`];
    if (due) lines.push(`原定截止时间：${due}`);
    if (data.owner) lines.push(`目前交给：${owner}`);
    lines.push('请尽快处理；如果还需要更多时间，请在页面上认领，或改为“要求补充资料”。');
    return { subject, body: lines.join('\n') };
  }

  if (kind === 'escalation') {
    const lines = ['以下事项超过处理时限仍未处理，现升级给上级安排处理。', `事项：${title}`];
    if (hoursPending !== null) lines.push(`已等待约：${hoursPending} 小时`);
    if (due) lines.push(`原定截止时间：${due}`);
    lines.push('为避免影响知识库的正常使用，请安排人手处理，或调整负责人和截止时间。');
    return { subject, body: lines.join('\n') };
  }

  if (kind === 'claimed') {
    return {
      subject,
      body: [
        '这件事已经有人认领，您暂时不用处理。',
        `事项：${title}`,
        `认领人：${data.actor ?? '相关人员'}`,
        '如果认领人需要您补充资料，会另外通知您。',
      ].join('\n'),
    };
  }

  if (kind === 'auto_updated') {
    const lines = [
      '系统已经自动完成一处内容更新，不需要您逐条批准，这里只是告知。',
      `更新内容：${title}`,
    ];
    if (Array.isArray(data.changed_pages) && data.changed_pages.length) lines.push(`影响的页面：${data.changed_pages.join('、')}`);
    if (data.batch_id) lines.push(`本次更新编号：${data.batch_id}`);
    lines.push('您可以先看看摘要；如果认为这次更新不合适，可以在决策窗口选择驳回（需要写原因），我们会撤回这次更新。');
    return { subject, body: lines.join('\n') };
  }

  return {
    subject,
    body: [
      '有一项通知需要您查看。',
      `事项：${title}`,
      data.summary ? `说明：${data.summary}` : '',
      '详情请打开对应页面查看。',
    ].filter(Boolean).join('\n'),
  };
}

function hoursBetween(fromDate, toDateValue) {
  return Math.round(((toDateValue.getTime() - fromDate.getTime()) / 3_600_000) * 10) / 10;
}

function notificationSeen(notifications, kind, object) {
  return notifications.some((item) => item.kind === kind && item.object === object);
}

/**
 * 扫描待决策项与资料请求，超时发提醒，超过升级时限发升级通知（给上级）。
 * 同一对象同一类通知只发一次（依据 notifications.jsonl 去重），每次发送写审计。
 */
export function escalateDueNotifications(workDir, {
  now = new Date(),
  slaHours = 24,
  escalateAfterHours = 48,
} = {}) {
  const nowDate = toDate(now);
  const config = notificationConfig(workDir);
  const window = buildDecisionWindow(workDir, { now: nowDate, slaHours, escalateAfterHours });
  const requests = readMaterialRequests(workDir).requests ?? [];
  const notifications = readNotifications(workDir);
  const escalated = [];
  const reminded = [];

  const sendOnce = ({ kind, content, object, type, title, hours, dueAt, to }) => {
    if (notificationSeen(notifications, kind, object)) return null;
    const sent = sendNotification(workDir, {
      channel: 'email',
      to,
      subject: content.subject,
      body: content.body,
      kind,
      object,
      now: nowDate,
    });
    notifications.push(sent.notification);
    const entry = {
      object,
      object_type: type,
      id: object.split(':').slice(1).join(':'),
      title,
      hours_pending: hours,
      due_at: dueAt ?? null,
      notification_id: sent.notification.notification_id,
      ok: sent.ok,
      to,
    };
    auditAction(workDir, {
      actor: null,
      action: kind === 'escalation' ? 'notify.escalation' : 'notify.sla_reminder',
      object,
      result: sent.ok ? 'ok' : 'failed',
      detail: { type, hours_pending: hours, due_at: dueAt ?? null, to },
    });
    return entry;
  };

  for (const item of window.items) {
    // 自动更新只需告知，不需要处理，也不催办。
    if (item.state === 'auto_updated') continue;
    if (!item.sla || !item.sla.overdue) continue;
    const object = `decision:${item.id}`;
    const escalateTarget = config.escalate_to ?? config.channels.email.to;
    const content = buildNotificationContent(item.sla.escalated ? 'escalation' : 'sla_reminder', {
      title: item.title,
      due_at: item.sla.due_at,
      hours_pending: item.sla.hours_pending,
      owner: item.owner ?? null,
    });
    const entry = sendOnce({
      kind: item.sla.escalated ? 'escalation' : 'sla_reminder',
      content,
      object,
      type: 'decision',
      title: item.title,
      hours: item.sla.hours_pending,
      dueAt: item.sla.due_at,
      to: item.sla.escalated ? escalateTarget : config.channels.email.to,
    });
    if (!entry) continue;
    if (item.sla.escalated) escalated.push(entry);
    else reminded.push(entry);
  }

  for (const request of requests) {
    if (!['requested', 'notified', 'uploaded', 'validating'].includes(request.status)) continue;
    const created = toDate(request.created_at);
    const hours = hoursBetween(created, nowDate);
    if (hours < slaHours) continue;
    const dueAt = request.due_at ?? new Date(created.getTime() + slaHours * 3_600_000).toISOString();
    const isEscalated = hours >= escalateAfterHours;
    const object = `material:${request.request_id}`;
    const escalateTarget = config.escalate_to ?? config.channels.email.to;
    const content = buildNotificationContent(isEscalated ? 'escalation' : 'sla_reminder', {
      title: request.title,
      due_at: dueAt,
      hours_pending: hours,
      owner: request.owner,
    });
    const entry = sendOnce({
      kind: isEscalated ? 'escalation' : 'sla_reminder',
      content,
      object,
      type: 'material',
      title: request.title,
      hours,
      dueAt,
      to: isEscalated ? escalateTarget : config.channels.email.to,
    });
    if (!entry) continue;
    if (isEscalated) escalated.push(entry);
    else reminded.push(entry);
  }

  return { escalated, reminded };
}

/**
 * 自动更新只告知、不催办：把窗口里“已自动更新”的项各发一条告知通知。
 * 同一项同一批次只告知一次（对象键 auto:<item_id>:<batch_id>，界面据此显示已告知/待告知）。
 * 邮件必发，IM 通道开通时同时发；每次发送写 notify.auto_update 审计。
 */
export function notifyAutoUpdated(workDir, { now = new Date(), transport = null } = {}) {
  const nowDate = toDate(now);
  const config = notificationConfig(workDir);
  const window = buildDecisionWindow(workDir, { now: nowDate });
  const notifications = readNotifications(workDir);
  const notified = [];
  for (const item of window.items) {
    if (item.state !== 'auto_updated') continue;
    const object = `auto:${item.id}:${item.batch_id ?? 'no-batch'}`;
    if (notifications.some((entry) => entry.kind === 'auto_updated' && entry.object === object)) continue;
    const content = buildNotificationContent('auto_updated', {
      title: item.title,
      batch_id: item.batch_id ?? null,
      changed_pages: item.page_id ? [item.page_id] : [],
    });
    const email = sendNotification(workDir, {
      channel: 'email',
      to: config.channels.email.to,
      subject: content.subject,
      body: content.body,
      kind: 'auto_updated',
      object,
      now: nowDate,
      transport,
    });
    notifications.push(email.notification);
    notified.push({
      object,
      id: item.id,
      title: item.title,
      batch_id: item.batch_id ?? null,
      channel: 'email',
      to: email.notification.to,
      notification_id: email.notification.notification_id,
      ok: email.ok,
    });
    let imNotification = null;
    if (config.channels.im.enabled) {
      const im = sendNotification(workDir, {
        channel: 'im',
        to: config.channels.im.to,
        subject: content.subject,
        body: content.body,
        kind: 'auto_updated',
        object,
        now: nowDate,
        transport,
      });
      imNotification = im.notification;
      notifications.push(im.notification);
      notified.push({
        object,
        id: item.id,
        title: item.title,
        batch_id: item.batch_id ?? null,
        channel: 'im',
        to: im.notification.to,
        notification_id: im.notification.notification_id,
        ok: im.ok,
      });
    }
    auditAction(workDir, {
      actor: null,
      action: 'notify.auto_update',
      object,
      result: email.ok ? 'ok' : 'failed',
      detail: {
        item_id: item.id,
        batch_id: item.batch_id ?? null,
        channel: 'email',
        to: email.notification.to,
        im: imNotification ? imNotification.notification_id : null,
      },
    });
  }
  return { notified };
}
