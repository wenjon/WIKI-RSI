import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORK, readJson, writeJson, workPaths } from './state.mjs';
import { canonicalJson } from './gap-labels.mjs';
import { normalizeKey } from './tokenize.mjs';

/**
 * v1.0 阶段 B1：使用事件（usage-events）。
 *
 * 权威契约：openspec/changes/wiki-rsi-v1-0-b1-usage/design.md D6/D7；
 * docs/V1.0.0_SUBRECURSIVE_KB.md §10.1。
 *
 * 设计要点：
 * - 默认关闭：`state/usage-config.json` 不存在时一律不落盘（零文件），埋点调用返回
 *   `usage_disabled`，且不读取事件文件。
 * - 隐私优先：查询原文/问题文本/token/口令等敏感键在入口处丢弃，只保留归一化哈希
 *   (`query_hash`) 与长度；actor 一律落短哈希。
 * - 严格白名单：公共字段 + 每类型专有字段；未知字段整条拒绝并计数（fail-closed），
 *   但绝不抛错影响调用方。
 * - 确定性：event_id 由内容摘要生成（可由调用方显式覆盖）；同 event_id 二次写入丢弃。
 * - 单行 JSONL 追加；所有写入异常被隔离到 `state/usage-errors.json` 计数。
 */

export const USAGE_SCHEMA_VERSION = '1.0';
/** 聚类定义版本（D7：口径变更必须留痕，不静默改变结论）。 */
export const USAGE_DEFINITION_VERSION = '1.0.0';

export const EVENT_TYPES = [
  'query_result',
  'answer_feedback',
  'citation_event',
  'agent_step',
  'task_outcome',
  'deliverable_feedback',
  'skill_event',
];

export const CHANNELS = ['portal', 'api', 'cli', 'agent'];
export const REASON_CODES = [
  'missing_material',
  'stale_content',
  'unsupported_citation',
  'wrong_answer',
  'conflict',
  'other',
];
export const TASK_STATUSES = ['success', 'abandoned', 'handoff', 'repeated_query'];
export const DELIVERABLE_DECISIONS = ['adopted', 'partially_adopted', 'rejected'];
export const SKILL_ACTIONS = ['export', 'activation', 'invoke'];

/** 公共字段（§10.1）。字段顺序固定，保证同一输入逐字节可重现。 */
export const COMMON_FIELDS = [
  'schema_version',
  'event_id',
  'event_type',
  'occurred_at',
  'space_id',
  'actor_key',
  'role',
  'channel',
  'agent_id',
  'agent_version',
  'skill_pack_id',
  'version',
];

const COMMON_FIELDS_SET = new Set(COMMON_FIELDS);

/**
 * 每类型专有字段白名单。与公共字段重名的（version / agent_id / skill_pack_id）
 * 不在此重复声明，统一走公共字段。
 */
export const EVENT_FIELDS = {
  query_result: [
    'query_hash',
    'query_length',
    'confidence',
    'evidence_score',
    'coverage_gap',
    'fallback_reason',
    'route_trace',
    'nodes_visited',
    'truncated',
    'stop_reason',
    'result_ids',
    'space_ids',
  ],
  answer_feedback: ['query_hash', 'query_id', 'page_id', 'claim_id', 'helpful', 'reason_code'],
  citation_event: ['query_hash', 'claim_id', 'page_id', 'expanded_evidence', 'citation_missing'],
  agent_step: [
    'query_hash',
    'tool_sequence',
    'prune_reason',
    'llm_ungrounded_citation',
    'external_degraded',
    'duration_ms',
    'fallback_reason',
    'llm_used',
  ],
  task_outcome: [
    'query_hash',
    'success',
    'status',
    'duration_ms',
    'material_request_id',
    'decision_item_id',
    'stop_reason',
  ],
  deliverable_feedback: ['deliverable_id', 'decision', 'reason_code'],
  skill_event: ['action'],
};

/** 敏感键：命中即丢弃（不落原文），必要时由调用方传入的可哈希文本来补 query_hash。 */
const SENSITIVE_KEYS = new Set([
  'query',
  'query_text',
  'question',
  'text',
  'content',
  'raw_text',
  'prompt',
  'body',
  'password',
  'passwd',
  'token',
  'access_token',
  'refresh_token',
  'authorization',
  'secret',
  'api_key',
  'apikey',
  'private_key',
  'credential',
  'credentials',
  'session',
  'session_token',
  'cookie',
]);

const ROUTE_TRACE_FIELDS = [
  'visited',
  'nodes_visited',
  'expanded',
  'truncated',
  'stop_reason',
  'space_ids',
  'pruned',
  'via',
];

const DEFAULT_CONFIG = {
  version: 1,
  enabled: false,
  retention_days: null,
  sample_rate: 1,
  min_support: 2,
  spaces: null,
};

const SPACE_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,63}$/;
const REASON_PATTERN = /^[a-z0-9_.:-]{1,80}$/;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function sha256Short(text, length) {
  return sha256Hex(text).slice(0, length);
}

/** 工作区中的使用事件文件布局（不改变 state.mjs 既有路径契约）。 */
export function usagePaths(workDir = DEFAULT_WORK) {
  const base = workPaths(workDir);
  return {
    root: base.root,
    config: path.join(base.state, 'usage-config.json'),
    events: path.join(base.state, 'usage-events.jsonl'),
    errors: path.join(base.state, 'usage-errors.json'),
    viewsDir: path.join(base.root, 'views', 'usage'),
    gapsView: path.join(base.root, 'views', 'usage', 'gaps-live.json'),
    systemView: path.join(base.root, 'views', 'usage', 'system.json'),
    contentErrorsView: path.join(base.root, 'views', 'usage', 'content-errors.json'),
    manifest: path.join(base.root, 'views', 'usage', 'manifest.json'),
    metaFeedback: path.join(base.metaDir, 'feedback.jsonl'),
  };
}

/** 查询特征哈希：归一化（NFKC + 小写 + 去空白）后取 sha256 前 16 位。 */
export function queryFeatureHash(text) {
  return sha256Short(`usage-query:${normalizeKey(text)}`, 16);
}

/** actor 短哈希：原始身份只作为输入，不落盘。 */
export function actorKeyHash(actor) {
  if (actor === null || actor === undefined || actor === '') return sha256Short('usage-actor:anonymous', 12);
  return sha256Short(`usage-actor:${String(actor)}`, 12);
}

/** 确定性 event_id：类型 + 时间 + actor + 载荷摘要，前 16 位十六进制。 */
export function generateEventId({ eventType, occurredAt, actorHash, payload }) {
  const payloadDigest = sha256Hex(canonicalJson(payload ?? {}));
  return sha256Short(`${eventType}|${occurredAt}|${actorHash}|${payloadDigest}`, 16);
}

function cloneDefaultConfig() {
  return { ...DEFAULT_CONFIG };
}

/**
 * 校验配置对象。未知键、类型错误的键都会使配置判为无效（fail-closed）。
 * 返回 { valid, errors, config }；valid=false 时 config 仍固定为默认关闭。
 */
export function validateUsageConfig(raw) {
  const errors = [];
  const config = cloneDefaultConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['配置必须是 JSON 对象'], config };
  }
  const allowed = new Set(Object.keys(DEFAULT_CONFIG));
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) errors.push(`未知配置键: ${key}`);
  }
  if (raw.version !== undefined) {
    if (raw.version !== 1) errors.push('version 仅支持 1');
    else config.version = 1;
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') errors.push('enabled 必须是布尔值');
    else config.enabled = raw.enabled;
  }
  if (raw.retention_days !== undefined && raw.retention_days !== null) {
    if (!Number.isInteger(raw.retention_days) || raw.retention_days <= 0) {
      errors.push('retention_days 必须是正整数或 null');
    } else {
      config.retention_days = raw.retention_days;
    }
  }
  if (raw.sample_rate !== undefined) {
    if (typeof raw.sample_rate !== 'number' || !(raw.sample_rate > 0 && raw.sample_rate <= 1)) {
      errors.push('sample_rate 必须在 (0, 1] 之间');
    } else {
      config.sample_rate = raw.sample_rate;
    }
  }
  if (raw.min_support !== undefined) {
    if (!Number.isInteger(raw.min_support) || raw.min_support < 1) {
      errors.push('min_support 必须是 >=1 的整数');
    } else {
      config.min_support = raw.min_support;
    }
  }
  if (raw.spaces !== undefined && raw.spaces !== null) {
    if (!Array.isArray(raw.spaces) || raw.spaces.some((item) => typeof item !== 'string' || !SPACE_PATTERN.test(item))) {
      errors.push('spaces 必须是空间 id 字符串数组或 null');
    } else {
      config.spaces = [...raw.spaces];
    }
  }
  const valid = errors.length === 0;
  // 无效配置一律按关闭处理，避免“半坏配置仍采集”。
  if (!valid) config.enabled = false;
  return { valid, errors, config };
}

/**
 * 读取使用事件配置。
 * - 文件缺失：默认关闭（不创建文件）。
 * - 文件损坏：fail-closed 关闭，并带 errors 说明。
 */
export function loadUsageConfig(workDir = DEFAULT_WORK) {
  const file = usagePaths(workDir).config;
  let exists = false;
  try {
    exists = fs.existsSync(file);
  } catch {
    exists = false;
  }
  if (!exists) {
    return { ...cloneDefaultConfig(), exists: false, valid: true, errors: [] };
  }
  const raw = readJson(file, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...cloneDefaultConfig(), exists: true, valid: false, errors: ['配置文件不是合法 JSON 对象'] };
  }
  const checked = validateUsageConfig(raw);
  return { ...checked.config, exists: true, valid: checked.valid, errors: checked.errors };
}

/** 显式写配置（仅由 CLI / 运维调用；默认关闭路径绝不自动创建）。 */
export function writeUsageConfig(workDir = DEFAULT_WORK, input = {}) {
  const checked = validateUsageConfig({ version: 1, ...input });
  if (!checked.valid) throw new Error(`使用事件配置无效：${checked.errors.join('；')}`);
  const out = {
    version: 1,
    enabled: checked.config.enabled === true,
    retention_days: checked.config.retention_days,
    sample_rate: checked.config.sample_rate,
    min_support: checked.config.min_support,
    spaces: checked.config.spaces,
  };
  writeJson(usagePaths(workDir).config, out);
  return out;
}

/** 采集开关：仅显式 `enabled=true` 且配置合法时开启。 */
export function usageEnabled(workDir = DEFAULT_WORK) {
  const config = loadUsageConfig(workDir);
  return config.valid === true && config.enabled === true;
}

/** 读取事件（跳过损坏行；文件不存在或不可读时返回空数组）。 */
export function readUsageEvents(workDir = DEFAULT_WORK) {
  const file = usagePaths(workDir).events;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === 'object' && !Array.isArray(value)) events.push(value);
    } catch {
      // 损坏行忽略，不阻断后续事件。
    }
  }
  return events;
}

/** 读取错误计数器；损坏时返回空计数，不抛错。 */
export function readUsageErrors(workDir = DEFAULT_WORK) {
  const saved = readJson(usagePaths(workDir).errors, null);
  if (!saved || typeof saved !== 'object') {
    return { version: 1, updated_at: null, counters: {} };
  }
  return {
    version: 1,
    updated_at: typeof saved.updated_at === 'string' ? saved.updated_at : null,
    counters: saved.counters && typeof saved.counters === 'object' ? saved.counters : {},
  };
}

function bumpUsageError(workDir, counter, detail = null) {
  try {
    const file = usagePaths(workDir).errors;
    const current = readUsageErrors(workDir);
    const counters = { ...current.counters };
    counters[counter] = (Number(counters[counter]) || 0) + 1;
    const next = {
      version: 1,
      updated_at: new Date().toISOString(),
      counters,
    };
    if (detail) next.last_error = detail;
    writeJson(file, next);
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isUnitFloat(value) {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isIdText(value, max = 128) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isTextOrNull(value, max = 200) {
  return value === null || (typeof value === 'string' && value.length <= max);
}

function normalizeOccurredAt(value) {
  if (value === undefined || value === null) return new Date().toISOString();
  if (typeof value !== 'string' || !value.trim()) return null;
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return null;
  return time.toISOString();
}

function sanitizeRouteTrace(value, onSanitized) {
  if (!isPlainObject(value)) return undefined;
  const out = {};
  const allowed = new Set(ROUTE_TRACE_FIELDS);
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) {
      onSanitized?.();
      continue;
    }
    if (key === 'visited' || key === 'nodes_visited' || key === 'expanded') {
      if (isNonNegativeInteger(item)) out[key] = item;
    } else if (key === 'truncated' || key === 'pruned') {
      if (typeof item === 'boolean') out[key] = item;
    } else if (key === 'stop_reason') {
      if (isTextOrNull(item, 120)) out[key] = item;
    } else if (key === 'space_ids') {
      if (Array.isArray(item) && item.every((id) => typeof id === 'string' && id.length <= 64)) {
        out[key] = item.slice(0, 16);
      }
    } else if (key === 'via') {
      if (isTextOrNull(item, 40)) out[key] = item;
    }
  }
  return out;
}

/**
 * 记录一条使用事件。
 *
 * @param {object} event 事件对象；`actor_key` 传原始身份标识（内部哈希），
 *   敏感键（query/text/token 等）会被丢弃，可在 query_hash 缺失时由 `query` 原文
 *   补出归一化哈希。
 * @returns {{accepted:boolean, reason?:string, event_id?:string, fields?:string[]}}
 */
export function recordUsage(event, { workDir = DEFAULT_WORK } = {}) {
  try {
    return recordUsageInner(event, workDir);
  } catch {
    // 埋点绝不向业务路径抛错。
    try {
      bumpUsageError(workDir, 'internal_error');
    } catch {
      // 忽略。
    }
    return { accepted: false, reason: 'internal_error' };
  }
}

function recordUsageInner(input, workDir) {
  const config = loadUsageConfig(workDir);
  if (!config.valid || config.enabled !== true) {
    return { accepted: false, reason: 'usage_disabled' };
  }
  if (!isPlainObject(input)) {
    bumpUsageError(workDir, 'rejected_invalid_field', { reason: 'event_not_object' });
    return { accepted: false, reason: 'invalid_field', fields: ['event'] };
  }

  const eventType = typeof input.event_type === 'string' ? input.event_type : '';
  if (!EVENT_TYPES.includes(eventType)) {
    bumpUsageError(workDir, 'rejected_unknown_event_type', {
      reason: 'unknown_event_type',
      fields: [String(eventType).slice(0, 40)],
    });
    return { accepted: false, reason: 'unknown_event_type' };
  }

  const allowed = new Set([...COMMON_FIELDS, ...EVENT_FIELDS[eventType]]);
  const clean = {};
  const unknownFields = [];
  let sensitiveHits = 0;
  let sensitiveText = null;
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (SENSITIVE_KEYS.has(key)) {
      sensitiveHits += 1;
      if (sensitiveText === null && typeof value === 'string' && value.trim()) sensitiveText = value;
      continue;
    }
    if (!allowed.has(key)) {
      unknownFields.push(key);
      continue;
    }
    clean[key] = value;
  }
  if (unknownFields.length > 0) {
    bumpUsageError(workDir, 'rejected_unknown_fields', {
      reason: 'unknown_fields',
      event_type: eventType,
      fields: unknownFields.slice(0, 8),
    });
    return { accepted: false, reason: 'unknown_fields', fields: unknownFields };
  }

  const occurredAt = normalizeOccurredAt(clean.occurred_at);
  if (!occurredAt) {
    bumpUsageError(workDir, 'rejected_invalid_field', { reason: 'invalid_occurred_at', event_type: eventType });
    return { accepted: false, reason: 'invalid_field', fields: ['occurred_at'] };
  }

  const spaceId = clean.space_id === undefined ? 'root' : clean.space_id;
  if (typeof spaceId !== 'string' || !SPACE_PATTERN.test(spaceId)) {
    bumpUsageError(workDir, 'rejected_invalid_field', { reason: 'invalid_space_id', event_type: eventType });
    return { accepted: false, reason: 'invalid_field', fields: ['space_id'] };
  }

  const channel = clean.channel === undefined ? 'cli' : clean.channel;
  if (!CHANNELS.includes(channel)) {
    bumpUsageError(workDir, 'rejected_invalid_field', { reason: 'invalid_channel', event_type: eventType });
    return { accepted: false, reason: 'invalid_field', fields: ['channel'] };
  }

  let role = clean.role === undefined ? null : clean.role;
  if (role !== null && (typeof role !== 'string' || role.length > 32)) {
    bumpUsageError(workDir, 'rejected_invalid_field', { reason: 'invalid_role', event_type: eventType });
    return { accepted: false, reason: 'invalid_field', fields: ['role'] };
  }

  const actorHash = actorKeyHash(clean.actor_key);

  let queryHash = clean.query_hash;
  if (queryHash !== undefined && queryHash !== null) {
    if (typeof queryHash !== 'string' || !/^[0-9a-f]{8,64}$/.test(queryHash)) {
      bumpUsageError(workDir, 'rejected_invalid_field', { reason: 'invalid_query_hash', event_type: eventType });
      return { accepted: false, reason: 'invalid_field', fields: ['query_hash'] };
    }
  } else if (sensitiveText !== null) {
    queryHash = queryFeatureHash(sensitiveText);
  } else {
    queryHash = null;
  }

  const payload = {};
  const failures = [];
  let sanitizedNested = 0;
  const sanitizeCallback = () => {
    sanitizedNested += 1;
  };

  const push = (key, value, validate) => {
    if (value === undefined || value === null) return;
    if (!validate(value)) {
      failures.push(key);
      return;
    }
    payload[key] = value;
  };

  if (queryHash !== null && EVENT_FIELDS[eventType].includes('query_hash')) payload.query_hash = queryHash;

  if (eventType === 'query_result') {
    push('query_length', clean.query_length ?? (sensitiveText !== null ? sensitiveText.length : undefined), isNonNegativeInteger);
    push('confidence', clean.confidence, isUnitFloat);
    push('evidence_score', clean.evidence_score, isUnitFloat);
    push('coverage_gap', clean.coverage_gap, (value) => typeof value === 'boolean');
    push('fallback_reason', clean.fallback_reason, (value) => isTextOrNull(value, 120));
    push('nodes_visited', clean.nodes_visited, isNonNegativeInteger);
    push('truncated', clean.truncated, (value) => typeof value === 'boolean');
    push('stop_reason', clean.stop_reason, (value) => isTextOrNull(value, 120));
    if (clean.result_ids !== undefined) {
      if (!Array.isArray(clean.result_ids) || !clean.result_ids.every((id) => isIdText(id))) {
        failures.push('result_ids');
      } else {
        payload.result_ids = clean.result_ids.slice(0, 16);
      }
    }
    if (clean.space_ids !== undefined) {
      if (!Array.isArray(clean.space_ids) || !clean.space_ids.every((id) => typeof id === 'string' && SPACE_PATTERN.test(id))) {
        failures.push('space_ids');
      } else {
        payload.space_ids = clean.space_ids.slice(0, 16);
      }
    }
    if (clean.route_trace !== undefined) {
      if (!isPlainObject(clean.route_trace)) {
        failures.push('route_trace');
      } else {
        const trace = sanitizeRouteTrace(clean.route_trace, sanitizeCallback);
        if (trace && Object.keys(trace).length > 0) payload.route_trace = trace;
      }
    }
  } else if (eventType === 'answer_feedback') {
    push('query_id', clean.query_id, (value) => isIdText(value));
    push('page_id', clean.page_id, (value) => isIdText(value));
    push('claim_id', clean.claim_id, (value) => isIdText(value));
    if (clean.helpful === undefined) failures.push('helpful');
    else push('helpful', clean.helpful, (value) => typeof value === 'boolean');
    if (clean.reason_code !== undefined && clean.reason_code !== null) {
      push('reason_code', clean.reason_code, (value) => typeof value === 'string' && REASON_CODES.includes(value));
    }
  } else if (eventType === 'citation_event') {
    push('claim_id', clean.claim_id, (value) => isIdText(value));
    push('page_id', clean.page_id, (value) => isIdText(value));
    push('expanded_evidence', clean.expanded_evidence, (value) => typeof value === 'boolean');
    push('citation_missing', clean.citation_missing, (value) => typeof value === 'boolean');
  } else if (eventType === 'agent_step') {
    if (clean.tool_sequence !== undefined) {
      if (!Array.isArray(clean.tool_sequence) || !clean.tool_sequence.every((tool) => typeof tool === 'string' && tool.length <= 40)) {
        failures.push('tool_sequence');
      } else {
        payload.tool_sequence = clean.tool_sequence.slice(0, 16);
      }
    }
    push('prune_reason', clean.prune_reason, (value) => isTextOrNull(value, 80));
    push('llm_ungrounded_citation', clean.llm_ungrounded_citation, (value) => typeof value === 'boolean');
    push('external_degraded', clean.external_degraded, (value) => typeof value === 'boolean');
    push('duration_ms', clean.duration_ms, (value) => isFiniteNumber(value) && value >= 0);
    push('fallback_reason', clean.fallback_reason, (value) => isTextOrNull(value, 120));
    push('llm_used', clean.llm_used, (value) => typeof value === 'boolean');
  } else if (eventType === 'task_outcome') {
    if (clean.success === undefined && clean.status === undefined) failures.push('success_or_status');
    push('success', clean.success, (value) => typeof value === 'boolean');
    push('status', clean.status, (value) => typeof value === 'string' && TASK_STATUSES.includes(value));
    push('duration_ms', clean.duration_ms, (value) => isFiniteNumber(value) && value >= 0);
    push('material_request_id', clean.material_request_id, (value) => isIdText(value));
    push('decision_item_id', clean.decision_item_id, (value) => isIdText(value));
    push('stop_reason', clean.stop_reason, (value) => isTextOrNull(value, 120));
  } else if (eventType === 'deliverable_feedback') {
    if (clean.deliverable_id === undefined) failures.push('deliverable_id');
    else push('deliverable_id', clean.deliverable_id, (value) => isIdText(value));
    if (clean.decision === undefined) failures.push('decision');
    else push('decision', clean.decision, (value) => typeof value === 'string' && DELIVERABLE_DECISIONS.includes(value));
    if (clean.reason_code !== undefined && clean.reason_code !== null) {
      push('reason_code', clean.reason_code, (value) => typeof value === 'string' && REASON_CODES.includes(value));
    }
  } else if (eventType === 'skill_event') {
    if (clean.action === undefined) failures.push('action');
    else push('action', clean.action, (value) => typeof value === 'string' && SKILL_ACTIONS.includes(value));
  }

  // 公共字段值的类型校验（agent_id / agent_version / skill_pack_id / version 允许字符串或数字）。
  for (const key of ['agent_id', 'agent_version', 'skill_pack_id', 'version']) {
    const value = clean[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' && !isFiniteNumber(value)) failures.push(key);
  }

  if (failures.length > 0) {
    bumpUsageError(workDir, 'rejected_invalid_field', {
      reason: 'invalid_field',
      event_type: eventType,
      fields: [...new Set(failures)].slice(0, 8),
    });
    return { accepted: false, reason: 'invalid_field', fields: [...new Set(failures)] };
  }

  if (config.spaces && config.spaces.length > 0 && !config.spaces.includes(spaceId)) {
    bumpUsageError(workDir, 'space_out_of_range', { event_type: eventType, space_id: spaceId });
    return { accepted: false, reason: 'space_out_of_range' };
  }

  let eventId = null;
  if (clean.event_id !== undefined && clean.event_id !== null) {
    if (typeof clean.event_id !== 'string' || !/^[A-Za-z0-9:._-]{1,64}$/.test(clean.event_id)) {
      bumpUsageError(workDir, 'rejected_invalid_field', { reason: 'invalid_event_id', event_type: eventType });
      return { accepted: false, reason: 'invalid_field', fields: ['event_id'] };
    }
    eventId = clean.event_id;
  }
  if (!eventId) {
    eventId = generateEventId({ eventType, occurredAt, actorHash, payload });
  }

  // 确定性采样（只依赖 event_id 摘要，不依赖墙钟）。
  const sampleRate = config.sample_rate;
  if (sampleRate < 1) {
    const bucket = Number.parseInt(eventId.slice(0, 8), 16) / 0xffffffff;
    if (!(bucket < sampleRate)) {
      bumpUsageError(workDir, 'sampled_out', { event_type: eventType });
      return { accepted: false, reason: 'sampled_out' };
    }
  }

  // 去重：同一 event_id 不产生重复行。
  const existing = readUsageEvents(workDir);
  if (existing.some((item) => item.event_id === eventId)) {
    bumpUsageError(workDir, 'deduplicated', { event_type: eventType });
    return { accepted: false, reason: 'duplicate_event_id', event_id: eventId };
  }

  const finalEvent = {
    schema_version: USAGE_SCHEMA_VERSION,
    event_id: eventId,
    event_type: eventType,
    occurred_at: occurredAt,
    space_id: spaceId,
    actor_key: actorHash,
    role,
    channel,
    agent_id: clean.agent_id ?? null,
    agent_version: clean.agent_version ?? null,
    skill_pack_id: clean.skill_pack_id ?? null,
    version: clean.version ?? null,
  };
  for (const key of Object.keys(payload).sort()) {
    if (COMMON_FIELDS_SET.has(key)) continue;
    finalEvent[key] = payload[key];
  }

  try {
    const file = usagePaths(workDir).events;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(finalEvent)}\n`, 'utf8');
  } catch {
    bumpUsageError(workDir, 'write_failed', { event_type: eventType, event_id: eventId });
    return { accepted: false, reason: 'write_failed', event_id: eventId };
  }

  if (sensitiveHits > 0) bumpUsageError(workDir, 'sanitized_fields', { event_type: eventType });
  if (sanitizedNested > 0) bumpUsageError(workDir, 'sanitized_nested_fields', { event_type: eventType });

  return { accepted: true, event_id: eventId };
}

/** 时间戳范围过滤（retention 用；数据截止点由调用方给出，不用墙钟）。 */
export function filterByRetention(events, { dataCutoff, retentionDays } = {}) {
  if (!retentionDays || !dataCutoff) return events;
  const cutoffMs = new Date(dataCutoff).getTime() - retentionDays * 24 * 60 * 60 * 1000;
  if (Number.isNaN(cutoffMs)) return events;
  return events.filter((event) => {
    const time = new Date(event.occurred_at).getTime();
    return !Number.isNaN(time) && time >= cutoffMs;
  });
}

/** 数据截止点：事件中最大的 occurred_at（确定性，不依赖墙钟）。 */
export function dataCutoffOf(events) {
  let cutoff = null;
  for (const event of events) {
    if (typeof event.occurred_at !== 'string') continue;
    if (cutoff === null || event.occurred_at > cutoff) cutoff = event.occurred_at;
  }
  return cutoff;
}

/**
 * 清理超出保留期的事件（显式 `usage prune` 才调用）。
 * @returns {{status:string, removed:number, kept:number}}
 */
export function pruneUsageEvents(workDir = DEFAULT_WORK, { now = new Date() } = {}) {
  const config = loadUsageConfig(workDir);
  if (!config.valid || config.enabled !== true) return { status: 'disabled', removed: 0, kept: 0 };
  if (config.retention_days === null) return { status: 'retention_unset', removed: 0, kept: readUsageEvents(workDir).length };
  const file = usagePaths(workDir).events;
  if (!fs.existsSync(file)) return { status: 'no_events', removed: 0, kept: 0 };
  const events = readUsageEvents(workDir);
  const cutoffMs = new Date(now).getTime() - config.retention_days * 24 * 60 * 60 * 1000;
  const kept = events.filter((event) => {
    const time = new Date(event.occurred_at).getTime();
    return !Number.isNaN(time) && time >= cutoffMs;
  });
  const removed = events.length - kept.length;
  if (removed > 0) {
    fs.writeFileSync(file, kept.map((event) => JSON.stringify(event)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
    bumpUsageError(workDir, 'pruned', { removed });
  }
  return { status: 'ok', removed, kept: kept.length };
}

/**
 * 由查询结果构造 query_result 事件（埋点复用，避免各出口重复拼字段）。
 * 注意：`query` 原文由 recordUsage 入口丢弃并转成 query_hash。
 */
export function buildQueryResultEvent(input = {}) {
  const result = input.result && typeof input.result === 'object' ? input.result : {};
  const question = String(input.question ?? result.query ?? '');
  const trace = result.trace && typeof result.trace === 'object' ? result.trace : {};
  const pages = Array.isArray(result.pages) ? result.pages : [];
  const citations = Array.isArray(result.citations) ? result.citations : [];
  const expanded = Array.isArray(trace.expanded) ? trace.expanded : [];
  const visited = (Array.isArray(trace.index_route) ? trace.index_route.length : 0)
    + expanded.length
    + (Array.isArray(trace.alias_boost) ? trace.alias_boost.length : 0)
    + pages.length;
  const event = {
    event_type: 'query_result',
    occurred_at: input.occurred_at ?? new Date().toISOString(),
    space_id: input.space_id ?? result.space_id ?? 'root',
    actor_key: input.actor ?? 'anonymous',
    role: input.role ?? null,
    channel: input.channel ?? 'api',
    agent_id: input.agent_id ?? null,
    agent_version: input.agent_version ?? null,
    query: question,
    query_length: question.length,
    coverage_gap: Boolean(result.coverage_gap),
    fallback_reason: result.fallback_reason ?? null,
    route_trace: {
      visited,
      truncated: Boolean(result.truncated ?? trace.truncated),
      stop_reason: result.stop_reason ?? trace.stop_reason ?? null,
    },
  };
  if (typeof result.confidence === 'number' && Number.isFinite(result.confidence)) {
    event.confidence = result.confidence;
  }
  if (typeof result.evidence_score === 'number' && Number.isFinite(result.evidence_score)) {
    event.evidence_score = result.evidence_score;
  }
  if (pages.length > 0) {
    event.result_ids = pages.slice(0, 5).map((page) => page.id).filter((id) => typeof id === 'string');
  }
  if (expanded.length > 0) {
    event.route_trace.expanded = expanded.length;
  }
  return event;
}

/**
 * 由查询结果构造 citation_event（引文有效性信号）；无引文时返回 null。
 */
export function buildCitationEvent(input = {}) {
  const result = input.result && typeof input.result === 'object' ? input.result : {};
  const citations = Array.isArray(result.citations) ? result.citations : [];
  const fallback = result.fallback_reason ?? null;
  const ungrounded = fallback === 'llm_ungrounded_citation';
  if (citations.length === 0 && !ungrounded) return null;
  const citation = citations[0] ?? null;
  const question = String(input.question ?? result.query ?? '');
  return {
    event_type: 'citation_event',
    occurred_at: input.occurred_at ?? new Date().toISOString(),
    space_id: input.space_id ?? result.space_id ?? 'root',
    actor_key: input.actor ?? 'anonymous',
    role: input.role ?? null,
    channel: input.channel ?? 'api',
    query: question,
    page_id: citation?.page_id ?? null,
    claim_id: Array.isArray(citation?.claim_ids) && citation.claim_ids.length > 0 ? citation.claim_ids[0] : null,
    citation_missing: ungrounded,
    expanded_evidence: citations.some((item) => Array.isArray(item.source_doc_ids) && item.source_doc_ids.length > 0),
  };
}

/**
 * 查询出口埋点：一次查询记 query_result + （有引文时）citation_event。
 * 返回每条事件的 accepted 结果，供调用方在调试时查看；绝不抛错。
 */
export function recordQueryUsage(workDir, input = {}) {
  const outcomes = [];
  try {
    outcomes.push(recordUsage(buildQueryResultEvent(input), { workDir }));
  } catch {
    outcomes.push({ accepted: false, reason: 'internal_error' });
  }
  try {
    const citation = buildCitationEvent(input);
    if (citation) outcomes.push(recordUsage(citation, { workDir }));
  } catch {
    // 引文事件失败不影响查询结果。
  }
  return outcomes;
}

/**
 * 反馈出口埋点：helpful/not_helpful 记 answer_feedback（原文只落 query_hash）。
 */
export function recordFeedbackUsage(workDir, input = {}) {
  try {
    const event = {
      event_type: 'answer_feedback',
      occurred_at: input.occurred_at ?? new Date().toISOString(),
      space_id: input.space_id ?? 'root',
      actor_key: input.actor ?? 'anonymous',
      role: input.role ?? null,
      channel: input.channel ?? 'api',
      query: String(input.text ?? input.query ?? ''),
      query_id: input.query_id ?? null,
      page_id: input.page_id ?? null,
      claim_id: input.claim_id ?? null,
      helpful: input.helpful === true,
      reason_code: input.reason_code ?? null,
    };
    return recordUsage(event, { workDir });
  } catch {
    return { accepted: false, reason: 'internal_error' };
  }
}
