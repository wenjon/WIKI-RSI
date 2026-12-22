/**
 * v0.9 告知与决策窗口（decision-window）。
 *
 * 唯一事实源：三类状态（auto_updated / manual_decision_required / still_missing）
 * 的投影规则只在本模块定义，不另建第二套状态。
 *
 * 数据来源：
 * - 候选：src/lib/candidates.mjs 写入的 staging 候选（含门禁结果与置信度）
 * - 批次：src/lib/pageops.mjs 写入的批次记录（自动更新必须可追溯、可回滚）
 * - 缺口：state/gaps.json（扫描）与 state/gaps-live.json（查询/备注捕获）
 * - 决策状态：state/decision-window.json（决策、资料请求链接、SLA 快照）
 *
 * 注意：本文件与 material-request.mjs / notify.mjs 存在刻意保留的循环引用。
 * 顶层只声明常量与函数，跨模块调用都发生在函数内部，运行期安全。
 */
import path from 'node:path';
import { readJson, writeJson, workPaths } from './state.mjs';
import { appendCandidate, buildCandidate, readCandidates, updateCandidate } from './candidates.mjs';
import { readBatches, rollbackBatch } from './pageops.mjs';
import { gateCandidates } from './gates.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { readLatestGapDiff } from './scanner.mjs';
import { auditAction, resolveRole } from './users.mjs';
import { createMaterialRequest, readMaterialRequests } from './material-request.mjs';
import { readRagDeprecations } from './rag-connector.mjs';

export const DECISION_STATES = ['auto_updated', 'manual_decision_required', 'still_missing'];
export const DECISION_ACTIONS = ['approve', 'reject', 'modify', 'request-material', 'ignore'];

/** 自动更新默认置信度阈值：达到该值且门禁/回归通过才自动写入，其余进入手动决策。 */
export const AUTO_UPDATE_THRESHOLD = 0.9;

/** 每类状态可用的动作子集。 */
const ITEM_ACTIONS = {
  auto_updated: ['approve', 'reject', 'ignore'],
  manual_decision_required: ['approve', 'reject', 'modify', 'request-material', 'ignore'],
  // G3（v1.0 A1）：still_missing 允许 approve，批准后生成候选进入审核队列，而不是只写审计。
  still_missing: ['approve', 'request-material', 'ignore'],
};

/** 已处理（不再进入窗口）的决策状态；历史仍保留在状态文件与审计里。 */
const HANDLED_DECISIONS = ['approve', 'modify', 'reject', 'ignore'];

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

function parseDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function truncate(value, max = 80) {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function confidenceOf(candidate) {
  const raw = candidate?.confidence ?? candidate?.confidence_parts?.confidence;
  const number = Number(raw);
  return Number.isFinite(number) ? number : null;
}

/** 兼容两种门禁结果表示：gates.mjs 的 passed 与外部约定的 decision==='pass'。 */
function gatePassed(gate) {
  if (!gate || typeof gate !== 'object') return false;
  if (typeof gate.passed === 'boolean') return gate.passed;
  if (typeof gate.decision === 'string') return gate.decision === 'pass' || gate.decision === 'passed';
  if (Array.isArray(gate.checks)) return gate.checks.every((check) => check?.passed === true || check?.ok === true);
  if (Array.isArray(gate.failed_rules)) return gate.failed_rules.length === 0;
  return false;
}

function gateFailedDetail(gate) {
  if (!gate || typeof gate !== 'object') return '';
  if (Array.isArray(gate.failed_rules) && gate.failed_rules.length) return `：${gate.failed_rules.join('、')}`;
  if (Array.isArray(gate.checks)) {
    const failed = gate.checks.filter((check) => !(check?.passed === true || check?.ok === true)).map((check) => check?.rule ?? check?.name).filter(Boolean);
    if (failed.length) return `：${failed.join('、')}`;
  }
  return '';
}

function regressionCheck(regression) {
  if (!regression || typeof regression !== 'object') return { ok: false, reason: '缺少回归检查结果' };
  if (regression.passed === true) return { ok: true, reason: null };
  if (Array.isArray(regression.regressions) && regression.regressions.length > 0) {
    const names = regression.regressions.map((item) => item?.name ?? item?.metric).filter(Boolean);
    return { ok: false, reason: names.length ? `回归检查未通过：${names.join('、')}` : '回归检查未通过' };
  }
  if (regression.passed === false) return { ok: false, reason: '回归检查未通过' };
  return { ok: false, reason: '缺少回归检查结果' };
}

/**
 * 自动更新边界：只有“门禁通过 + 回归无退化 + 置信度达阈值”三者同时满足才允许自动写入，
 * 否则返回 auto:false 并给出平白原因，供扫描/应用链路决定是否进入手动决策。
 */
export function autoUpdateBoundary(workDir, {
  candidate = null,
  gate = null,
  regression = null,
  threshold = AUTO_UPDATE_THRESHOLD,
} = {}) {
  // workDir 保留在签名里，供调用方按工作区策略扩展；当前判定只用传入的候选/门禁/回归结果。
  void workDir;
  const reasons = [];
  const effectiveGate = gate ?? candidate?.gate ?? null;
  if (!gatePassed(effectiveGate)) {
    reasons.push(effectiveGate ? `自动检查没有通过${gateFailedDetail(effectiveGate)}` : '还没有自动检查结果');
  }
  const regressionResult = regressionCheck(regression);
  if (!regressionResult.ok) reasons.push(regressionResult.reason);
  const limit = positiveNumber(threshold, AUTO_UPDATE_THRESHOLD);
  const confidence = confidenceOf(candidate);
  if (confidence === null) reasons.push('缺少置信度，无法判断是否可以自动更新');
  else if (confidence < limit) reasons.push(`置信度 ${confidence} 低于自动更新阈值 ${limit}`);
  return { auto: reasons.length === 0, reasons };
}

function slaFor(createdAt, { nowDate, slaHours, escalateAfterHours }) {
  const created = parseDate(createdAt);
  if (!created) {
    return { due_at: null, overdue: false, escalated: false, hours_pending: null };
  }
  const due = new Date(created.getTime() + slaHours * 3_600_000);
  const hours = Math.round(((nowDate.getTime() - created.getTime()) / 3_600_000) * 10) / 10;
  return {
    due_at: due.toISOString(),
    overdue: nowDate.getTime() > due.getTime(),
    escalated: hours >= escalateAfterHours,
    hours_pending: hours,
  };
}

function readGaps(workDir) {
  const p = workPaths(workDir);
  const staticGaps = readJson(path.join(p.state, 'gaps.json'), { gaps: [] }).gaps ?? [];
  const liveGaps = readJson(p.liveGaps, { gaps: [] }).gaps ?? [];
  const seen = new Set();
  const gaps = [];
  for (const gap of [...staticGaps, ...liveGaps]) {
    if (!gap || typeof gap !== 'object') continue;
    const id = gap.gap_id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    gaps.push(gap);
  }
  return gaps;
}

/** G3：为已批准的缺口生成确定性候选，重复批准不会生成重复候选。 */
function generateCandidateForGap(workDir, gap) {
  const existing = readCandidates(workDir);
  const sameGap = existing.find((candidate) => candidate.gap_id === gap.gap_id && candidate.status !== 'rejected') ?? null;
  if (sameGap) return { candidate: sameGap, created: false };
  const numeric = existing
    .map((candidate) => Number(String(candidate.candidate_id ?? '').match(/cand-(\d+)/)?.[1] ?? 0))
    .filter((value) => Number.isFinite(value));
  const nextIndex = (numeric.length ? Math.max(...numeric) : 0);
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const candidate = buildCandidate(gap, store, glossary, nextIndex);
  candidate.created_by = 'decision_approved';
  candidate.decision_ref = gap.gap_id;
  const gate = gateCandidates([candidate], { store, glossary })[0] ?? null;
  if (gate) candidate.gate = gate;
  appendCandidate(workDir, candidate);
  return { candidate, created: true };
}

function describeCandidate(candidate) {
  const value = candidate.proposed_value ?? {};
  const summary = truncate(candidate.summary ?? (candidate.operation ? `操作：${candidate.operation}` : candidate.candidate_id), 160);
  let title = null;
  switch (candidate.operation) {
    case 'CREATE_PAGE':
      title = `新建页面「${value.page?.title ?? '未命名'}」`;
      break;
    case 'REPLACE_LINK':
      title = `修正打不开的链接「${value.from ?? ''}」`;
      break;
    case 'ADD_ALIAS':
      title = `新增别名「${value.alias ?? ''}」`;
      break;
    case 'UPDATE_SOURCE':
      title = `更新来源 ${value.doc_id ?? ''}`;
      break;
    case 'MARK_STALE':
      title = `标记来源 ${value.doc_id ?? ''} 已过期`;
      break;
    case 'ADD_CONFLICT':
      title = `裁决属性「${value.key ?? candidate.attribute ?? ''}」的取值冲突`;
      break;
    case 'APPEND_SECTION':
      title = `补充页面 ${candidate.page_id ?? ''} 的说明`;
      break;
    default:
      title = candidate.summary ?? candidate.candidate_id;
  }
  return { title: truncate(title, 80), summary };
}

function describeGap(gap) {
  const entity = gap.context?.entity?.title ?? null;
  const query = gap.context?.query ?? gap.query ?? null;
  let title = null;
  if (gap.gap_type === 'entity_missing' || (entity && !gap.page_id)) title = `缺少页面：「${entity ?? gap.target ?? ''}」`;
  else if (gap.gap_type === 'coverage_gap' && query) title = `缺少资料：问题「${truncate(query, 36)}」还没有答案`;
  else if (gap.gap_type === 'engineer_note') title = '工程师备注还没有可追溯的来源';
  else if (gap.gap_type === 'broken_link') title = `链接「${gap.target ?? ''}」打不开`;
  else if (gap.gap_type === 'alias_missing') title = `页面「${gap.page_id ?? ''}」缺少别名「${gap.target ?? ''}」`;
  else if (gap.gap_type === 'stale_content') title = `页面「${gap.page_id ?? ''}」的来源已经过期`;
  else if (gap.gap_type === 'cross_page_conflict') title = `属性「${gap.context?.key ?? gap.attribute ?? ''}」在不同页面取值冲突`;
  else title = gap.target ?? gap.query ?? gap.gap_id;
  const summary = truncate(gap.summary ?? gap.evidence?.[0]?.text ?? gap.target ?? '', 160)
    || '当前还没有可审核的候选内容，需要补充资料后才能继续。';
  return { title: truncate(title, 80), summary };
}

/** 读取决策窗口状态文件；缺文件时返回 { version: 1, items: {} }。 */
export function readDecisionWindowState(workDir) {
  const raw = readJson(workPaths(workDir).decisionWindow, null);
  if (!raw || typeof raw !== 'object') return { version: 1, items: {} };
  const source = raw.items && typeof raw.items === 'object' ? raw.items : {};
  const items = {};
  for (const [id, value] of Object.entries(source)) {
    if (!value || typeof value !== 'object') continue;
    items[id] = {
      state: value.state ?? null,
      decision: value.decision ?? null,
      material_request_id: value.material_request_id ?? null,
      sla: value.sla ?? null,
    };
  }
  return { version: raw.version ?? 1, items };
}

function readRawState(workDir) {
  const raw = readJson(workPaths(workDir).decisionWindow, null);
  const state = raw && typeof raw === 'object' ? raw : {};
  if (!state.items || typeof state.items !== 'object') state.items = {};
  if (state.version === undefined) state.version = 1;
  return state;
}

/**
 * 投影三类状态：
 * - 候选已写入（status=applied）、批次未回滚、门禁通过且置信度达阈值 → auto_updated（仅告知）
 * - 其余可审核候选 → manual_decision_required
 * - 没有任何可审核候选、且缺口仍存在 → still_missing
 * 已决策项（批准/修改/驳回/忽略）不重复进入窗口，历史保留在状态文件与审计中。
 */
export function buildDecisionWindow(workDir, {
  now = new Date(),
  slaHours = 24,
  escalateAfterHours = 48,
  threshold = AUTO_UPDATE_THRESHOLD,
} = {}) {
  const nowDate = toDate(now);
  const slaHoursValue = positiveNumber(slaHours, 24);
  const escalateAfterValue = Math.max(slaHoursValue, positiveNumber(escalateAfterHours, 48));
  const limit = positiveNumber(threshold, AUTO_UPDATE_THRESHOLD);
  const candidates = readCandidates(workDir);
  const gaps = readGaps(workDir);
  const batches = readBatches(workDir).filter(Boolean);
  const batchById = new Map(batches.map((batch) => [batch.batch_id, batch]));
  const requests = readMaterialRequests(workDir).requests ?? [];
  const requestById = new Map(requests.map((request) => [request.request_id, request]));
  const state = readDecisionWindowState(workDir);
  const coveredGapIds = new Set();
  const ignoredGapIds = new Set();
  const items = [];
  const windowSla = { nowDate, slaHours: slaHoursValue, escalateAfterHours: escalateAfterValue };

  for (const candidate of candidates) {
    const itemId = candidate.candidate_id;
    if (!itemId) continue;
    const stored = state.items[itemId] ?? null;
    const decisionStatus = stored?.decision?.status ?? null;
    if (decisionStatus === 'reject') continue; // 驳回后回到“仍有缺失”，由缺口侧呈现
    if (decisionStatus === 'ignore') {
      if (candidate.gap_id) ignoredGapIds.add(candidate.gap_id);
      continue;
    }
    if (decisionStatus === 'approve' || decisionStatus === 'modify') {
      if (candidate.gap_id) coveredGapIds.add(candidate.gap_id);
      continue;
    }
    if (candidate.status === 'rejected') continue;

    const gate = candidate.gate ?? null;
    const confidence = confidenceOf(candidate);
    const batch = candidate.applied_batch ? batchById.get(candidate.applied_batch) ?? null : null;
    const rolledBack = Boolean(batch?.rolled_back);
    const autoUpdated = candidate.status === 'applied'
      && !rolledBack
      && gatePassed(gate)
      && confidence !== null
      && confidence >= limit;
    const stateName = autoUpdated ? 'auto_updated' : 'manual_decision_required';
    if (candidate.gap_id && (autoUpdated || ['pending', 'approved', 'applied'].includes(candidate.status))) {
      coveredGapIds.add(candidate.gap_id);
    }

    const requestByGap = candidate.gap_id
      ? requests.find((request) => request.gap_id === candidate.gap_id && request.status !== 'cancelled') ?? null
      : null;
    const materialRequestId = stored?.material_request_id ?? requestByGap?.request_id ?? null;
    const materialRequest = requestById.get(materialRequestId) ?? requestByGap ?? null;
    const boundary = stateName === 'auto_updated'
      ? { auto: true, reasons: [] }
      : autoUpdateBoundary(workDir, { candidate, gate, regression: batch?.regression ?? null, threshold: limit });
    const descriptor = describeCandidate(candidate);
    // 门禁结果保留原始检查明细，同时在界面上补一个 pass/fail 结论（缺省为 null）。
    const displayGate = gate
      ? { ...gate, decision: gatePassed(gate) ? 'pass' : 'fail' }
      : null;
    items.push({
      id: itemId,
      kind: 'candidate',
      state: stateName,
      title: descriptor.title,
      page_id: candidate.page_id ?? null,
      summary: descriptor.summary,
      confidence,
      gate: displayGate,
      created_at: candidate.created_at ?? null,
      actions: ITEM_ACTIONS[stateName],
      decision: stored?.decision ?? null,
      material_request_id: materialRequestId,
      sla: slaFor(candidate.created_at, windowSla),
      can_auto_update: Boolean(boundary.auto),
      // 以下为契约字段之外的补充信息，方便界面直接展示，不改变上述字段含义。
      gap_id: candidate.gap_id ?? null,
      operation: candidate.operation ?? null,
      batch_id: candidate.applied_batch ?? null,
      commit: batch?.commit ?? candidate.applied_commit ?? null,
      rollback_available: Boolean(batch && !rolledBack),
      material_request_status: materialRequest?.status ?? null,
      evidence_count: Array.isArray(candidate.evidence) ? candidate.evidence.length : 0,
    });
  }

  for (const gap of gaps) {
    const gapId = gap.gap_id;
    if (!gapId) continue;
    if (coveredGapIds.has(gapId) || ignoredGapIds.has(gapId)) continue;
    const stored = state.items[gapId] ?? null;
    const decisionStatus = stored?.decision?.status ?? null;
    if (decisionStatus && HANDLED_DECISIONS.includes(decisionStatus)) continue;
    const createdAt = gap.created_at ?? gap.last_seen_at ?? null;
    const requestByGap = requests.find((request) => request.gap_id === gapId && request.status !== 'cancelled') ?? null;
    const materialRequestId = stored?.material_request_id ?? requestByGap?.request_id ?? null;
    const materialRequest = requestById.get(materialRequestId) ?? requestByGap ?? null;
    const descriptor = describeGap(gap);
    items.push({
      id: gapId,
      kind: 'gap',
      state: 'still_missing',
      title: descriptor.title,
      page_id: gap.page_id ?? null,
      summary: descriptor.summary,
      confidence: null,
      gate: null,
      created_at: createdAt,
      actions: ITEM_ACTIONS.still_missing,
      decision: stored?.decision ?? null,
      material_request_id: materialRequestId,
      sla: slaFor(createdAt, windowSla),
      can_auto_update: false,
      gap_id: gapId,
      operation: null,
      batch_id: null,
      commit: null,
      rollback_available: false,
      material_request_status: materialRequest?.status ?? null,
      evidence_count: Array.isArray(gap.evidence) ? gap.evidence.length : 0,
    });
  }

  items.sort((left, right) => {
    const a = left.created_at ?? '';
    const b = right.created_at ?? '';
    if (a !== b) return a < b ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  const counts = {};
  for (const name of DECISION_STATES) counts[name] = 0;
  for (const item of items) counts[item.state] += 1;
  // 4.5：全量扫描的缺口差异同时进入决策窗口，便于系统用户一眼看到“这轮新冒出来什么”。
  // 7.4：远程来源废止会给出“过期提示 + 重编译建议”，一并带进窗口供系统用户看到。
  return {
    generated_at: nowDate.toISOString(),
    counts,
    items,
    gap_diff: readLatestGapDiff(workDir),
    rag_deprecations: readRagDeprecations(workDir).slice(-5),
  };
}

/**
 * 对一个决策项执行动作（批准/驳回/修改后通过/发起资料补充/忽略）。
 * - 驳回必须给原因（REASON_REQUIRED）；
 * - 页面上已经自动写入的项被驳回时，先回滚批次并返回 batch_id；
 * - 发起资料补充会创建资料请求并返回 material_request_id；
 * - 每次动作都写 decision.<action> 审计。
 */
export function applyDecisionAction(workDir, {
  itemId,
  action,
  actor = null,
  reason = null,
  note = null,
  now = new Date(),
} = {}) {
  const nowDate = toDate(now);
  const window = buildDecisionWindow(workDir, { now: nowDate });
  const item = window.items.find((entry) => entry.id === itemId) ?? null;
  if (!item) throw fail(`决策窗口里没有这一项：${itemId ?? '未指定'}`, 'NOT_FOUND');
  if (!DECISION_ACTIONS.includes(action)) throw fail(`不支持的动作：${action ?? '未指定'}`, 'INVALID_ACTION');
  if (!item.actions.includes(action)) throw fail(`这一项当前不支持动作「${action}」`, 'INVALID_ACTION');
  if (action === 'reject' && !textOr(reason, null)) throw fail('驳回必须填写原因', 'REASON_REQUIRED');

  const resolved = resolveRole(workDir, actor);
  const effect = {};

  if (action === 'reject' && item.state === 'auto_updated' && item.batch_id) {
    try {
      const rolledBack = rollbackBatch(workDir, item.batch_id, { reviewer: resolved.actor, reason: textOr(reason, null) });
      effect.batch_id = rolledBack?.batch_id ?? item.batch_id;
    } catch (error) {
      throw fail(`撤回这次自动更新没有成功（批次 ${item.batch_id}）：${error?.message ?? error}`, 'ROLLBACK_FAILED', { batch_id: item.batch_id });
    }
  }

  // G3（v1.0 A1）：批准必须落库并进入审核队列，不再只写审计。
  // - 已存在的 pending/手动候选 → 置为 approved，供 npm run apply 消费；
  // - still_missing 的缺口 → 生成确定性候选（pending），进入决策窗口的候选队列；
  // - 已 applied 的候选 → 仅确认，不改状态（避免覆盖批次）。
  if (action === 'approve') {
    if (item.kind === 'candidate') {
      const candidate = readCandidates(workDir).find((entry) => entry.candidate_id === item.id) ?? null;
      if (!candidate) throw fail(`候选已不存在：${item.id}`, 'NOT_FOUND');
      if (candidate.status === 'pending') {
        updateCandidate(workDir, {
          ...candidate,
          status: 'approved',
          approved_at: nowDate.toISOString(),
          approved_by: resolved.actor,
        });
        effect.candidate_id = candidate.candidate_id;
        effect.candidate_status = 'approved';
      } else {
        effect.candidate_id = candidate.candidate_id;
        effect.candidate_status = candidate.status;
      }
    } else {
      const gap = readGaps(workDir).find((entry) => entry.gap_id === item.id) ?? null;
      if (!gap) throw fail(`缺口已不存在：${item.id}`, 'NOT_FOUND');
      const { candidate, created } = generateCandidateForGap(workDir, gap);
      effect.candidate_id = candidate.candidate_id;
      effect.candidate_created = created;
      effect.candidate_status = candidate.status;
    }
  }

  if (action === 'request-material') {
    const created = createMaterialRequest(workDir, {
      title: item.title,
      description: item.summary,
      gap_id: item.gap_id ?? null,
      decision_item_id: item.id,
      page_id: item.page_id ?? null,
      candidate_id: item.kind === 'candidate' ? item.id : null,
      actor: resolved.actor,
      now: nowDate,
    });
    effect.material_request_id = created.request.request_id;
  }

  const decision = {
    status: action,
    at: nowDate.toISOString(),
    actor: resolved.actor,
    reason: textOr(reason, null),
    note: textOr(note, null),
  };
  const state = readRawState(workDir);
  const previous = state.items[itemId] && typeof state.items[itemId] === 'object' ? state.items[itemId] : {};
  const materialRequestId = effect.material_request_id ?? previous.material_request_id ?? item.material_request_id ?? null;
  state.items[itemId] = {
    state: item.state,
    decision,
    material_request_id: materialRequestId,
    sla: item.sla,
  };
  state.updated_at = nowDate.toISOString();
  writeJson(workPaths(workDir).decisionWindow, state);

  auditAction(workDir, {
    actor: resolved.actor,
    action: `decision.${action}`,
    object: itemId,
    detail: {
      state: item.state,
      reason: decision.reason,
      note: decision.note,
      ...effect,
    },
  });

  return {
    ok: true,
    item: { ...item, decision, material_request_id: materialRequestId },
    effect,
  };
}
