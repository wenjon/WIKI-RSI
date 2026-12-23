/**
 * B1「最小运营大盘」指标计算与派生视图（design D8 / docs §10.3–§10.4）。
 *
 * 只读：本模块只读取 `.work` 下的状态与事件，不写任何事实源。
 * 显式构建（buildOpsDashboard）才写 `.work/views/ops/`：
 *   manifest.json / adoption.json / quality.json / summary.md
 * 默认（未显式调用）零文件。
 *
 * 硬约束：
 * - 8 个指标全部带 `{value, numerator, denominator, definition_version, window, insufficient_data}`；
 *   分母为 0 或无数据 → `value=null` + `insufficient_data=true`，绝不用 0 冒充。
 * - 复用 G9 的 `computeDecisionAdoption`；候选采纳率与 G9 `candidate_adoption_rate` 同口径
 *   （approve ÷ 全部候选，即 status ∈ approved/applied 或审核结论 approve/modify）。
 * - 最小聚合组 `ops.min_cohort=5`：样本 <5 只展示 `<5`，保留原始分子/分母（raw 计数），
 *   抑制时 `value=null`、`raw_value` 保留。
 * - 聚合维度 period × space × role × channel；business 只看授权空间（users.json 缺失/非法按无授权），
 *   space_admin 只看自身管理的空间，system 看全局；不做个人排行榜、不做单一综合分。
 * - 幂等：同输入两次构建输出逐字节一致（无 generated_at；窗口只由 data_cutoff 反推，
 *   可选 `now` 仅用于彻底无数据时固定窗口边界）。
 * - 源变化由 readOpsDashboard 只读比对 manifest 中的指标源摘要后标 stale，不写盘。
 *
 * 依赖的并行交付：`state/usage-events.jsonl` 由 usage-events 模块追加（D6 schema v1）；
 * 本模块只读该 JSONL，不创建、不修改它。缺失时事件类指标为 null 并显式 `source_missing`。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, workPaths, writeJson } from './state.mjs';
import { readUsers, ROLE_BUSINESS } from './users.mjs';
import { readCandidates } from './candidates.mjs';
import { readReviews } from './review.mjs';
import { computeDecisionAdoption } from './metrics.mjs';
import { readDecisionWindowState } from './decision-window.mjs';
import { readMaterialRequests } from './material-request.mjs';
import { sha256Hex, sourceDigest, stableStringify } from './competency.mjs';
import { actorKeyHash } from './usage-events.mjs';

/* ------------------------------------------------------------------ *
 * 常量与指标定义
 * ------------------------------------------------------------------ */

export const OPS_SCHEMA_VERSION = 'wiki-rsi-ops-dashboard/1';
export const OPS_DEFINITION_VERSION = '1.0.0';
export const OPS_PERIODS = ['7d', '30d', 'all'];
export const OPS_ROLES = ['system', 'business', 'space_admin'];
export const OPS_MIN_COHORT_DEFAULT = 5;

export const OPS_METRIC_KEYS = [
  'human_active_rate',
  'agent_active_rate',
  'candidate_adoption_rate',
  'decision_adoption_rate',
  'deliverable_adoption_rate',
  'material_completion_rate',
  'ungrounded_citation_rate',
  'task_success_rate',
];

/** 采纳与使用层（adoption.json）。 */
export const OPS_ADOPTION_METRIC_KEYS = OPS_METRIC_KEYS.slice(0, 6);
/** 质量与缺口准确率层（quality.json），与采纳率并排解读，不合成总分。 */
export const OPS_QUALITY_METRIC_KEYS = OPS_METRIC_KEYS.slice(6);

export const DELIVERABLE_DECISIONS = ['adopted', 'partially_adopted', 'rejected'];
const DELIVERABLE_DECISION_ALIASES = {
  adopted: 'adopted',
  adopt: 'adopted',
  partially_adopted: 'partially_adopted',
  partiallyadopted: 'partially_adopted',
  partial: 'partially_adopted',
  partially: 'partially_adopted',
  rejected: 'rejected',
  reject: 'rejected',
};
const DECISION_STATUSES = ['approve', 'modify', 'reject', 'ignore'];
const DECISION_RATE_STATUSES = ['approve', 'modify', 'reject'];

const AGENT_REGISTRY_FILES = ['state/agent-registry.json', 'state/agents.json'];
const DAY_MS = 86_400_000;

/**
 * 每个指标的唯一口径说明。`definition_version` 与 `window` 在输出时补全。
 * 说明文案同时用于 summary.md 与 manifest.definitions，保证“视图引用定义版本”。
 */
export const OPS_METRIC_DEFINITIONS = {
  human_active_rate: {
    label: '人类活跃使用率',
    layer: 'adoption',
    numerator: '本期至少完成 1 次成功查询/补料/决策的已授权业务用户数',
    denominator: '已授权业务用户数（已授权空间内的 business 角色账号）',
    source: 'state/usage-events.jsonl + state/users.json + state/decision-window.json + state/material-requests.json',
    missing_data_rule: 'users.json 缺失/非法、无授权业务用户或 actor_key 无法归因时 → value=null、insufficient_data=true 并注明原因，不猜 0',
  },
  agent_active_rate: {
    label: 'Agent 活跃使用率',
    layer: 'adoption',
    numerator: '本期至少完成 1 次成功任务的已登记且启用的 agent_id 数',
    denominator: '已启用的已登记 Agent 数（Agent 注册表）',
    source: 'state/usage-events.jsonl + state/agent-registry.json（兼容 state/agents.json）',
    missing_data_rule: 'Agent 注册表缺失/非法 → value=null、insufficient_data=true（source_missing:agent-registry）',
  },
  candidate_adoption_rate: {
    label: '知识候选人工采纳率',
    layer: 'adoption',
    numerator: '本期创建的候选中被采纳（approved/applied 或审核 approve/modify）的数量',
    denominator: '本期创建的全部候选数',
    source: 'staging/*.json（候选）+ reviews/*.json（审核结论），G9 同口径',
    missing_data_rule: '本期没有候选 → value=null、insufficient_data=true；不把历史候选算进本期',
  },
  decision_adoption_rate: {
    label: '决策窗口采纳率',
    layer: 'adoption',
    numerator: 'approve 数量',
    denominator: 'approve + modify + reject 数量（ignore 单列、不进分母）',
    source: 'state/decision-window.json（复用 G9 computeDecisionAdoption）',
    missing_data_rule: '分母为 0（无实质决策）→ value=null、insufficient_data=true；不为 ignore 伪造 0',
  },
  deliverable_adoption_rate: {
    label: '业务成品采纳率',
    layer: 'adoption',
    numerator: 'adopted 数量（同一成品按 deliverable_id+version 取最新一次显式反馈）',
    denominator: 'adopted + partially_adopted + rejected 数量',
    source: 'state/usage-events.jsonl 的 deliverable_feedback',
    missing_data_rule: '没有显式 deliverable_feedback → value=null、insufficient_data=true；不靠点击推断',
  },
  material_completion_rate: {
    label: '资料回传完成率',
    layer: 'adoption',
    numerator: '本期发起且已接入知识库（linked/closed）的资料请求数',
    denominator: '本期发起的资料请求数',
    source: 'state/material-requests.json',
    missing_data_rule: '本期没有资料请求 → value=null、insufficient_data=true',
  },
  ungrounded_citation_rate: {
    label: '无依据引用率',
    layer: 'quality',
    numerator: "agent_step 中 llm_ungrounded_citation=true 的条数",
    denominator: 'citation_event 总数',
    source: 'state/usage-events.jsonl 的 agent_step / citation_event',
    missing_data_rule: '没有 citation_event → value=null、insufficient_data=true（分母为 0，不显示 0）',
  },
  task_success_rate: {
    label: '任务成功率',
    layer: 'quality',
    numerator: 'task_outcome.success=true 的条数',
    denominator: '全部 task_outcome 条数（含成功/放弃/转人工/重复追问）',
    source: 'state/usage-events.jsonl 的 task_outcome',
    missing_data_rule: '没有 task_outcome → value=null、insufficient_data=true',
  },
};

/** 指标 → 源文件摘要键；用于幂等构建后标记 stale。 */
export const OPS_METRIC_SOURCES = {
  human_active_rate: ['usage-events', 'users', 'decision-window', 'material-requests'],
  agent_active_rate: ['usage-events', 'agent-registry'],
  candidate_adoption_rate: ['candidates-staging', 'reviews'],
  decision_adoption_rate: ['decision-window'],
  deliverable_adoption_rate: ['usage-events'],
  material_completion_rate: ['material-requests'],
  ungrounded_citation_rate: ['usage-events'],
  task_success_rate: ['usage-events'],
};

function opsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function nonEmptyList(values) {
  return values.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim());
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizePeriod(period) {
  const value = typeof period === 'string' ? period.trim().toLowerCase() : '7d';
  if (!OPS_PERIODS.includes(value)) {
    throw opsError('OPS_PERIOD_INVALID', `窗口 period 非法：${period ?? '空'}，仅支持 ${OPS_PERIODS.join('|')}`);
  }
  return value;
}

function normalizeRole(role) {
  const value = typeof role === 'string' ? role.trim().toLowerCase() : 'system';
  if (!OPS_ROLES.includes(value)) {
    throw opsError('OPS_ROLE_INVALID', `角色非法：${role ?? '空'}，仅支持 ${OPS_ROLES.join('|')}`);
  }
  return value;
}

/** 读取 JSON 文件并保留“存在/非法”信息（与 state.readJson 的静默回退区分开）。 */
function readJsonSource(file) {
  if (!fs.existsSync(file)) return { exists: false, invalid: false, value: null };
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return { exists: true, invalid: false, value: JSON.parse(text) };
  } catch {
    return { exists: true, invalid: true, value: null };
  }
}

function digestFile(file) {
  if (!fs.existsSync(file)) return 'absent';
  try {
    return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
  } catch {
    return 'unreadable';
  }
}

function digestDir(dir) {
  if (!fs.existsSync(dir)) return 'absent';
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch {
    return 'unreadable';
  }
  const lines = entries.map((name) => `${name}:${digestFile(path.join(dir, name))}`);
  return `sha256:${sha256Hex(lines.join('\n'))}`;
}

/** 扫描目录下 JSON 文件，返回有效条目与非法文件数（只读，不写）。 */
function readJsonDirEntries(dir) {
  if (!fs.existsSync(dir)) return { exists: false, invalid: 0, entries: [] };
  let files;
  try {
    files = fs.readdirSync(dir).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return { exists: true, invalid: 0, entries: [], unreadable: true };
  }
  const entries = [];
  let invalid = 0;
  for (const file of files) {
    const source = readJsonSource(path.join(dir, file));
    if (source.invalid || !source.value || typeof source.value !== 'object') {
      invalid += 1;
      continue;
    }
    entries.push(source.value);
  }
  return { exists: true, invalid, entries };
}

function booleanValue(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', 'yes', '1', 'success', 'succeeded', 'ok'].includes(normalized)) return true;
    if (['false', 'no', '0', 'failed', 'failure', 'abandoned', 'escalated', 'repeat'].includes(normalized)) return false;
  }
  return null;
}

function normalizeDeliverableDecision(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const alias = DELIVERABLE_DECISION_ALIASES[key];
  return DELIVERABLE_DECISIONS.includes(alias) ? alias : null;
}

function percentText(value) {
  return `${(value * 100).toFixed(1)}%`;
}

/* ------------------------------------------------------------------ *
 * 路径
 * ------------------------------------------------------------------ */

export function opsViewDir(workDir) {
  return path.join(workDir, 'views', 'ops');
}

export function opsViewPaths(workDir) {
  const dir = opsViewDir(workDir);
  return {
    dir,
    manifest: path.join(dir, 'manifest.json'),
    adoption: path.join(dir, 'adoption.json'),
    quality: path.join(dir, 'quality.json'),
    summary: path.join(dir, 'summary.md'),
  };
}

export function usageEventsPath(workDir) {
  return path.join(workPaths(workDir).state, 'usage-events.jsonl');
}

export function opsConfigPath(workDir) {
  return path.join(workPaths(workDir).state, 'ops-config.json');
}

function agentRegistryFile(workDir) {
  for (const relative of AGENT_REGISTRY_FILES) {
    const file = path.join(workDir, ...relative.split('/'));
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 使用事件读取（D6 schema v1 只读消费；不创建、不修改事件文件）
 * ------------------------------------------------------------------ */

function normalizeUsageEvent(raw, line) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const eventType = textOr(raw.event_type, null);
  if (!eventType) return null;
  const occurredAt = textOr(raw.occurred_at, textOr(raw.at, null));
  // D6 task_outcome 用 status（success/abandoned/handoff/repeated_query），
  // 兼容手写夹具里的 outcome 字段。
  const outcome = textOr(raw.outcome, textOr(raw.status, null));
  const deliverableDecision = normalizeDeliverableDecision(
    raw.decision ?? raw.deliverable_decision ?? raw.verdict ?? raw.feedback ?? raw.outcome ?? raw.status,
  );
  const event = {
    event_type: eventType,
    occurred_at: occurredAt,
    event_id: textOr(raw.event_id, null),
    space_id: textOr(raw.space_id, 'root'),
    actor_key: textOr(raw.actor_key, textOr(raw.actor_id, textOr(raw.actor, null))),
    role: typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim().toLowerCase() : null,
    channel: typeof raw.channel === 'string' && raw.channel.trim() ? raw.channel.trim().toLowerCase() : null,
    agent_id: textOr(raw.agent_id, null),
    agent_version: textOr(raw.agent_version, null),
    skill_pack_id: textOr(raw.skill_pack_id, null),
    success: booleanValue(raw.success),
    outcome,
    coverage_gap: raw.coverage_gap === true || raw.coverage_gap === 'true',
    fallback_reason: textOr(raw.fallback_reason, null),
    ungrounded_citation: raw.llm_ungrounded_citation === true || raw.llm_ungrounded_citation === 'true',
    deliverable_id: textOr(raw.deliverable_id, null),
    deliverable_version: textOr(raw.version, textOr(raw.deliverable_version, null)),
    deliverable_decision: deliverableDecision,
    _line: line,
  };
  event._at = Number.isNaN(Date.parse(event.occurred_at ?? '')) ? null : Date.parse(event.occurred_at);
  return event;
}

export function readUsageEvents(workDir) {
  const file = usageEventsPath(workDir);
  const result = {
    path: file,
    exists: false,
    events: [],
    lines: 0,
    invalid_lines: 0,
    invalid_timestamp: 0,
    deduplicated: 0,
  };
  if (!fs.existsSync(file)) return result;
  result.exists = true;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    result.unreadable = true;
    return result;
  }
  const seen = new Set();
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    result.lines += 1;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      result.invalid_lines += 1;
      continue;
    }
    const event = normalizeUsageEvent(raw, index);
    if (!event) {
      result.invalid_lines += 1;
      continue;
    }
    if (!event.occurred_at || event._at === null) {
      result.invalid_timestamp += 1;
      continue;
    }
    if (event.event_id) {
      if (seen.has(event.event_id)) {
        result.deduplicated += 1;
        continue;
      }
      seen.add(event.event_id);
    }
    result.events.push(event);
  }
  // 排序保证同一输入下的聚合与输出字节稳定（重复 event_id 已在上面按“先出现者保留”去重）。
  result.events.sort((left, right) => {
    if (left._at !== right._at) return left._at - right._at;
    const leftId = left.event_id ?? '';
    const rightId = right.event_id ?? '';
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    return left._line - right._line;
  });
  return result;
}

/* ------------------------------------------------------------------ *
 * 数据源装载
 * ------------------------------------------------------------------ */

function loadAgentRegistry(workDir) {
  const file = agentRegistryFile(workDir);
  const summary = { exists: Boolean(file), invalid: false, file, agents: [] };
  if (!file) return summary;
  const source = readJsonSource(file);
  if (source.invalid) {
    summary.invalid = true;
    return summary;
  }
  const raw = source.value;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.agents)
      ? raw.agents
      : Array.isArray(raw?.registered_agents)
        ? raw.registered_agents
        : Array.isArray(raw?.items)
          ? raw.items
          : [];
  summary.agents = list
    .map((item) => {
      if (typeof item === 'string') return { id: item.trim(), enabled: true };
      if (!item || typeof item !== 'object') return null;
      const id = textOr(item.agent_id, textOr(item.id, null));
      if (!id) return null;
      const enabled = item.enabled !== false && item.status !== 'disabled' && item.state !== 'disabled';
      return { id, enabled };
    })
    .filter(Boolean)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return summary;
}

export function collectSourceDigests(workDir) {
  const p = workPaths(workDir);
  const registryFile = agentRegistryFile(workDir);
  return {
    'usage-events': digestFile(usageEventsPath(workDir)),
    users: digestFile(p.usersFile),
    'agent-registry': registryFile ? digestFile(registryFile) : 'absent',
    'decision-window': digestFile(p.decisionWindow),
    'material-requests': digestFile(p.materialRequests),
    'candidates-staging': digestDir(p.staging),
    reviews: digestDir(p.reviews),
    'ops-config': digestFile(opsConfigPath(workDir)),
  };
}

function loadOpsSources(workDir) {
  const p = workPaths(workDir);
  const usersSource = readJsonSource(p.usersFile);
  const users = { exists: usersSource.exists, invalid: usersSource.invalid, config: null };
  if (users.exists && !users.invalid) {
    try {
      users.config = readUsers(workDir);
    } catch {
      users.invalid = true;
    }
  }

  const events = readUsageEvents(workDir);

  const decisionSource = readJsonSource(p.decisionWindow);
  const decisionState = decisionSource.exists && !decisionSource.invalid
    ? readDecisionWindowState(workDir)
    : { version: 1, items: {} };

  const materialSource = readJsonSource(p.materialRequests);
  let materials = [];
  if (materialSource.exists && !materialSource.invalid) {
    try {
      materials = readMaterialRequests(workDir).requests ?? [];
    } catch {
      materialSource.invalid = true;
    }
  }

  const candidateDir = readJsonDirEntries(p.staging);
  let candidates = [];
  if (candidateDir.exists && !candidateDir.unreadable) {
    try {
      candidates = readCandidates(workDir);
    } catch {
      candidates = candidateDir.entries;
    }
  }

  const reviewDir = readJsonDirEntries(p.reviews);
  let reviews = [];
  if (reviewDir.exists && !reviewDir.unreadable) {
    try {
      reviews = readReviews(workDir);
    } catch {
      reviews = reviewDir.entries;
    }
  }

  return {
    users,
    events,
    decision: { source: decisionSource, state: decisionState },
    materials: { source: materialSource, requests: materials },
    candidates: { source: candidateDir, entries: candidates },
    reviews: { source: reviewDir, entries: reviews },
    agentRegistry: loadAgentRegistry(workDir),
  };
}

/* ------------------------------------------------------------------ *
 * 窗口与 ACL
 * ------------------------------------------------------------------ */

export function resolveWindow(period, dataCutoff, nowFallback = null) {
  const anchor = toIso(dataCutoff) ?? toIso(nowFallback);
  if (period === 'all' || !anchor) {
    return { period, start: null, end: period === 'all' ? anchor : null };
  }
  const days = period === '7d' ? 7 : 30;
  const endMs = Date.parse(anchor);
  return { period, start: new Date(endMs - days * DAY_MS).toISOString(), end: anchor };
}

/** 时间是否落在窗口内；`all`（start=null）或“无窗口边界”时按快照处理。 */
function inWindow(at, window) {
  if (!window || window.start === null) return true;
  if (!at) return false;
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return false;
  return ms >= Date.parse(window.start) && ms <= Date.parse(window.end);
}

function spaceOf(record, fallback = 'root') {
  return textOr(record?.space_id, fallback);
}

/**
 * 解析访问范围：
 * - system：allowed_spaces=null（或请求 space 时只含该空间）；
 * - business：仅 users.json 中本人被 business_grant/member 的空间；users 缺失或未给 actor → 无授权（空）；
 * - space_admin：本人是 admin 的空间；请求 space 时取交集。
 * 未知 actor / 无授权空间一律默认拒绝，绝不回落到全量。
 */
export function resolveAclScope({ actor = null, role = 'system', space = null }, users) {
  const normalizedRole = normalizeRole(role);
  const spaceFilter = textOr(space, null);
  const actorId = textOr(actor, null);
  const base = {
    role: normalizedRole,
    actor: actorId,
    space: spaceFilter,
    allowed_spaces: null,
    source: normalizedRole === 'system' ? 'system' : 'state/users.json',
    source_missing: false,
    default_deny_reason: null,
  };
  if (normalizedRole === 'system') {
    base.allowed_spaces = spaceFilter ? [spaceFilter] : null;
    return base;
  }
  base.allowed_spaces = [];
  if (!users || !users.exists) {
    base.source_missing = true;
    base.default_deny_reason = 'users.json 缺失，按无授权处理';
    return base;
  }
  if (users.invalid || !users.config) {
    base.source_missing = true;
    base.default_deny_reason = 'users.json 非法，按无授权处理';
    return base;
  }
  if (!actorId) {
    base.default_deny_reason = '未提供 actor，按无授权处理';
    return base;
  }
  const config = users.config;
  const actorRecord = config.actors.find((item) => item.id === actorId);
  if (!actorRecord) {
    base.default_deny_reason = `未知 actor：${actorId}`;
    return base;
  }
  const granted = [];
  for (const [spaceId, acl] of Object.entries(config.spaces ?? {})) {
    const allowed = normalizedRole === 'business'
      ? Boolean(acl?.business_grants?.includes(actorId) || acl?.members?.includes(actorId))
      : Boolean(acl?.admins?.includes(actorId));
    if (allowed) granted.push(spaceId);
  }
  let allowed = granted.sort();
  if (spaceFilter) {
    allowed = allowed.filter((spaceId) => spaceId === spaceFilter);
    if (!allowed.length) base.default_deny_reason = `空间 ${spaceFilter} 未授权或不存在`;
  }
  if (!allowed.length && !base.default_deny_reason) {
    base.default_deny_reason = `actor ${actorId} 在 ${normalizedRole} 角色下没有任何授权空间`;
  }
  base.allowed_spaces = allowed;
  return base;
}

function spaceAllowed(spaceId, acl) {
  if (!acl || acl.allowed_spaces === null) return true;
  return acl.allowed_spaces.includes(spaceId);
}

/** 已授权业务用户：business 角色且被授予任一可见空间。 */
function authorizedBusinessUsers(users, acl) {
  const result = { exists: false, ids: [], source_missing: false };
  if (!users || !users.exists || users.invalid || !users.config) {
    result.source_missing = true;
    return result;
  }
  result.exists = true;
  const actors = users.config.actors.filter((item) => item.role === ROLE_BUSINESS);
  if (acl.allowed_spaces === null) {
    result.ids = actors.map((item) => item.id).sort();
    return result;
  }
  const allowed = new Set(acl.allowed_spaces);
  result.ids = actors
    .filter((item) => Object.entries(users.config.spaces ?? {}).some(([spaceId, entry]) => (
      allowed.has(spaceId) && (entry?.business_grants?.includes(item.id) || entry?.members?.includes(item.id))
    )))
    .map((item) => item.id)
    .sort();
  return result;
}

/* ------------------------------------------------------------------ *
 * 指标计算
 * ------------------------------------------------------------------ */

function metricSourceDigests(digests, { period, minCohort }) {
  const out = {};
  for (const key of OPS_METRIC_KEYS) {
    const payload = { period, min_cohort: minCohort, sources: {} };
    for (const sourceId of [...OPS_METRIC_SOURCES[key], 'ops-config']) {
      payload.sources[sourceId] = digests[sourceId] ?? 'absent';
    }
    out[key] = `sha256:${sha256Hex(stableStringify(payload))}`;
  }
  return out;
}

function makeRateMetric({ key, numerator, denominator, window, minCohort, sampleSize = null, forceInsufficient = false, reason = null, source = null, extra = null }) {
  const num = typeof numerator === 'number' && Number.isFinite(numerator) ? numerator : null;
  const den = typeof denominator === 'number' && Number.isFinite(denominator) ? denominator : null;
  let rawValue = null;
  if (num !== null && den !== null && den > 0) rawValue = Number((num / den).toFixed(3));
  let insufficient = Boolean(forceInsufficient) || num === null || den === null || den === 0 || rawValue === null;
  let reasonText = reason;
  if (insufficient && !reasonText) reasonText = den === null ? 'source_missing' : den === 0 ? 'no_samples' : 'no_value';
  const sample = sampleSize === null ? den : sampleSize;
  const suppressed = !insufficient && sample !== null && sample < minCohort;
  const value = insufficient || suppressed ? null : rawValue;
  const display = insufficient ? '样本不足' : suppressed ? '<5' : percentText(rawValue ?? 0);
  const metric = {
    value,
    numerator: num,
    denominator: den,
    definition_version: OPS_DEFINITION_VERSION,
    window,
    insufficient_data: insufficient,
    suppressed,
    cohort_size: sample,
    raw_value: insufficient ? null : rawValue,
    display,
    reason: insufficient ? reasonText : null,
    source: source ?? OPS_METRIC_DEFINITIONS[key]?.source ?? null,
    layer: OPS_METRIC_DEFINITIONS[key]?.layer ?? null,
    label: OPS_METRIC_DEFINITIONS[key]?.label ?? key,
  };
  if (extra) Object.assign(metric, extra);
  return metric;
}

function isTaskSuccess(event) {
  if (event.success === true) return true;
  if (event.success === false) return false;
  const outcome = String(event.outcome ?? '').trim().toLowerCase();
  return ['success', 'succeeded', 'ok', 'done'].includes(outcome);
}

function isSuccessfulQuery(event) {
  // D6 的 query_result 没有 success 字段；成功 = 未显式失败、未触发覆盖缺口、
  // 也未走降级 fallback。手写夹具里的 success=true 同时被接受。
  return event.success !== false && event.coverage_gap !== true && !event.fallback_reason;
}

/** 人类活跃口径：成功查询 / 成功任务 / 采纳或部分采纳的成品反馈（补料与决策由状态源补足）。 */
function isHumanActivity(event) {
  if (event.event_type === 'query_result') return isSuccessfulQuery(event);
  if (event.event_type === 'task_outcome') return isTaskSuccess(event);
  if (event.event_type === 'deliverable_feedback') {
    return event.deliverable_decision === 'adopted' || event.deliverable_decision === 'partially_adopted';
  }
  return false;
}

function latestDeliverableDecisions(events) {
  const latest = new Map();
  for (const event of events) {
    if (event.event_type !== 'deliverable_feedback' || !event.deliverable_decision) continue;
    const key = event.deliverable_id
      ? `${event.deliverable_id}@${event.deliverable_version ?? '1'}`
      : `event:${event.event_id ?? event._line}`;
    const previous = latest.get(key);
    const isLater = !previous || event._at > previous._at || (event._at === previous._at && String(event.event_id ?? '') > String(previous.event_id ?? ''));
    if (isLater) latest.set(key, { decision: event.deliverable_decision, _at: event._at, event_id: event.event_id ?? null });
  }
  return [...latest.values()];
}

function deliverableStats(events) {
  const decisions = latestDeliverableDecisions(events);
  const counts = { adopted: 0, partially_adopted: 0, rejected: 0 };
  for (const item of decisions) counts[item.decision] += 1;
  return {
    numerator: counts.adopted,
    denominator: counts.adopted + counts.partially_adopted + counts.rejected,
    counts,
    decisions: decisions.length,
  };
}

function citationStats(events) {
  const agentSteps = events.filter((event) => event.event_type === 'agent_step');
  const numerator = agentSteps.filter((event) => event.ungrounded_citation).length;
  const denominator = events.filter((event) => event.event_type === 'citation_event').length;
  return { numerator, denominator, agent_steps: agentSteps.length };
}

function taskStats(events) {
  const outcomes = events.filter((event) => event.event_type === 'task_outcome');
  const numerator = outcomes.filter((event) => isTaskSuccess(event)).length;
  return { numerator, denominator: outcomes.length, outcomes: outcomes.length };
}

function candidateStats(candidates, reviews, window, acl) {
  const reviewByCandidate = new Map(reviews.map((review) => [review?.candidate_id, review]));
  const inScope = candidates.filter((candidate) => (
    inWindow(candidate?.created_at, window) && spaceAllowed(spaceOf(candidate, 'root'), acl)
  ));
  const approved = inScope.filter((candidate) => (
    candidate.status === 'approved'
    || candidate.status === 'applied'
    || ['approve', 'modify'].includes(reviewByCandidate.get(candidate.candidate_id)?.verdict)
  ));
  return {
    numerator: approved.length,
    denominator: inScope.length,
    breakdown: { approved: approved.length, total: inScope.length },
  };
}

function decisionStats(workDir, sources, period, window, acl) {
  const rootVisible = spaceAllowed('root', acl);
  if (period === 'all' && rootVisible) {
    // 复用 G9 的决策采纳率口径（approve ÷ approve+modify+reject，ignore 单列）。
    const base = computeDecisionAdoption(workDir);
    return {
      numerator: base.decision_approved_count,
      denominator: base.decision_denominator,
      breakdown: {
        approve: base.decision_approved_count,
        modify: base.decision_modify_count,
        reject: base.decision_rejected_count,
        ignore: base.decision_ignored_count,
      },
      source: 'computeDecisionAdoption',
    };
  }
  const counts = { approve: 0, modify: 0, reject: 0, ignore: 0 };
  for (const item of Object.values(sources.decision.state.items ?? {})) {
    const status = item?.decision?.status;
    if (!DECISION_STATUSES.includes(status)) continue;
    if (!rootVisible) continue;
    const at = item?.decision?.at ?? null;
    if (!inWindow(at, window)) continue;
    counts[status] += 1;
  }
  const denominator = counts.approve + counts.modify + counts.reject;
  return {
    numerator: counts.approve,
    denominator,
    breakdown: { approve: counts.approve, modify: counts.modify, reject: counts.reject, ignore: counts.ignore },
    source: 'state/decision-window.json',
  };
}

function materialStats(sources, window, acl) {
  const requested = [];
  for (const request of sources.materials.requests) {
    if (!spaceAllowed(spaceOf(request, 'root'), acl)) continue;
    if (!inWindow(request?.created_at, window)) continue;
    requested.push(request);
  }
  const linkedRequests = requested.filter((request) => {
    const history = Array.isArray(request.history) ? request.history : [];
    return request.status === 'linked'
      || request.status === 'closed'
      || history.some((entry) => entry?.status === 'linked');
  });
  return {
    numerator: linkedRequests.length,
    denominator: requested.length,
    linkedRequests,
    linked_request_ids: linkedRequests.map((request) => request.request_id).sort(),
  };
}

function humanActiveStats({ sources, events, window, acl, businessUsers, decisionFacts, materialFacts }) {
  const stats = {
    numerator: null,
    denominator: businessUsers.exists ? businessUsers.ids.length : null,
    matched: [],
    unmatched_actor_keys: 0,
    source_missing: businessUsers.source_missing,
    forceInsufficient: false,
    reason: null,
  };
  if (!businessUsers.exists) {
    stats.forceInsufficient = true;
    stats.reason = 'source_missing:users.json';
    return stats;
  }
  // 真实事件里的 actor_key 是 D6 的短哈希（usage-events.actorKeyHash）；同时兼容
  // 手写/迁移夹具中的原始用户 id，两种形态都参与归因，不改变分母口径。
  const authorized = new Set();
  for (const id of businessUsers.ids) {
    authorized.add(id);
    authorized.add(actorKeyHash(id));
  }
  const known = new Set();
  for (const actor of sources.users.config.actors) {
    known.add(actor.id);
    known.add(actorKeyHash(actor.id));
  }
  const matched = new Set();
  const unmatched = new Set();
  let attributable = 0;
  for (const event of events) {
    if (!isHumanActivity(event)) continue;
    if (event.role && event.role !== 'business') continue;
    if (event.channel === 'agent') continue;
    if (!event.actor_key) continue;
    if (authorized.has(event.actor_key)) matched.add(event.actor_key);
    else if (known.has(event.actor_key)) attributable += 1;
    else unmatched.add(event.actor_key);
  }
  if (spaceAllowed('root', acl)) {
    for (const fact of decisionFacts) {
      if (fact.actor && authorized.has(fact.actor)) matched.add(fact.actor);
    }
  }
  for (const request of materialFacts.linkedRequests) {
    if (request.created_by && authorized.has(request.created_by)) matched.add(request.created_by);
  }
  stats.numerator = matched.size;
  stats.matched = [...matched].sort();
  stats.unmatched_actor_keys = unmatched.size;
  stats.attributable_actor_keys = attributable;
  if (stats.numerator === 0 && unmatched.size > 0 && attributable === 0) {
    stats.forceInsufficient = true;
    stats.reason = 'actor_key_unmapped';
  } else if (stats.denominator === 0) {
    stats.reason = 'no_authorized_business_users';
  }
  return stats;
}

function agentActiveStats({ sources, events, window, acl }) {
  const enabledAgents = sources.agentRegistry.exists && !sources.agentRegistry.invalid
    ? sources.agentRegistry.agents.filter((agent) => agent.enabled).map((agent) => agent.id).sort()
    : null;
  const activeIds = new Set();
  for (const event of events) {
    if (event.event_type !== 'task_outcome' || !event.agent_id || !isTaskSuccess(event)) continue;
    activeIds.add(event.agent_id);
  }
  const stats = {
    numerator: null,
    denominator: enabledAgents === null ? null : enabledAgents.length,
    active_agents: [...activeIds].sort(),
    registry_missing: enabledAgents === null,
    registry_invalid: Boolean(sources.agentRegistry.invalid),
    forceInsufficient: enabledAgents === null,
    reason: enabledAgents === null ? 'source_missing:agent-registry' : null,
  };
  if (enabledAgents !== null) {
    const enabledSet = new Set(enabledAgents);
    stats.numerator = [...activeIds].filter((id) => enabledSet.has(id)).length;
    if (stats.denominator === 0) stats.reason = 'no_enabled_agents';
  }
  void window;
  void acl;
  return stats;
}

function buildCohorts(events, window, minCohort) {
  const groups = new Map();
  for (const event of events) {
    const key = `${event.space_id}\u0000${event.role ?? 'unknown'}\u0000${event.channel ?? 'unknown'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  const cohorts = [];
  for (const [key, groupEvents] of groups) {
    const [space, role, channel] = key.split('\u0000');
    const cohortSize = groupEvents.length;
    const suppressed = cohortSize < minCohort;
    const task = taskStats(groupEvents);
    const citation = citationStats(groupEvents);
    const deliverable = deliverableStats(groupEvents);
    const eventTypes = {};
    for (const event of groupEvents) eventTypes[event.event_type] = (eventTypes[event.event_type] ?? 0) + 1;
    cohorts.push({
      space,
      role,
      channel,
      cohort_size: cohortSize,
      suppressed,
      display: suppressed ? '<5' : String(cohortSize),
      event_types: Object.fromEntries(Object.entries(eventTypes).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))),
      metrics: {
        task_success_rate: makeRateMetric({
          key: 'task_success_rate',
          numerator: task.numerator,
          denominator: task.denominator,
          window,
          minCohort,
          sampleSize: cohortSize,
          extra: { cohort_space: space, cohort_role: role, cohort_channel: channel },
        }),
        ungrounded_citation_rate: makeRateMetric({
          key: 'ungrounded_citation_rate',
          numerator: citation.numerator,
          denominator: citation.denominator,
          window,
          minCohort,
          sampleSize: cohortSize,
          extra: { cohort_space: space, cohort_role: role, cohort_channel: channel },
        }),
        deliverable_adoption_rate: makeRateMetric({
          key: 'deliverable_adoption_rate',
          numerator: deliverable.numerator,
          denominator: deliverable.denominator,
          window,
          minCohort,
          sampleSize: cohortSize,
          extra: { cohort_space: space, cohort_role: role, cohort_channel: channel, breakdown: deliverable.counts },
        }),
      },
    });
  }
  cohorts.sort((left, right) => {
    if (left.space !== right.space) return left.space < right.space ? -1 : 1;
    if (left.role !== right.role) return left.role < right.role ? -1 : 1;
    return left.channel < right.channel ? -1 : left.channel > right.channel ? 1 : 0;
  });
  return cohorts;
}

export function resolveMinCohort(workDir, opts = {}) {
  if (opts.min_cohort !== undefined && opts.min_cohort !== null) {
    const value = Number(opts.min_cohort);
    if (!Number.isInteger(value) || value < 1) {
      throw opsError('OPS_MIN_COHORT_INVALID', `最小聚合组必须是 >=1 的整数，收到：${opts.min_cohort}`);
    }
    return value;
  }
  const config = readJson(opsConfigPath(workDir), null);
  const configured = Number(config?.ops?.min_cohort);
  if (Number.isInteger(configured) && configured >= 1) return configured;
  return OPS_MIN_COHORT_DEFAULT;
}

function collectDataCutoff(sources, nowFallback) {
  let maxMs = null;
  const push = (value) => {
    if (!value) return;
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) return;
    if (maxMs === null || ms > maxMs) maxMs = ms;
  };
  for (const event of sources.events.events) push(event.occurred_at);
  for (const candidate of sources.candidates.entries) {
    push(candidate?.created_at);
    push(candidate?.updated_at);
    push(candidate?.approved_at);
  }
  for (const review of sources.reviews.entries) push(review?.decided_at);
  const decisionRaw = sources.decision.source.value;
  if (decisionRaw && typeof decisionRaw === 'object') {
    push(decisionRaw.updated_at);
    for (const item of Object.values(decisionRaw.items ?? {})) push(item?.decision?.at);
  }
  for (const request of sources.materials.requests) {
    push(request?.created_at);
    push(request?.updated_at);
    for (const entry of request?.history ?? []) push(entry?.at);
  }
  if (maxMs !== null) return new Date(maxMs).toISOString();
  return toIso(nowFallback);
}

/**
 * 纯计算：只读状态与事件，返回指标/聚合组/源摘要，不写任何文件。
 * `readOpsDashboard` 在 ACL/窗口与已构建视图不一致时也调用它（内存重算，不写盘）。
 */
export function computeOpsMetrics(workDir, opts = {}) {
  const period = normalizePeriod(opts.period ?? '7d');
  const role = normalizeRole(opts.role ?? 'system');
  const requestedSpace = textOr(opts.space, null);
  const actor = textOr(opts.actor, null);
  const minCohort = resolveMinCohort(workDir, opts);
  const sources = loadOpsSources(workDir);
  const digests = collectSourceDigests(workDir);
  const dataCutoff = collectDataCutoff(sources, opts.now ?? null);
  const window = resolveWindow(period, dataCutoff, opts.now ?? null);
  const acl = resolveAclScope({ actor, role, space: requestedSpace }, sources.users);
  const businessUsers = authorizedBusinessUsers(sources.users, acl);

  const partialReasons = [];
  if (sources.events.invalid_lines > 0) partialReasons.push(`usage-events-invalid-lines:${sources.events.invalid_lines}`);
  if (sources.events.invalid_timestamp > 0) partialReasons.push(`usage-events-invalid-timestamp:${sources.events.invalid_timestamp}`);
  if (sources.events.unreadable) partialReasons.push('usage-events-unreadable');
  if (sources.users.invalid) partialReasons.push('users-invalid');
  if (sources.decision.source.invalid) partialReasons.push('decision-window-invalid');
  if (sources.materials.source.invalid) partialReasons.push('material-requests-invalid');
  if (sources.candidates.source.invalid > 0) partialReasons.push(`candidates-invalid-files:${sources.candidates.source.invalid}`);
  if (sources.reviews.source.invalid > 0) partialReasons.push(`reviews-invalid-files:${sources.reviews.source.invalid}`);
  if (sources.agentRegistry.invalid) partialReasons.push('agent-registry-invalid');

  const missingSources = [];
  if (!sources.users.exists) missingSources.push('state/users.json');
  if (!sources.events.exists) missingSources.push('state/usage-events.jsonl');
  if (!sources.agentRegistry.exists) missingSources.push('state/agent-registry.json');

  const allEvents = sources.events.events;
  const inWindowEvents = allEvents.filter((event) => inWindow(event.occurred_at, window));
  const allowedEvents = inWindowEvents.filter((event) => spaceAllowed(event.space_id, acl));
  const aclDenied = inWindowEvents.length - allowedEvents.length;

  const decisionFacts = [];
  if (spaceAllowed('root', acl)) {
    for (const item of Object.values(sources.decision.state.items ?? {})) {
      const status = item?.decision?.status;
      if (!DECISION_STATUSES.includes(status)) continue;
      if (!inWindow(item?.decision?.at ?? null, window)) continue;
      decisionFacts.push({ status, at: item.decision.at ?? null, actor: item.decision.actor ?? null });
    }
  }
  const materialFacts = materialStats(sources, window, acl);

  const human = humanActiveStats({ sources, events: allowedEvents, window, acl, businessUsers, decisionFacts, materialFacts });
  const agent = agentActiveStats({ sources, events: allowedEvents, window, acl });
  const candidate = candidateStats(sources.candidates.entries, sources.reviews.entries, window, acl);
  const decision = decisionStats(workDir, sources, period, window, acl);
  const deliverable = deliverableStats(allowedEvents);
  const citation = citationStats(allowedEvents);
  const task = taskStats(allowedEvents);

  const metrics = {
    human_active_rate: makeRateMetric({
      key: 'human_active_rate',
      numerator: human.numerator,
      denominator: human.denominator,
      window,
      minCohort,
      forceInsufficient: human.forceInsufficient,
      reason: human.reason,
      extra: {
        matched_actor_keys: human.matched,
        unmatched_actor_keys: human.unmatched_actor_keys,
        acl_default_deny: acl.default_deny_reason,
      },
    }),
    agent_active_rate: makeRateMetric({
      key: 'agent_active_rate',
      numerator: agent.numerator,
      denominator: agent.denominator,
      window,
      minCohort,
      forceInsufficient: agent.forceInsufficient,
      reason: agent.reason,
      extra: { active_agents: agent.active_agents },
    }),
    candidate_adoption_rate: makeRateMetric({
      key: 'candidate_adoption_rate',
      numerator: candidate.numerator,
      denominator: candidate.denominator,
      window,
      minCohort,
      extra: { breakdown: candidate.breakdown },
    }),
    decision_adoption_rate: makeRateMetric({
      key: 'decision_adoption_rate',
      numerator: decision.numerator,
      denominator: decision.denominator,
      window,
      minCohort,
      extra: { breakdown: decision.breakdown, rate_includes_modify: false },
    }),
    deliverable_adoption_rate: makeRateMetric({
      key: 'deliverable_adoption_rate',
      numerator: deliverable.numerator,
      denominator: deliverable.denominator,
      window,
      minCohort,
      extra: { breakdown: deliverable.counts, decisions: deliverable.decisions },
    }),
    material_completion_rate: makeRateMetric({
      key: 'material_completion_rate',
      numerator: materialFacts.numerator,
      denominator: materialFacts.denominator,
      window,
      minCohort,
      extra: { linked_request_ids: materialFacts.linked_request_ids },
    }),
    ungrounded_citation_rate: makeRateMetric({
      key: 'ungrounded_citation_rate',
      numerator: citation.numerator,
      denominator: citation.denominator,
      window,
      minCohort,
      reason: citation.denominator === 0 && citation.numerator > 0 ? 'citation_event_denominator_zero' : null,
      extra: { agent_steps: citation.agent_steps },
    }),
    task_success_rate: makeRateMetric({
      key: 'task_success_rate',
      numerator: task.numerator,
      denominator: task.denominator,
      window,
      minCohort,
      extra: { task_outcomes: task.outcomes },
    }),
  };

  const cohorts = buildCohorts(allowedEvents, window, minCohort);

  return {
    schema_version: OPS_SCHEMA_VERSION,
    definition_version: OPS_DEFINITION_VERSION,
    period,
    window,
    data_cutoff: dataCutoff,
    min_cohort: minCohort,
    acl,
    metrics,
    cohorts,
    sources: digests,
    metric_source_digests: metricSourceDigests(digests, { period, minCohort }),
    partial: partialReasons.length > 0,
    partial_reasons: partialReasons,
    data_health: {
      usage_events: {
        exists: sources.events.exists,
        lines: sources.events.lines,
        invalid_lines: sources.events.invalid_lines,
        invalid_timestamp: sources.events.invalid_timestamp,
        deduplicated: sources.events.deduplicated,
        in_window: inWindowEvents.length,
        acl_denied: aclDenied,
      },
      partial: partialReasons.length > 0,
      partial_reasons: partialReasons,
      missing_sources: missingSources,
      acl_default_deny: acl.default_deny_reason,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 派生视图文档与摘要
 * ------------------------------------------------------------------ */

export function publicAcl(acl) {
  return {
    role: acl.role,
    actor: acl.actor,
    requested_space: acl.space,
    allowed_spaces: acl.allowed_spaces,
    source: acl.source,
    source_missing: acl.source_missing,
    default_deny_reason: acl.default_deny_reason,
  };
}

function pickMetrics(metrics, keys) {
  const out = {};
  for (const key of keys) out[key] = metrics[key];
  return out;
}

function metricNote(metric) {
  if (metric.insufficient_data) return `样本不足：${formatReason(metric.reason)}`;
  if (metric.suppressed) return '小样本抑制（组样本 <5，保留原始分子/分母）';
  return '可计算';
}

const REASON_LABELS = {
  'source_missing': '来源缺失',
  'no_samples': '分母为 0（本期没有样本）',
  'no_value': '无法计算',
  'actor_key_unmapped': 'actor_key 无法归因到已授权业务用户（不猜 0）',
  'no_authorized_business_users': '没有已授权业务用户',
  'source_missing:users.json': '缺少 state/users.json',
  'source_missing:agent-registry': '缺少 Agent 注册表（state/agent-registry.json）',
  'citation_event_denominator_zero': '没有 citation_event，分母为 0',
  'no_enabled_agents': '已启用 Agent 数为 0',
};

function formatReason(reason) {
  if (!reason) return '无';
  return REASON_LABELS[reason] ?? reason;
}

function buildLimitations(computed) {
  const limitations = [
    '采纳率、质量与样本量必须并排解读；本大盘不提供单一综合分，也不做个人排行榜。',
    '所有指标来自派生事件与状态快照，不是事实源，也不作为引文。',
    `样本 <${computed.min_cohort} 的聚合组只展示 \`<5\`，原始分子/分母仍保留在数据里。`,
    '使用事件关闭或缺失时，事件类指标一律 value=null + insufficient_data=true，绝不显示 0。',
  ];
  if (computed.acl.allowed_spaces !== null) {
    limitations.push(`可见范围受空间 ACL 限制：${computed.acl.allowed_spaces.length ? computed.acl.allowed_spaces.join('、') : '无授权空间'}`);
  }
  return limitations;
}

export function buildAdoptionDoc(computed) {
  return {
    schema_version: OPS_SCHEMA_VERSION,
    definition_version: OPS_DEFINITION_VERSION,
    period: computed.period,
    window: computed.window,
    data_cutoff: computed.data_cutoff,
    min_cohort: computed.min_cohort,
    acl: publicAcl(computed.acl),
    metrics: pickMetrics(computed.metrics, OPS_ADOPTION_METRIC_KEYS),
    cohorts: computed.cohorts,
    limitations: buildLimitations(computed),
  };
}

export function buildQualityDoc(computed) {
  return {
    schema_version: OPS_SCHEMA_VERSION,
    definition_version: OPS_DEFINITION_VERSION,
    period: computed.period,
    window: computed.window,
    data_cutoff: computed.data_cutoff,
    min_cohort: computed.min_cohort,
    acl: publicAcl(computed.acl),
    metrics: pickMetrics(computed.metrics, OPS_QUALITY_METRIC_KEYS),
    data_health: computed.data_health,
    limitations: [
      '质量指标与采纳率并排披露，不合成单一总分。',
      '无依据引用率的分母是 citation_event 总数而非 agent_step 总数，比率可能超过 100%，属于口径定义。',
    ],
  };
}

export function buildOpsSummary(computed) {
  const lines = [];
  const aclLabel = computed.acl.allowed_spaces === null
    ? '全局（system）'
    : computed.acl.allowed_spaces.length
      ? computed.acl.allowed_spaces.join('、')
      : '无授权空间';
  lines.push(`# 运营大盘（定义版本 ${OPS_DEFINITION_VERSION}）`, '');
  lines.push(`- 构建窗口：${computed.period}${computed.window.start ? `（${computed.window.start} → ${computed.window.end}）` : '（无时间边界）'}`);
  lines.push(`- 数据截止：${computed.data_cutoff ?? '无可用时间戳'}`);
  lines.push(`- 角色范围：${computed.acl.role}（actor：${computed.acl.actor ?? '未指定'}；可见空间：${aclLabel}）`);
  lines.push(`- 聚合维度：period × space × role × channel；最小聚合组 ${computed.min_cohort}（组样本 <${computed.min_cohort} 抑制并显示 \`<5\`）`);
  lines.push(computed.partial
    ? `- 数据完整性：部分缺失（${computed.partial_reasons.join('；')}）`
    : '- 数据完整性：完整');
  if (computed.acl.default_deny_reason) lines.push(`- 权限提示：${computed.acl.default_deny_reason}`);
  lines.push('', '> 采纳率、质量与样本量必须并排解读；本大盘不提供单一综合分，也不做个人排行榜。', '');

  const section = (title, keys) => {
    lines.push(`## ${title}`, '', '| 指标 | 显示 | 分子 | 分母 | 抑制/样本 | 说明 |', '| --- | --- | --- | --- | --- | --- |');
    for (const key of keys) {
      const metric = computed.metrics[key];
      lines.push(`| ${metric.label ?? key} | ${metric.display} | ${metric.numerator ?? '-'} | ${metric.denominator ?? '-'} | ${metric.suppressed ? `<5（组样本 ${metric.cohort_size}）` : (metric.cohort_size ?? '-')} | ${metricNote(metric)} |`);
    }
    lines.push('');
  };
  section('采纳与使用', OPS_ADOPTION_METRIC_KEYS);
  section('质量与缺口准确率', OPS_QUALITY_METRIC_KEYS);

  lines.push('## 聚合组（space × role × channel）', '');
  if (!computed.cohorts.length) {
    lines.push('- 本期没有可用于空间/角色/渠道聚合的使用事件（事件类指标为 null 而非 0）。', '');
  } else {
    lines.push('| 空间 | 角色 | 渠道 | 组样本 | 任务成功率 | 无依据引用率 | 成品采纳率 |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const cohort of computed.cohorts) {
      lines.push(`| ${cohort.space} | ${cohort.role} | ${cohort.channel} | ${cohort.display} | ${cohort.metrics.task_success_rate.display} | ${cohort.metrics.ungrounded_citation_rate.display} | ${cohort.metrics.deliverable_adoption_rate.display} |`);
    }
    lines.push('');
  }

  lines.push('## 数据健康', '');
  const health = computed.data_health.usage_events;
  lines.push(`- 使用事件：${health.exists ? `存在，行数 ${health.lines}，去重 ${health.deduplicated} 条，非法行 ${health.invalid_lines}，非法时间 ${health.invalid_timestamp}` : '文件不存在（采样未启用）'}`);
  lines.push(`- 本期事件：窗口内 ${health.in_window} 条，ACL 过滤 ${health.acl_denied} 条`);
  lines.push(`- 来源缺失：${computed.data_health.missing_sources.length ? computed.data_health.missing_sources.join('、') : '无'}`);
  const unavailable = OPS_METRIC_KEYS.filter((key) => computed.metrics[key].insufficient_data)
    .map((key) => `${OPS_METRIC_DEFINITIONS[key].label}（${formatReason(computed.metrics[key].reason)}）`);
  lines.push(`- 不可用指标：${unavailable.length ? unavailable.join('；') : '无'}`);
  lines.push('');

  lines.push('## 口径说明', '');
  for (const key of OPS_METRIC_KEYS) {
    const definition = OPS_METRIC_DEFINITIONS[key];
    lines.push(`- **${definition.label}**：${definition.numerator} ÷ ${definition.denominator}（来源：${definition.source}；缺失规则：${definition.missing_data_rule}）`);
  }
  lines.push('');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 构建与只读读取
 * ------------------------------------------------------------------ */

function serializeJson(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function checksumOf(text) {
  return `sha256:${sha256Hex(text)}`;
}

function staleMetricsAgainst(previousManifest, currentDigests, { period, minCohort }) {
  if (!previousManifest || typeof previousManifest !== 'object') return [];
  const previous = previousManifest.metric_source_digests;
  if (!previous || typeof previous !== 'object') {
    // 旧清单缺少指标源摘要：无法逐指标比对，保守地把全部指标标成需要重建。
    return [...OPS_METRIC_KEYS];
  }
  const current = metricSourceDigests(currentDigests, { period, minCohort });
  return OPS_METRIC_KEYS.filter((key) => previous[key] !== current[key]);
}

function buildManifest(workDir, computed, checksums, staleMetrics) {
  const definitions = {};
  for (const key of OPS_METRIC_KEYS) {
    const definition = OPS_METRIC_DEFINITIONS[key];
    definitions[key] = {
      label: definition.label,
      layer: definition.layer,
      numerator: definition.numerator,
      denominator: definition.denominator,
      source: definition.source,
      missing_data_rule: definition.missing_data_rule,
      definition_version: OPS_DEFINITION_VERSION,
      window: computed.window,
      min_cohort: computed.min_cohort,
    };
  }
  return {
    schema_version: OPS_SCHEMA_VERSION,
    definition_version: OPS_DEFINITION_VERSION,
    period: computed.period,
    window: computed.window,
    data_cutoff: computed.data_cutoff,
    source_digest: sourceDigest(workDir),
    sources: computed.sources,
    metric_source_digests: computed.metric_source_digests,
    checksums,
    partial: computed.partial,
    partial_reasons: computed.partial_reasons,
    stale_metrics: staleMetrics,
    min_cohort: computed.min_cohort,
    acl: publicAcl(computed.acl),
    aggregation: 'period × space × role × channel',
    metric_keys: [...OPS_METRIC_KEYS],
    metric_index: Object.fromEntries(OPS_METRIC_KEYS.map((key) => [key, {
      layer: OPS_METRIC_DEFINITIONS[key].layer,
      file: OPS_METRIC_DEFINITIONS[key].layer === 'quality' ? 'quality.json' : 'adoption.json',
    }])),
    definitions,
    limitations: buildLimitations(computed),
  };
}

/**
 * 显式构建 `.work/views/ops/`（幂等；同输入两次构建输出逐字节一致）。
 * 返回指标、视图文档、路径与 checksums。
 */
export function buildOpsDashboard(workDir, opts = {}) {
  const computed = computeOpsMetrics(workDir, opts);
  const paths = opsViewPaths(workDir);
  const previousManifest = readJson(paths.manifest, null);
  const adoption = buildAdoptionDoc(computed);
  const quality = buildQualityDoc(computed);
  const summary = buildOpsSummary(computed);

  const adoptionText = serializeJson(adoption);
  const qualityText = serializeJson(quality);
  const checksums = {
    'adoption.json': checksumOf(adoptionText),
    'quality.json': checksumOf(qualityText),
    'summary.md': checksumOf(summary),
  };
  const staleMetrics = staleMetricsAgainst(previousManifest, computed.sources, {
    period: computed.period,
    minCohort: computed.min_cohort,
  });
  const manifest = buildManifest(workDir, computed, checksums, staleMetrics);

  writeJson(paths.adoption, adoption);
  writeJson(paths.quality, quality);
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.summary, summary, 'utf8');
  writeJson(paths.manifest, manifest);

  return {
    built: true,
    work_dir: workDir,
    ops_dir: paths.dir,
    paths,
    period: computed.period,
    window: computed.window,
    data_cutoff: computed.data_cutoff,
    min_cohort: computed.min_cohort,
    acl: publicAcl(computed.acl),
    metrics: computed.metrics,
    cohorts: computed.cohorts,
    data_health: computed.data_health,
    partial: computed.partial,
    partial_reasons: computed.partial_reasons,
    manifest,
    adoption,
    quality,
    summary,
    views: { adoption, quality, summary },
    checksums,
    stale_metrics: staleMetrics,
  };
}

function normalizeReadScope(opts, manifest) {
  const period = normalizePeriod(opts.period ?? manifest.period ?? '7d');
  const role = normalizeRole(opts.role ?? manifest.acl?.role ?? 'system');
  const space = opts.space === undefined || opts.space === null || opts.space === ''
    ? (manifest.space ?? null)
    : textOr(opts.space, null);
  const actor = opts.actor === undefined || opts.actor === null || opts.actor === ''
    ? (manifest.acl?.actor ?? null)
    : textOr(opts.actor, null);
  return { period, role, space, actor };
}

/**
 * 只读读取大盘：不写盘。
 * - 无 `views/ops/` 或视图不完整 → `{built:false, reason}`，不即时重算写盘；
 * - 已构建且请求范围（period/space/role/actor）与清单一致 → 返回落盘视图 + stale 标记；
 * - 请求范围需要 ACL 过滤或换窗口 → 只读内存重算（`source:'recomputed'`），仍不写盘。
 */
export function readOpsDashboard(workDir, opts = {}) {
  const paths = opsViewPaths(workDir);
  if (!fs.existsSync(paths.manifest)) {
    return { built: false, reason: 'views_missing', ops_dir: paths.dir, paths };
  }
  const manifest = readJson(paths.manifest, null);
  if (!manifest || typeof manifest !== 'object') {
    return { built: false, reason: 'manifest_invalid', ops_dir: paths.dir, paths };
  }
  const adoption = readJson(paths.adoption, null);
  const quality = readJson(paths.quality, null);
  const summary = fs.existsSync(paths.summary) ? fs.readFileSync(paths.summary, 'utf8') : null;
  if (!adoption || !quality) {
    return { built: false, reason: 'views_incomplete', ops_dir: paths.dir, paths, manifest };
  }
  const request = normalizeReadScope(opts, manifest);
  const currentDigests = collectSourceDigests(workDir);
  const current = metricSourceDigests(currentDigests, {
    period: manifest.period,
    minCohort: manifest.min_cohort ?? OPS_MIN_COHORT_DEFAULT,
  });
  const staleMetrics = Object.keys(manifest.metric_source_digests ?? {}).length
    ? OPS_METRIC_KEYS.filter((key) => manifest.metric_source_digests?.[key] !== current[key])
    : [];
  const staleness = {
    stale: staleMetrics.length > 0,
    stale_metrics: staleMetrics,
  };
  const sameScope = request.period === manifest.period
    && request.space === (manifest.space ?? null)
    && request.role === (manifest.acl?.role ?? 'system')
    && request.actor === (manifest.acl?.actor ?? null);
  if (sameScope) {
    const storedMetrics = { ...(adoption.metrics ?? {}), ...(quality.metrics ?? {}) };
    return {
      built: true,
      source: 'views',
      ok: true,
      period: manifest.period,
      space: manifest.space ?? null,
      role: manifest.acl?.role ?? 'system',
      actor: manifest.acl?.actor ?? null,
      min_cohort: manifest.min_cohort ?? OPS_MIN_COHORT_DEFAULT,
      acl: manifest.acl ?? null,
      window: manifest.window,
      data_cutoff: manifest.data_cutoff,
      manifest,
      adoption,
      quality,
      summary,
      views: { manifest, adoption, quality, summary },
      metrics: storedMetrics,
      cohorts: adoption.cohorts ?? [],
      data_health: quality.data_health ?? null,
      partial: manifest.partial === true,
      partial_reasons: manifest.partial_reasons ?? [],
      ...staleness,
    };
  }
  const computed = computeOpsMetrics(workDir, {
    period: request.period,
    space: request.space,
    actor: request.actor,
    role: request.role,
    min_cohort: manifest.min_cohort,
  });
  const recomputedAdoption = buildAdoptionDoc(computed);
  const recomputedQuality = buildQualityDoc(computed);
  const recomputedSummary = buildOpsSummary(computed);
  return {
    built: true,
    source: 'recomputed',
    ok: true,
    period: computed.period,
    space: request.space,
    role: computed.acl.role,
    actor: computed.acl.actor,
    window: computed.window,
    data_cutoff: computed.data_cutoff,
    min_cohort: computed.min_cohort,
    acl: publicAcl(computed.acl),
    manifest,
    adoption: recomputedAdoption,
    quality: recomputedQuality,
    summary: recomputedSummary,
    views: { manifest, adoption: recomputedAdoption, quality: recomputedQuality, summary: recomputedSummary },
    metrics: computed.metrics,
    cohorts: computed.cohorts,
    note: '请求范围与已构建视图不一致：按只读内存重算返回，不写盘；如需落盘请显式运行 npm run dashboard。',
    ...staleness,
  };
}
