import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { workPaths, readJson, writeJson } from './state.mjs';

/**
 * v1.0 阶段 A1：统一进化账本（唯一一份根账本）与自我清单。
 *
 * 契约要点（见 docs/V1.0.0_SUBRECURSIVE_KB.md §8.6 / §8.10 与
 * openspec/changes/wiki-rsi-v1-0-a1-evolution-ledger-auth/design.md D1–D4）：
 * - 只追加 JSONL，全局单调 seq，prev_hash / event_hash 哈希链；
 * - 锁文件 O_CREAT|O_EXCL，TTL 过期接管并补 lock_takeover 事件；
 * - 锁内串行：读尾 → 算 seq → 算 hash → 追加 → fsync；
 * - 先写 applied 再生效，生效后补 apply_confirmed，失败补 apply_failed；
 * - verify / replay / manifest / config / A3 grant 全部是确定性投影。
 *
 * 默认 evolution.mode=off 时本模块不创建任何文件：只有显式调用写入 API
 * （appendLedgerEvent/beginApply/ensureEvolutionConfig/grantA3/materializeRecords 等）
 * 才会落盘。
 */

const TIME_KEYS = ['at', 'acquired_at', 'created_at', 'updated_at', 'applied_at', 'observed_at', 'confirmed_at'];
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+\d{2}:\d{2}|-\d{2}:\d{2})$/;

export const EVENT_TYPES = [
  'evolution_opened',
  'proposal_created',
  'validation_completed',
  'trial_started',
  'decision_recorded',
  'applied',
  'apply_confirmed',
  'apply_failed',
  'outcome_recorded',
  'retained',
  'rolled_back',
  'rejected',
  'expired',
  'grant_changed',
  'paused',
  'resumed',
  'lock_takeover',
  'reconciled',
];

/** replay 逐字节比较时排除的非确定性字段白名单（固定，不允许各实现自行增减）。 */
export const NONDETERMINISTIC_FIELDS = ['at', 'event_id', 'actor_name', 'commit', 'error', 'duration_ms'];

export const EVOLUTION_MODES = ['off', 'observe', 'assist', 'governed_auto'];

const LEDGER_LOCK_TTL_MS = 60_000;
const DEFAULT_EVOLUTION_CONFIG = Object.freeze({
  mode: 'off',
  paused: false,
  max_ledger_events: 200_000,
  outcome_window_ms: 0,
});

/** 事件允许的顶层字段（含系统级事件扩展字段，未列出的字段一律拒绝）。 */
const EVENT_FIELDS = [
  'event_id', 'seq', 'evolution_id', 'event', 'space_id',
  'object', 'trigger', 'candidate', 'experiment', 'validation', 'decision', 'apply', 'outcome',
  'at', 'prev_hash', 'event_hash',
  // 系统级事件（lock_takeover / grant_changed）的扩展字段
  'from_owner', 'to_owner', 'grant',
  // 少量治理留痕扩展
  'mode', 'reason', 'actor', 'note',
  // 非确定性审计字段（replay 白名单内，但必须存在且可解析）
  'actor_name', 'duration_ms',
];

const MANIFEST_FIELDS = [
  'kind', 'id', 'space_id', 'version', 'digest', 'owner',
  'autonomy_level', 'last_evolution_id', 'rollback_ref',
];

const TERMINAL_STATUS = {
  evolution_opened: 'observed',
  proposal_created: 'proposed',
  validation_completed: 'validated',
  trial_started: 'trial',
  decision_recorded: 'decision_pending',
  applied: 'applied',
  apply_confirmed: 'applied',
  apply_failed: 'apply_failed',
  outcome_recorded: 'observing',
  retained: 'retained',
  rolled_back: 'rolled_back',
  rejected: 'rejected',
  expired: 'expired',
  grant_changed: 'governance',
  paused: 'governance',
  resumed: 'governance',
  lock_takeover: 'governance',
  reconciled: 'governance',
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ledgerError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  for (const [key, value] of Object.entries(extra)) error[key] = value;
  return error;
}

function toDate(value, fallback = new Date()) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallback;
}

function requireNonEmptyString(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw ledgerError('LEDGER_EVENT_INVALID', message, { field: message });
  return value;
}

// ---------------------------------------------------------------------------
// canonical 序列化与哈希（D2）
// ---------------------------------------------------------------------------

function isIsoTimestamp(value) {
  return typeof value === 'string' && ISO_TIMESTAMP_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function canonicalValue(value, key) {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'null' : JSON.stringify(value.toISOString());
  }
  const type = typeof value;
  if (type === 'string') {
    if (key !== null && TIME_KEYS.includes(key) && isIsoTimestamp(value)) {
      // 时间归一：统一为 UTC 毫秒的 toISOString。
      return JSON.stringify(new Date(value).toISOString());
    }
    return JSON.stringify(value);
  }
  if (type === 'number') return JSON.stringify(value); // NaN/Infinity 由 JSON.stringify 归一为 null
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'bigint') return JSON.stringify(Number(value));
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalValue(item, null)).join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalValue(value[k], k)}`);
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

/** 对象键字典序、无缩进、数组保序、null 显式、时间归一为 UTC 毫秒。 */
export function canonicalStringify(value) {
  return canonicalValue(value, null);
}

/** `sha256:` + sha256(canonicalStringify(event 去掉 event_hash))。 */
export function hashEvent(eventWithoutHash) {
  const payload = {};
  if (isPlainObject(eventWithoutHash)) {
    for (const [key, value] of Object.entries(eventWithoutHash)) {
      if (key === 'event_hash' || value === undefined) continue;
      payload[key] = value;
    }
  }
  const digest = crypto.createHash('sha256').update(canonicalStringify(payload), 'utf8').digest('hex');
  return `sha256:${digest}`;
}

function nextEventId(now) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `evt-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// 读账本（坏行计数，不抛）
// ---------------------------------------------------------------------------

function readLedgerFileText(file) {
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

/** @returns {{ events: object[], invalid_lines: number }} */
export function readLedger(workDir) {
  const p = workPaths(workDir);
  const text = readLedgerFileText(p.evolutionLedger);
  if (text === null) return { events: [], invalid_lines: 0 };
  const events = [];
  let invalidLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) {
        invalidLines += 1;
        continue;
      }
      events.push(parsed);
    } catch {
      invalidLines += 1;
    }
  }
  return { events, invalid_lines: invalidLines };
}

/** `readLedger` 的便捷别名：只返回事件数组（坏行已跳过）。 */
export function readLedgerEvents(workDir) {
  return readLedger(workDir).events;
}

function lastValidEvent(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event && Number.isFinite(Number(event.seq))) return event;
  }
  return null;
}

function appendLine(file, event) {
  const text = `${JSON.stringify(event)}\n`;
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// 锁（D1）：O_CREAT|O_EXCL + TTL 过期接管
// ---------------------------------------------------------------------------

function lockFileAgeMs(lockFile) {
  try {
    return Date.now() - fs.statSync(lockFile).mtimeMs;
  } catch {
    return 0;
  }
}

function lockTtlMs(lock, fallbackTtl) {
  const ttl = Number(lock?.ttl_ms);
  return Number.isFinite(ttl) && ttl >= 0 ? ttl : fallbackTtl;
}

function lockIsStale(lockFile, lock, now, fallbackTtl) {
  const ttl = lockTtlMs(lock, fallbackTtl);
  const acquiredRaw = isPlainObject(lock) ? lock.acquired_at : null;
  const acquired = typeof acquiredRaw === 'string' ? Date.parse(acquiredRaw) : NaN;
  // 锁文件内容可能被并发创建者尚未写完：此时用文件 mtime 判定新鲜度，
  // 避免把“刚创建还没写完”的锁误判为过期而双持。
  if (!Number.isFinite(acquired)) return lockFileAgeMs(lockFile) > ttl;
  return now.getTime() - acquired > ttl;
}

function acquireLedgerLock(workDir, { owner, now, ttlMs }) {
  const p = workPaths(workDir);
  const lockFile = p.evolutionLedgerLock;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const payload = `${JSON.stringify({ owner, acquired_at: now.toISOString(), ttl_ms: ttlMs })}\n`;
  let takeover = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { lockFile, takeover };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = readJson(lockFile, null);
      if (!lockIsStale(lockFile, existing, now, ttlMs)) {
        throw ledgerError(
          'LEDGER_LOCKED',
          `进化账本正被 ${isPlainObject(existing) && existing.owner ? existing.owner : '未知写入者'} 锁定（acquired_at=${isPlainObject(existing) ? existing.acquired_at ?? '未知' : '未知'}）`,
          { lock: existing },
        );
      }
      if (!takeover) {
        takeover = {
          from_owner: isPlainObject(existing) && existing.owner ? existing.owner : 'unknown',
          from_acquired_at: isPlainObject(existing) ? existing.acquired_at ?? null : null,
          to_owner: owner,
        };
      }
      try {
        fs.rmSync(lockFile, { force: true });
      } catch (removeError) {
        if (removeError?.code !== 'ENOENT') throw removeError;
      }
      // 立即重试创建；若被其他进程抢先写入，下一轮会重新判定新鲜度。
    }
  }
  throw ledgerError('LEDGER_LOCKED', '进化账本锁竞争超限，请稍后重试');
}

function releaseLedgerLock(lockFile) {
  try {
    fs.rmSync(lockFile, { force: true });
  } catch {
    // 释放失败不掩盖业务结果；TTL 到期后会被下一次写入接管。
  }
}

// ---------------------------------------------------------------------------
// 事件校验与追加
// ---------------------------------------------------------------------------

function validateEvent(event) {
  if (!isPlainObject(event)) throw ledgerError('LEDGER_EVENT_INVALID', '事件必须是对象');
  for (const key of Object.keys(event)) {
    if (!EVENT_FIELDS.includes(key)) {
      throw ledgerError('LEDGER_EVENT_INVALID', `未知事件字段：${key}`, { field: key });
    }
  }
  const type = event.event;
  if (typeof type !== 'string' || !EVENT_TYPES.includes(type)) {
    throw ledgerError('LEDGER_EVENT_INVALID', `非法事件类型：${String(type)}`, { field: 'event' });
  }
  if (typeof event.evolution_id !== 'string' || !event.evolution_id.trim()) {
    throw ledgerError('LEDGER_EVENT_INVALID', '事件缺少非空 evolution_id', { field: 'evolution_id' });
  }
  if (event.space_id !== undefined && (typeof event.space_id !== 'string' || !event.space_id.trim())) {
    throw ledgerError('LEDGER_EVENT_INVALID', 'space_id 必须是非空字符串', { field: 'space_id' });
  }
  for (const key of ['object', 'trigger', 'candidate', 'experiment', 'validation', 'decision', 'apply', 'outcome', 'grant']) {
    if (event[key] !== undefined && !isPlainObject(event[key])) {
      throw ledgerError('LEDGER_EVENT_INVALID', `${key} 必须是对象`, { field: key });
    }
  }
  if (type === 'applied') {
    requireNonEmptyString(event.apply?.batch_id, 'applied 必须包含非空 apply.batch_id');
    requireNonEmptyString(event.apply?.rollback_ref, 'applied 必须包含非空 apply.rollback_ref');
    const commit = event.apply?.commit;
    if (commit !== undefined && commit !== null && typeof commit !== 'string') {
      throw ledgerError('LEDGER_EVENT_INVALID', 'apply.commit 只能是字符串或 null', { field: 'apply.commit' });
    }
  }
  if (type === 'apply_confirmed') {
    requireNonEmptyString(event.apply?.commit, 'apply_confirmed 必须包含非空 apply.commit');
  }
  if (type === 'apply_failed') {
    requireNonEmptyString(event.apply?.error, 'apply_failed 必须包含非空 apply.error');
  }
  if (['rejected', 'rolled_back', 'expired'].includes(type)) {
    const reason = event.decision?.reason ?? event.apply?.reason;
    if (typeof reason !== 'string' || !reason.trim()) {
      throw ledgerError('LEDGER_EVENT_INVALID', `${type} 必须包含非空 decision.reason 或 apply.reason`, { field: 'decision.reason' });
    }
  }
  return type;
}

function buildFullEvent(input, { seq, prevHash, now }) {
  const normalizedAt = (() => {
    if (input.at === undefined || input.at === null) return now.toISOString();
    if (input.at instanceof Date && !Number.isNaN(input.at.getTime())) return input.at.toISOString();
    if (typeof input.at === 'string' && isIsoTimestamp(input.at)) return new Date(input.at).toISOString();
    throw ledgerError('LEDGER_EVENT_INVALID', 'at 必须是可解析的 ISO-8601 时间', { field: 'at' });
  })();

  const event = {
    event_id: typeof input.event_id === 'string' && input.event_id.trim() ? input.event_id : nextEventId(now),
    seq,
    evolution_id: input.evolution_id,
    event: input.event,
    space_id: input.space_id ?? 'root',
  };
  for (const key of ['object', 'trigger', 'candidate', 'experiment', 'decision', 'apply', 'outcome', 'from_owner', 'to_owner', 'grant', 'mode', 'reason', 'actor', 'note']) {
    if (input[key] !== undefined) event[key] = input[key];
  }
  event.at = normalizedAt;
  event.prev_hash = prevHash;
  event.event_hash = hashEvent(event);
  return event;
}

function appendEventLocked(workDir, input, { owner, now }) {
  const p = workPaths(workDir);
  fs.mkdirSync(path.dirname(p.evolutionLedger), { recursive: true });
  const { events } = readLedger(workDir);
  const last = lastValidEvent(events);
  const lastSeq = last && Number.isFinite(Number(last.seq)) ? Number(last.seq) : 0;
  const seq = lastSeq + 1;
  const prevHash = last && typeof last.event_hash === 'string' ? last.event_hash : null;
  const event = buildFullEvent(input, { seq, prevHash, now });
  appendLine(p.evolutionLedger, event);
  return event;
}

/**
 * 追加一条账本事件，返回补全 seq/prev_hash/event_hash/at 后的完整事件。
 * @param {string} workDir
 * @param {object} event 业务事件（event_hash/seq/prev_hash/at 由本函数补全）
 * @param {{ owner?: string, now?: Date, lock?: boolean, ttlMs?: number }} options
 */
export function appendLedgerEvent(workDir, event, { owner = 'cli', now = new Date(), lock = true, ttlMs = LEDGER_LOCK_TTL_MS } = {}) {
  const nowDate = toDate(now);
  validateEvent(event);
  if (!lock) return appendEventLocked(workDir, event, { owner, now: nowDate });

  const lockState = acquireLedgerLock(workDir, { owner, now: nowDate, ttlMs });
  try {
    const appended = appendEventLocked(workDir, event, { owner, now: nowDate });
    if (lockState.takeover) {
      // 契约：业务事件追加成功后，再补一条 lock_takeover 留痕。
      try {
        appendEventLocked(workDir, {
          evolution_id: 'system',
          event: 'lock_takeover',
          space_id: 'root',
          from_owner: lockState.takeover.from_owner,
          to_owner: lockState.takeover.to_owner,
        }, { owner: 'system', now: nowDate });
      } catch {
        // 接管留痕失败不推翻已成功追加的业务事件；下一次写入会重新留痕。
      }
    }
    return appended;
  } finally {
    releaseLedgerLock(lockState.lockFile);
  }
}

// ---------------------------------------------------------------------------
// 写入协议：beginApply / confirmApply / failApply（D1.4 / D4）
// ---------------------------------------------------------------------------

function findAppliedEvent(workDir, evolutionId, batchId) {
  const { events } = readLedger(workDir);
  let match = null;
  for (const event of events) {
    if (event.event !== 'applied') continue;
    if (event.evolution_id !== evolutionId || event.apply?.batch_id !== batchId) continue;
    match = event;
  }
  return match;
}

function asLedgerUnwritable(error) {
  return ledgerError(
    'LEDGER_UNWRITABLE',
    `进化账本不可写，已拒绝自动应用：${error?.message ?? String(error)}`,
    { cause_code: error?.code ?? null, cause: error?.message ?? String(error) },
  );
}

/**
 * 先写 applied（apply.commit 占位 null），再执行真正生效。账本不可写时 fail-closed。
 */
export function beginApply(workDir, options = {}) {
  // 兼容两种调用风格：固定契约用 camelCase；只传 snake_case 的调用方也能工作。
  const evolutionId = options.evolutionId ?? options.evolution_id;
  const spaceId = options.spaceId ?? options.space_id ?? 'root';
  const batchId = options.batchId ?? options.batch_id;
  const rollbackRef = options.rollbackRef ?? options.rollback_ref
    ?? (typeof batchId === 'string' && batchId ? `${batchId}:0` : undefined);
  const object = options.object ?? (typeof options.kind === 'string' && options.kind
    ? { kind: options.kind, ...((options.objectId ?? options.object_id) ? { id: options.objectId ?? options.object_id } : {}) }
    : undefined);
  const { trigger, candidate, experiment, validation, decision, mode, now } = options;
  const owner = options.owner ?? 'apply-protocol';
  const decisionPayload = (() => {
    if (isPlainObject(decision)) {
      if (mode && !decision.mode) return { ...decision, mode };
      return decision;
    }
    return mode ? { mode } : undefined;
  })();
  const event = {
    evolution_id: evolutionId,
    event: 'applied',
    space_id: spaceId,
    object,
    trigger,
    candidate,
    experiment,
    validation,
    decision: decisionPayload,
    apply: {
      batch_id: batchId,
      commit: null,
      rollback_ref: rollbackRef,
      ...(Array.isArray(options.paths) ? { paths: options.paths } : {}),
    },
  };
  try {
    return appendLedgerEvent(workDir, event, {
      owner: typeof owner === 'string' && owner.trim() ? owner : 'apply-protocol',
      ...(now !== undefined ? { now } : {}),
    });
  } catch (error) {
    if (error?.code === 'LEDGER_EVENT_INVALID') throw error;
    throw asLedgerUnwritable(error);
  }
}

/** 生效成功后追加 apply_confirmed（补真实 commit）。 */
export function confirmApply(workDir, options = {}) {
  const evolutionId = options.evolutionId ?? options.evolution_id;
  const batchId = options.batchId ?? options.batch_id;
  const { commit, recovered = false, spaceId = null, owner = 'apply-protocol', now } = options;
  const context = findAppliedEvent(workDir, evolutionId, batchId);
  return appendLedgerEvent(workDir, {
    evolution_id: evolutionId,
    event: 'apply_confirmed',
    space_id: spaceId ?? options.space_id ?? context?.space_id ?? 'root',
    apply: { batch_id: batchId, commit, ...(recovered ? { recovered: true } : {}) },
  }, { owner, ...(now !== undefined ? { now } : {}) });
}

/** 生效失败后追加 apply_failed（并期望调用方触发批次回滚）。 */
export function failApply(workDir, options = {}) {
  const evolutionId = options.evolutionId ?? options.evolution_id;
  const batchId = options.batchId ?? options.batch_id;
  const { error, spaceId = null, owner = 'apply-protocol', now } = options;
  const context = findAppliedEvent(workDir, evolutionId, batchId);
  return appendLedgerEvent(workDir, {
    evolution_id: evolutionId,
    event: 'apply_failed',
    space_id: spaceId ?? options.space_id ?? context?.space_id ?? 'root',
    apply: { batch_id: batchId, error },
  }, { owner, ...(now !== undefined ? { now } : {}) });
}

// ---------------------------------------------------------------------------
// 悬空应用与崩溃恢复（D4 reconcile）
// ---------------------------------------------------------------------------

function collectApplyPairs(events) {
  const pairs = new Map();
  for (const event of events) {
    const evolutionId = event.evolution_id;
    const batchId = event.apply?.batch_id;
    if (typeof evolutionId !== 'string' || !evolutionId) continue;
    if (typeof batchId !== 'string' || !batchId) continue;
    const key = `${evolutionId}\u0000${batchId}`;
    let entry = pairs.get(key);
    if (!entry) {
      entry = { evolution_id: evolutionId, batch_id: batchId, applied: [], confirmed: null, failed: null, space_id: event.space_id ?? 'root' };
      pairs.set(key, entry);
    }
    if (event.event === 'applied') entry.applied.push(event);
    if (event.event === 'apply_confirmed' && !entry.confirmed) entry.confirmed = event;
    if (event.event === 'apply_failed' && !entry.failed) entry.failed = event;
    if (event.space_id) entry.space_id = event.space_id;
  }
  return [...pairs.values()];
}

/** 有 applied 但没有 apply_confirmed/apply_failed 的 (evolution_id, batch_id)。 */
function listDanglingApplies(events) {
  return collectApplyPairs(events)
    .filter((pair) => pair.applied.length > 0 && !pair.confirmed && !pair.failed)
    .map((pair) => ({
      evolution_id: pair.evolution_id,
      batch_id: pair.batch_id,
      space_id: pair.space_id,
      applied_seq: pair.applied[0]?.seq ?? null,
      applied_at: pair.applied[0]?.at ?? null,
    }));
}

function batchRecord(workDir, batchId) {
  const p = workPaths(workDir);
  if (typeof batchId !== 'string' || !batchId || batchId.includes('/') || batchId.includes('\\')) return null;
  return readJson(path.join(p.batches, `${batchId}.json`), null);
}

/** 读取批次状态：committed | rolled_back | missing（供 reconcile 默认使用）。 */
export function readBatchStatus(workDir, batchId) {
  const p = workPaths(workDir);
  if (typeof batchId !== 'string' || !batchId || batchId.includes('/') || batchId.includes('\\')) return 'missing';
  const file = path.join(p.batches, `${batchId}.json`);
  if (!fs.existsSync(file)) return 'missing';
  const record = readJson(file, null);
  if (!isPlainObject(record)) return 'missing';
  if (record.rolled_back) return 'rolled_back';
  return 'committed';
}

/**
 * 崩溃恢复：按批次实际状态为悬空 applied 补配对事件。重复调用幂等。
 * @param {string} workDir
 * @param {{ batchStatus?: (batchId: string, dangling?: object) => 'committed'|'rolled_back'|'missing'|'unknown' }} options
 */
export function reconcileLedger(workDir, { batchStatus = null, owner = 'reconciler' } = {}) {
  const statusOf = typeof batchStatus === 'function' ? batchStatus : (batchId) => readBatchStatus(workDir, batchId);
  const { events } = readLedger(workDir);
  const dangling = listDanglingApplies(events);
  const actions = [];
  let recovered = 0;
  let failed = 0;
  let skipped = 0;

  for (const item of dangling) {
    const status = statusOf(item.batch_id, item);
    if (status === 'committed') {
      const record = batchRecord(workDir, item.batch_id);
      const commit = typeof record?.commit === 'string' && record.commit.trim() ? record.commit : 'recovered-unknown';
      confirmApply(workDir, {
        evolutionId: item.evolution_id,
        batchId: item.batch_id,
        commit,
        recovered: true,
        spaceId: item.space_id,
        owner,
      });
      recovered += 1;
      actions.push({ evolution_id: item.evolution_id, batch_id: item.batch_id, status, action: 'apply_confirmed', recovered: true });
      continue;
    }
    if (status === 'rolled_back' || status === 'missing') {
      const error = status === 'rolled_back'
        ? `批次 ${item.batch_id} 已回滚，恢复时补记 apply_failed`
        : `批次 ${item.batch_id} 缺失，恢复时补记 apply_failed`;
      failApply(workDir, {
        evolutionId: item.evolution_id,
        batchId: item.batch_id,
        error,
        spaceId: item.space_id,
        owner,
      });
      failed += 1;
      actions.push({ evolution_id: item.evolution_id, batch_id: item.batch_id, status, action: 'apply_failed' });
      continue;
    }
    skipped += 1;
    actions.push({ evolution_id: item.evolution_id, batch_id: item.batch_id, status: status ?? 'unknown', action: 'skipped' });
  }

  return { dangling_before: dangling.length, recovered, failed, skipped, actions };
}

// ---------------------------------------------------------------------------
// self-manifest（D4 / §8.6）
// ---------------------------------------------------------------------------

function manifestKey(entry) {
  return `${entry.kind ?? ''}\u0000${entry.space_id ?? 'root'}\u0000${entry.id ?? ''}`;
}

function normalizeManifestEntry(entry) {
  const out = {};
  if (!isPlainObject(entry)) return out;
  for (const key of MANIFEST_FIELDS) {
    if (entry[key] !== undefined) out[key] = entry[key] === undefined ? null : entry[key];
  }
  if (!out.space_id) out.space_id = 'root';
  return out;
}

function sortManifestEntries(entries) {
  return [...entries].sort((left, right) => {
    const a = `${left.space_id ?? 'root'}\u0000${left.kind ?? ''}\u0000${left.id ?? ''}`;
    const b = `${right.space_id ?? 'root'}\u0000${right.kind ?? ''}\u0000${right.id ?? ''}`;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** 读自我清单；文件不存在返回 `{ version: 1, entries: [] }` 且不落盘。 */
export function readManifest(workDir) {
  const p = workPaths(workDir);
  const parsed = readJson(p.selfManifest, null);
  if (!isPlainObject(parsed)) return { version: 1, entries: [] };
  const entries = Array.isArray(parsed.entries) ? parsed.entries.filter(isPlainObject).map(normalizeManifestEntry) : [];
  return { version: Number.isFinite(Number(parsed.version)) ? Number(parsed.version) : 1, entries: sortManifestEntries(entries) };
}

/** 写自我清单（确定性格式：无时间戳，便于 replay 逐字节比较）。 */
export function writeManifest(workDir, manifest) {
  const p = workPaths(workDir);
  const entries = sortManifestEntries(
    (Array.isArray(manifest?.entries) ? manifest.entries : [])
      .filter(isPlainObject)
      .map(normalizeManifestEntry)
      .filter((entry) => entry.kind && entry.id),
  );
  const payload = { version: Number.isFinite(Number(manifest?.version)) ? Number(manifest.version) : 1, entries };
  writeJson(p.selfManifest, payload);
  return payload;
}

/** 新增或更新一条清单项（按 kind + space_id + id 定位）。 */
export function upsertManifestEntry(workDir, entry) {
  const normalized = normalizeManifestEntry(entry);
  if (!normalized.kind || !normalized.id) {
    throw ledgerError('LEDGER_MANIFEST_MISMATCH', 'manifest 条目必须包含 kind 与 id');
  }
  const manifest = readManifest(workDir);
  const index = manifest.entries.findIndex((item) => manifestKey(item) === manifestKey(normalized));
  if (index >= 0) {
    manifest.entries[index] = { ...manifest.entries[index], ...normalized };
  } else {
    manifest.entries.push(normalized);
  }
  return writeManifest(workDir, { version: manifest.version, entries: manifest.entries });
}

function rebuildManifestFromEvents(events) {
  // 按 evolution_id 聚合，取“最后一个 object 事件 / 最后一个 apply 事件 / 是否回滚”。
  const groups = new Map();
  for (const event of events) {
    const evolutionId = event.evolution_id;
    if (typeof evolutionId !== 'string' || !evolutionId) continue;
    let group = groups.get(evolutionId);
    if (!group) {
      group = { evolution_id: evolutionId, applied: null, objectEvent: null, applyEvent: null, decisionEvent: null, rolledBack: null };
      groups.set(evolutionId, group);
    }
    if (event.event === 'applied') group.applied = event;
    if (isPlainObject(event.object) && typeof event.object.kind === 'string' && event.object.kind && typeof event.object.id === 'string' && event.object.id) {
      group.objectEvent = event;
    }
    if (isPlainObject(event.apply) && typeof event.apply.batch_id === 'string' && event.apply.batch_id) {
      // rollback_ref 只在 applied 事件上；apply_confirmed/apply_failed 不应覆盖它
      if (typeof event.apply.rollback_ref === 'string' && event.apply.rollback_ref) {
        group.applyEvent = event;
      } else if (!group.applyEvent) {
        group.applyEvent = event;
      }
    }
    if (isPlainObject(event.decision)) group.decisionEvent = event;
    if (event.event === 'rolled_back') group.rolledBack = event;
  }

  const contributions = [];
  for (const group of groups.values()) {
    if (!group.applied || !group.objectEvent) continue;
    const object = group.objectEvent.object;
    const rolledBack = group.rolledBack && (group.rolledBack.seq ?? 0) >= (group.applied.seq ?? 0);
    const decision = group.decisionEvent?.decision ?? {};
    const entry = {
      kind: object.kind,
      id: object.id,
      space_id: group.objectEvent.space_id ?? object.space_id ?? 'root',
      version: rolledBack
        ? (object.from_version ?? object.version ?? null)
        : (object.to_version ?? object.version ?? null),
      digest: rolledBack ? (object.from_digest ?? null) : (object.digest ?? null),
      owner: object.owner ?? decision.actor ?? null,
      autonomy_level: object.autonomy_level ?? decision.autonomy_level ?? null,
      last_evolution_id: group.evolution_id,
      rollback_ref: group.applyEvent?.apply?.rollback_ref ?? null,
    };
    contributions.push({ seq: group.applied.seq ?? Number.MAX_SAFE_INTEGER, entry });
  }

  contributions.sort((left, right) => left.seq - right.seq);
  const byKey = new Map();
  for (const contribution of contributions) byKey.set(manifestKey(contribution.entry), contribution.entry);
  return { version: 1, entries: sortManifestEntries([...byKey.values()]) };
}

/** 从账本重建自我清单（不写盘）。 */
export function rebuildManifest(workDir) {
  return rebuildManifestFromEvents(readLedger(workDir).events);
}

// ---------------------------------------------------------------------------
// 确定性记录投影与 replay（D4 / §8.6 replay 语义）
// ---------------------------------------------------------------------------

function safeFileId(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * 账本投影记录文件名：`<id>.replay.json`。
 * 引擎侧 `src/lib/evolution.mjs` 把运行记录写在 `<id>.json`（含 state/candidate/validation 等
 * 富字段），两者同目录不同名，避免 materialize 覆盖引擎记录。
 */
function recordFile(workDir, evolutionId) {
  const p = workPaths(workDir);
  return path.join(p.evolutionRecords, `${safeFileId(evolutionId)}.replay.json`);
}

function sortedCounts(counts) {
  const out = {};
  for (const type of EVENT_TYPES) {
    if (counts[type]) out[type] = counts[type];
  }
  return out;
}

function rebuildRecordsFromEvents(events) {
  const groups = new Map();
  for (const event of events) {
    const evolutionId = event.evolution_id;
    if (typeof evolutionId !== 'string' || !evolutionId) continue;
    let record = groups.get(evolutionId);
    if (!record) {
      record = {
        evolution_id: evolutionId,
        space_id: event.space_id ?? 'root',
        first_seq: null,
        last_seq: null,
        last_event: null,
        status: 'observed',
        object: null,
        experiment: null,
        decision: null,
        apply: null,
        outcome: null,
        counts: {},
        transitions: [],
      };
      groups.set(evolutionId, record);
    }
    const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : null;
    if (seq !== null) {
      record.first_seq = record.first_seq === null ? seq : Math.min(record.first_seq, seq);
      record.last_seq = record.last_seq === null ? seq : Math.max(record.last_seq, seq);
    }
    record.transitions.push({ seq, event: event.event, space_id: event.space_id ?? 'root' });
    if (isPlainObject(event.object)) record.object = event.object;
    if (isPlainObject(event.experiment)) record.experiment = event.experiment;
    if (isPlainObject(event.decision)) record.decision = event.decision;
    if (isPlainObject(event.apply)) record.apply = event.apply;
    if (isPlainObject(event.outcome)) record.outcome = event.outcome;
    record.counts[event.event] = (record.counts[event.event] ?? 0) + 1;
    record.last_event = event.event;
    record.status = TERMINAL_STATUS[event.event] ?? 'unknown';
    if (event.space_id) record.space_id = event.space_id;
  }
  return [...groups.values()].map((record) => ({
    evolution_id: record.evolution_id,
    space_id: record.space_id,
    first_seq: record.first_seq,
    last_seq: record.last_seq,
    status: record.status,
    last_event: record.last_event,
    object: record.object,
    experiment: record.experiment,
    decision: record.decision,
    apply: record.apply,
    outcome: record.outcome,
    counts: { events: record.transitions.length, by_type: sortedCounts(record.counts) },
    transitions: record.transitions,
  })).sort((left, right) => (left.evolution_id < right.evolution_id ? -1 : left.evolution_id > right.evolution_id ? 1 : 0));
}

/**
 * 物化确定性记录：`evolution/records/<evolution_id>.json` + `state/self-manifest.json`。
 * 目录不存在时自动创建。
 */
export function materializeRecords(workDir) {
  const p = workPaths(workDir);
  fs.mkdirSync(p.evolutionRecords, { recursive: true });
  const records = rebuildRecords(workDir);
  for (const record of records) {
    writeJson(recordFile(workDir, record.evolution_id), record);
  }
  const manifest = rebuildManifest(workDir);
  writeManifest(workDir, manifest);
  return { records: records.length, manifest_entries: manifest.entries.length };
}

/** 只构建确定性记录投影（不写盘）。主代理的引擎可直接消费聚合结果。 */
export function rebuildRecords(workDir) {
  return rebuildRecordsFromEvents(readLedger(workDir).events);
}

/** `materializeRecords` 的别名：物化后返回聚合记录数组（供 evolution 引擎使用）。 */
export function materializeEvolutionRecords(workDir) {
  materializeRecords(workDir);
  return rebuildRecords(workDir);
}

function stripNondeterministic(value) {
  if (Array.isArray(value)) return value.map(stripNondeterministic);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (NONDETERMINISTIC_FIELDS.includes(key)) continue;
      out[key] = stripNondeterministic(item);
    }
    return out;
  }
  return value;
}

function deepDiff(expected, actual, pathText) {
  const expectedIsArray = Array.isArray(expected);
  const actualIsArray = Array.isArray(actual);
  if (expectedIsArray || actualIsArray) {
    if (!expectedIsArray || !actualIsArray) return { path: pathText, expected, actual };
    if (expected.length !== actual.length) return { path: `${pathText}.length`, expected: expected.length, actual: actual.length };
    for (let i = 0; i < expected.length; i++) {
      const diff = deepDiff(expected[i], actual[i], `${pathText}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const key of [...keys].sort()) {
      const diff = deepDiff(expected[key], actual[key], `${pathText}.${key}`);
      if (diff) return diff;
    }
    return null;
  }
  if (Object.is(expected, actual)) return null;
  return { path: pathText, expected: expected ?? null, actual: actual ?? null };
}

function readDiskRecords(workDir) {
  const p = workPaths(workDir);
  const map = new Map();
  if (!fs.existsSync(p.evolutionRecords)) return map;
  for (const file of fs.readdirSync(p.evolutionRecords).filter((name) => name.endsWith('.replay.json')).sort()) {
    const parsed = readJson(path.join(p.evolutionRecords, file), null);
    if (isPlainObject(parsed) && typeof parsed.evolution_id === 'string' && parsed.evolution_id) {
      map.set(parsed.evolution_id, parsed);
    }
  }
  return map;
}

/**
 * 从账本重建记录与 manifest，与磁盘物化结果做“确定性字段”深比较。
 * 磁盘缺失视为不一致（`first_mismatch.path` 为 `records.<id>` 或 `manifest`）。
 */
export function replayFromLedger(workDir) {
  const p = workPaths(workDir);
  const rebuiltRecords = rebuildRecordsFromEvents(readLedger(workDir).events);
  const rebuiltManifest = rebuildManifest(workDir);
  const diskRecords = readDiskRecords(workDir);
  let firstMismatch = null;
  let recordsCompared = 0;

  for (const record of rebuiltRecords) {
    const disk = diskRecords.get(record.evolution_id);
    if (!disk) {
      if (!firstMismatch) firstMismatch = { path: `records.${record.evolution_id}`, expected: 'present', actual: 'missing' };
      continue;
    }
    recordsCompared += 1;
    if (!firstMismatch) {
      const diff = deepDiff(stripNondeterministic(disk), stripNondeterministic(record), `records.${record.evolution_id}`);
      if (diff) firstMismatch = diff;
    }
  }
  for (const evolutionId of diskRecords.keys()) {
    if (!rebuiltRecords.some((record) => record.evolution_id === evolutionId)) {
      if (!firstMismatch) firstMismatch = { path: `records.${evolutionId}`, expected: 'missing', actual: 'present' };
    }
  }

  let manifestCompared = false;
  if (!fs.existsSync(p.selfManifest)) {
    if (!firstMismatch) firstMismatch = { path: 'manifest', expected: 'present', actual: 'missing' };
  } else {
    manifestCompared = true;
    if (!firstMismatch) {
      const diff = deepDiff(
        stripNondeterministic(readManifest(workDir)),
        stripNondeterministic(rebuiltManifest),
        'manifest',
      );
      if (diff) firstMismatch = diff;
    }
  }

  return {
    replay_equal: firstMismatch === null,
    first_mismatch: firstMismatch,
    compared: { records: recordsCompared, manifest: manifestCompared },
  };
}

/** `replayFromLedger` 的别名（引擎侧可传额外选项，目前忽略）。 */
export function replay(workDir, _options = {}) {
  return replayFromLedger(workDir);
}

// ---------------------------------------------------------------------------
// verify（D4 / §8.6）
// ---------------------------------------------------------------------------

function compareManifestEntries(diskManifest, rebuiltManifest) {
  const issues = [];
  const rebuiltByKey = new Map(rebuiltManifest.entries.map((entry) => [manifestKey(entry), entry]));
  const diskByKey = new Map(diskManifest.entries.map((entry) => [manifestKey(entry), entry]));
  for (const [key, diskEntry] of diskByKey) {
    const rebuilt = rebuiltByKey.get(key);
    if (!rebuilt) {
      issues.push({ code: 'LEDGER_MANIFEST_MISMATCH', detail: `manifest 条目 ${diskEntry.kind}/${diskEntry.id}（空间 ${diskEntry.space_id ?? 'root'}）不在账本重建结果中` });
      continue;
    }
    for (const field of ['last_evolution_id', 'version', 'digest', 'rollback_ref']) {
      if ((diskEntry[field] ?? null) !== (rebuilt[field] ?? null)) {
        issues.push({
          code: 'LEDGER_MANIFEST_MISMATCH',
          detail: `manifest 条目 ${diskEntry.kind}/${diskEntry.id} 的 ${field} 与账本不一致（磁盘 ${String(diskEntry[field] ?? 'null')}，账本 ${String(rebuilt[field] ?? 'null')}）`,
        });
      }
    }
  }
  for (const [key, rebuiltEntry] of rebuiltByKey) {
    if (!diskByKey.has(key)) {
      issues.push({ code: 'LEDGER_MANIFEST_MISMATCH', detail: `账本重建条目 ${rebuiltEntry.kind}/${rebuiltEntry.id} 缺失于磁盘 manifest` });
    }
  }
  return issues;
}

/**
 * 校验账本：哈希链、seq 连续性、applied 配对、批次存在、A3 授权、manifest 一致。
 * @param {string} workDir
 * @param {{ grants?: object[] }} options grants 由调用方传入（如 readGrants(workDir)）；
 *   不传则任何 A3 自动应用均报 LEDGER_A3_UNAUTHORIZED（v1.0 不自动读盘授权）。
 */
export function verifyLedger(workDir, { grants = null } = {}) {
  const p = workPaths(workDir);
  const { events, invalid_lines: invalidLines } = readLedger(workDir);
  const issues = [];

  if (invalidLines > 0) {
    issues.push({ code: 'LEDGER_EVENT_INVALID', detail: `账本有 ${invalidLines} 行不是合法 JSON，已跳过` });
  }

  // 逐条结构校验（可能被手工插入非法事件或未知字段）
  for (const event of events) {
    try {
      validateEvent(event);
    } catch (error) {
      if (error?.code === 'LEDGER_EVENT_INVALID') {
        issues.push({ code: 'LEDGER_EVENT_INVALID', seq: event.seq ?? null, evolution_id: event.evolution_id ?? null, detail: `第 ${String(event.seq ?? '?')} 条事件非法：${error.message}` });
      } else {
        throw error;
      }
    }
  }

  // seq 重复 / 空洞（全局单调）
  const seqCounts = new Map();
  const nonNumericSeq = [];
  for (const event of events) {
    const seq = Number(event.seq);
    if (!Number.isInteger(seq) || seq <= 0) {
      nonNumericSeq.push(event.seq);
      continue;
    }
    seqCounts.set(seq, (seqCounts.get(seq) ?? 0) + 1);
  }
  for (const [seq, count] of seqCounts) {
    if (count > 1) issues.push({ code: 'LEDGER_SEQ_DUPLICATE', seq, detail: `seq ${seq} 出现 ${count} 次` });
  }
  const maxSeq = seqCounts.size ? Math.max(...seqCounts.keys()) : 0;
  for (let seq = 1; seq <= maxSeq; seq++) {
    if (!seqCounts.has(seq)) issues.push({ code: 'LEDGER_SEQ_GAP', detail: `seq 序列缺少 ${seq}` });
  }

  // 哈希链
  let expectedPrevHash = null;
  for (const event of events) {
    if ((event.prev_hash ?? null) !== expectedPrevHash) {
      issues.push({ code: 'LEDGER_CHAIN_BROKEN', seq: event.seq ?? null, detail: `第 ${String(event.seq ?? '?')} 条事件的 prev_hash 与上一条 event_hash 不连续` });
    }
    const recomputed = hashEvent(event);
    if (event.event_hash !== recomputed) {
      issues.push({ code: 'LEDGER_CHAIN_BROKEN', seq: event.seq ?? null, detail: `第 ${String(event.seq ?? '?')} 条事件的 event_hash 与内容不匹配（可能被篡改）` });
    }
    expectedPrevHash = typeof event.event_hash === 'string' ? event.event_hash : null;
  }

  // applied 未配对
  const dangling = listDanglingApplies(events);
  for (const item of dangling) {
    issues.push({
      code: 'LEDGER_APPLY_UNPAIRED',
      seq: item.applied_seq,
      evolution_id: item.evolution_id,
      detail: `applied（批次 ${item.batch_id}）缺少 apply_confirmed/apply_failed，可执行 evolution reconcile 修复`,
    });
  }

  // 批次存在性（apply_failed 允许引用不存在的批次）
  const batchRefs = new Set();
  for (const event of events) {
    if (event.event !== 'applied' && event.event !== 'apply_confirmed') continue;
    const batchId = event.apply?.batch_id;
    if (typeof batchId === 'string' && batchId) batchRefs.add(batchId);
  }
  for (const batchId of batchRefs) {
    if (typeof batchId !== 'string' || batchId.includes('/') || batchId.includes('\\')) continue;
    if (!fs.existsSync(path.join(p.batches, `${batchId}.json`))) {
      issues.push({ code: 'LEDGER_BATCH_MISSING', batch_id: batchId, detail: `批次 ${batchId} 的批次记录不存在` });
    }
  }

  // A3 越权：decision.mode=auto 且 decision.autonomy_level=A3 必须有有效 grant
  const grantList = Array.isArray(grants) ? grants.filter(isPlainObject) : [];
  const activeA3Grants = grantList.filter((grant) => !grant.revoked_at && (grant.level ?? 'A3') === 'A3');
  for (const event of events) {
    if (event.event !== 'applied') continue;
    const decision = event.decision;
    if (!isPlainObject(decision) || decision.mode !== 'auto' || decision.autonomy_level !== 'A3') continue;
    const objectKind = event.object?.kind ?? null;
    const objectId = event.object?.id ?? null;
    const spaceId = event.space_id ?? 'root';
    const matched = activeA3Grants.some((grant) => grant.object_kind === objectKind
      && (grant.space_id ?? 'root') === spaceId
      // grant 若显式绑定 object_id，则只能授权该对象；未绑定则授权该对象类。
      && (grant.object_id === null || grant.object_id === undefined || (objectId !== null && grant.object_id === objectId)));
    if (!matched) {
      issues.push({
        code: 'LEDGER_A3_UNAUTHORIZED',
        seq: event.seq ?? null,
        evolution_id: event.evolution_id ?? null,
        detail: `A3 自动应用缺少有效 grant（对象 ${objectKind ?? '未知'}，空间 ${spaceId}）`,
      });
    }
  }

  // manifest 与账本重建结果比对（文件存在才比对）
  if (fs.existsSync(p.selfManifest)) {
    issues.push(...compareManifestEntries(readManifest(workDir), rebuildManifest(workDir)));
  }

  // 活动锁（未过期）说明有写入进行中/未释放；过期锁可被接管，不算违规
  if (fs.existsSync(p.evolutionLedgerLock)) {
    const lock = readJson(p.evolutionLedgerLock, null);
    if (!lockIsStale(p.evolutionLedgerLock, lock, new Date(), LEDGER_LOCK_TTL_MS)) {
      issues.push({
        code: 'LEDGER_LOCKED',
        detail: `账本锁被 ${isPlainObject(lock) && lock.owner ? lock.owner : '未知写入者'} 持有（acquired_at=${isPlainObject(lock) ? lock.acquired_at ?? '未知' : '未知'}）`,
      });
    }
  }

  const lastEvent = events.at(-1) ?? null;
  const lastSeq = lastEvent && Number.isFinite(Number(lastEvent.seq)) ? Number(lastEvent.seq) : 0;
  return {
    ok: issues.length === 0,
    issues,
    events: events.length,
    event_count: events.length,
    last_seq: lastSeq,
    last_event_hash: lastEvent && typeof lastEvent.event_hash === 'string' ? lastEvent.event_hash : null,
    dangling_applies: dangling.map((item) => ({ evolution_id: item.evolution_id, batch_id: item.batch_id })),
    dangling_count: dangling.length,
  };
}

/**
 * 只读状态汇总（默认不创建任何文件），供 CLI status 与引擎复用。
 * @returns {{ mode: string, paused: boolean, events: number, last_seq: number,
 *   last_event_hash: string|null, manifest: {version:number, entries:number}, manifest_ok: boolean,
 *   dangling_applies: object[], records: number, grants: number, invalid_lines: number,
 *   counters: object, verify_ok: boolean, issues: object[] }}
 */
export function evolutionStatus(workDir) {
  const config = readEvolutionConfig(workDir);
  const { events, invalid_lines: invalidLines } = readLedger(workDir);
  const grants = readGrants(workDir);
  const verification = verifyLedger(workDir, { grants });
  const manifest = readManifest(workDir);
  const records = rebuildRecordsFromEvents(events);
  const byType = {};
  for (const event of events) byType[event.event] = (byType[event.event] ?? 0) + 1;
  return {
    mode: config.mode,
    paused: config.paused,
    events: events.length,
    last_seq: verification.last_seq,
    last_event_hash: verification.last_event_hash,
    manifest: { version: manifest.version, entries: manifest.entries.length },
    manifest_ok: !verification.issues.some((issue) => issue.code === 'LEDGER_MANIFEST_MISMATCH'),
    dangling_applies: verification.dangling_applies,
    records: records.length,
    grants: grants.filter((grant) => !grant.revoked_at).length,
    invalid_lines: invalidLines,
    counters: byType,
    verify_ok: verification.ok,
    issues: verification.issues,
  };
}

// ---------------------------------------------------------------------------
// evolution-config（杀开关）与 A3 grant（D4 / §8.10）
// ---------------------------------------------------------------------------

/** 读进化配置；文件不存在返回默认值 `{ mode:'off', paused:false, max_ledger_events:200000, outcome_window_ms:0 }`，不落盘。 */
export function readEvolutionConfig(workDir) {
  const p = workPaths(workDir);
  const parsed = readJson(p.evolutionConfig, null);
  const config = { ...DEFAULT_EVOLUTION_CONFIG };
  if (isPlainObject(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'mode') {
        if (typeof value === 'string' && value) config.mode = value;
        continue;
      }
      if (key === 'paused') {
        if (typeof value === 'boolean') config.paused = value;
        continue;
      }
      if (key === 'max_ledger_events') {
        const maxEvents = Number(value);
        if (Number.isFinite(maxEvents) && maxEvents > 0) config.max_ledger_events = maxEvents;
        continue;
      }
      if (key === 'outcome_window_ms') {
        const windowMs = Number(value);
        if (Number.isFinite(windowMs) && windowMs >= 0) config.outcome_window_ms = windowMs;
        continue;
      }
      // 允许后续阶段扩展键（如 a3_autonomy）透传，避免引擎写入的配置被静默丢弃。
      if (value !== undefined) config[key] = value;
    }
  }
  return config;
}

/** 仅在显式变更/启用时写 evolution-config（合并默认值）。 */
export function ensureEvolutionConfig(workDir, patch = {}) {
  const p = workPaths(workDir);
  const current = readEvolutionConfig(workDir);
  const next = { ...current };
  if (isPlainObject(patch)) {
    if (patch.mode !== undefined) {
      if (!EVOLUTION_MODES.includes(patch.mode)) {
        throw ledgerError('EVOLUTION_CONFIG_INVALID', `非法 evolution.mode：${String(patch.mode)}（可选 ${EVOLUTION_MODES.join('/')}）`);
      }
      next.mode = patch.mode;
    }
    if (patch.paused !== undefined) next.paused = Boolean(patch.paused);
    if (patch.max_ledger_events !== undefined) {
      const value = Number(patch.max_ledger_events);
      if (!Number.isFinite(value) || value <= 0) throw ledgerError('EVOLUTION_CONFIG_INVALID', 'max_ledger_events 必须是正整数');
      next.max_ledger_events = value;
    }
    if (patch.outcome_window_ms !== undefined) {
      const value = Number(patch.outcome_window_ms);
      if (!Number.isFinite(value) || value < 0) throw ledgerError('EVOLUTION_CONFIG_INVALID', 'outcome_window_ms 必须是非负数');
      next.outcome_window_ms = value;
    }
    for (const [key, value] of Object.entries(patch)) {
      if (['mode', 'paused', 'max_ledger_events', 'outcome_window_ms'].includes(key)) continue;
      if (value !== undefined) next[key] = value; // 扩展键透传（如 a3_autonomy）
    }
  }
  writeJson(p.evolutionConfig, next);
  return next;
}

/** 便捷返回当前 evolution.mode。 */
export function evolutionMode(workDir) {
  return readEvolutionConfig(workDir).mode;
}

function readGrantStore(workDir) {
  const p = workPaths(workDir);
  const parsed = readJson(p.evolutionGrants, null);
  if (Array.isArray(parsed)) return { version: 1, grants: parsed.filter(isPlainObject) };
  if (!isPlainObject(parsed)) return { version: 1, grants: [] };
  return {
    version: Number.isFinite(Number(parsed.version)) ? Number(parsed.version) : 1,
    grants: Array.isArray(parsed.grants) ? parsed.grants.filter(isPlainObject) : [],
  };
}

function writeGrantStore(workDir, store) {
  writeJson(workPaths(workDir).evolutionGrants, { version: store.version ?? 1, grants: store.grants });
  return store.grants;
}

/** 读 A3 授权列表（返回 grant 数组，供 verify/check 使用）。 */
export function readGrants(workDir) {
  return readGrantStore(workDir).grants;
}

function newGrantId(now) {
  return `grant-${now.toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
}

/** 人类显式授予对象类/空间/等级的 grant，并写 grant_changed 事件。 */
export function grantA3(workDir, {
  objectKind,
  spaceId = 'root',
  level = 'A3',
  by = 'cli',
  objectId = null,
  ttlMs = null,
  quota = null,
  now = new Date(),
} = {}) {
  if (typeof objectKind !== 'string' || !objectKind.trim()) {
    throw ledgerError('LEDGER_EVENT_INVALID', 'grant 需要非空 object_kind');
  }
  const nowDate = toDate(now);
  const store = readGrantStore(workDir);
  const grant = {
    grant_id: newGrantId(nowDate),
    object_kind: objectKind.trim(),
    object_id: objectId ?? null,
    space_id: typeof spaceId === 'string' && spaceId.trim() ? spaceId.trim() : 'root',
    level,
    created_at: nowDate.toISOString(),
    by: typeof by === 'string' && by.trim() ? by.trim() : 'unknown-human',
    revoked_at: null,
  };
  if (Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0) grant.ttl_ms = Number(ttlMs);
  if (isPlainObject(quota)) grant.quota = quota;
  store.grants.push(grant);
  writeGrantStore(workDir, store);
  try {
    appendLedgerEvent(workDir, {
      evolution_id: 'system',
      event: 'grant_changed',
      space_id: grant.space_id,
      grant: {
        grant_id: grant.grant_id,
        object_kind: grant.object_kind,
        object_id: grant.object_id,
        space_id: grant.space_id,
        level: grant.level,
        action: 'granted',
        by: grant.by,
      },
    }, { owner: 'grant-cli', now: nowDate });
  } catch (error) {
    // 账本写入失败时回退授权存储，保证“授权一定有审计事件”。
    store.grants = store.grants.filter((item) => item.grant_id !== grant.grant_id);
    writeGrantStore(workDir, store);
    throw asLedgerUnwritable(error);
  }
  return grant;
}

/** 撤销 grant（标记 revoked_at），并写 grant_changed 事件；重复调用幂等返回原 grant。 */
export function revokeA3(workDir, { grantId, by = 'cli', reason = '', now = new Date() } = {}) {
  if (typeof grantId !== 'string' || !grantId.trim()) {
    throw ledgerError('GRANT_NOT_FOUND', 'revoke 需要非空 grant_id');
  }
  const nowDate = toDate(now);
  const store = readGrantStore(workDir);
  const index = store.grants.findIndex((grant) => grant.grant_id === grantId);
  if (index < 0) throw ledgerError('GRANT_NOT_FOUND', `未找到 grant：${grantId}`);
  const existing = store.grants[index];
  if (existing.revoked_at) return existing;
  const grant = {
    ...existing,
    revoked_at: nowDate.toISOString(),
    revoked_by: typeof by === 'string' && by.trim() ? by.trim() : 'unknown-human',
    ...(typeof reason === 'string' && reason.trim() ? { revoke_reason: reason.trim() } : {}),
  };
  store.grants[index] = grant;
  writeGrantStore(workDir, store);
  try {
    appendLedgerEvent(workDir, {
      evolution_id: 'system',
      event: 'grant_changed',
      space_id: grant.space_id ?? 'root',
      grant: {
        grant_id: grant.grant_id,
        object_kind: grant.object_kind,
        object_id: grant.object_id ?? null,
        space_id: grant.space_id ?? 'root',
        level: grant.level,
        action: 'revoked',
        by: grant.revoked_by,
        ...(grant.revoke_reason ? { reason: grant.revoke_reason } : {}),
      },
    }, { owner: 'grant-cli', now: nowDate });
  } catch (error) {
    store.grants[index] = existing;
    writeGrantStore(workDir, store);
    throw asLedgerUnwritable(error);
  }
  return grant;
}

/** A3 前置检查：paused > 无 grant > 范围不匹配；返回 `{ granted, level, reason, grant }`。 */
export function checkA3(workDir, options = {}) {
  const objectKind = options.objectKind ?? options.kind;
  const spaceId = options.spaceId ?? options.space_id ?? 'root';
  const objectId = options.objectId ?? options.object_id ?? null;
  const config = readEvolutionConfig(workDir);
  const targetSpace = typeof spaceId === 'string' && spaceId.trim() ? spaceId.trim() : 'root';
  if (config.paused) return { granted: false, level: 'A3', reason: 'a3_paused', grant: null };
  const grants = readGrants(workDir).filter((grant) => !grant.revoked_at);
  const spaceGrants = grants.filter((grant) => (grant.space_id ?? 'root') === targetSpace);
  const matching = spaceGrants
    .filter((grant) => (grant.level ?? 'A3') === 'A3')
    .find((grant) => grant.object_kind === objectKind
      && (grant.object_id === null || grant.object_id === undefined || (objectId !== null && grant.object_id === objectId)));
  if (matching) return { granted: true, level: matching.level ?? 'A3', reason: 'ok', grant: matching };
  // 有同对象类但空间不同，或有同空间但对象类不同，都算范围不匹配。
  if (grants.some((grant) => grant.object_kind === objectKind && (grant.level ?? 'A3') === 'A3')) {
    return { granted: false, level: 'A3', reason: 'a3_scope_mismatch', grant: null };
  }
  if (spaceGrants.length > 0) return { granted: false, level: 'A3', reason: 'a3_scope_mismatch', grant: null };
  return { granted: false, level: 'A3', reason: 'a3_not_granted', grant: null };
}
