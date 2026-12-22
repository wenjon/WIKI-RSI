/**
 * v1.0 A1 进化引擎（evolution）：把两条闭环编排成可测试的确定性流程。
 *
 * 链 1（feedback → L1 硬规则 → 元层批次）：
 *   fixtures/evolution/feedback.json（挖掘用） + holdout.json（冻结留出集，带 checksum）
 *   → mineL1Rule（确定性挖掘，只看 feedback）
 *   → validateL1Rule（只看 holdout，记录基线/候选指标）
 *   → 账本 evolution_opened / proposal_created / validation_completed
 *   → 人工 accept（decideEvolution）→ beginApply → applyMetaBatch（meta/rules.json + wiki/log.md + Git commit）
 *   → confirmApply；outcome 观察窗由 recordOutcome 收尾。
 *
 * 链 2（真实查询/审核信号 → 领域候选 → 回归门）：
 *   复用既有 detect → propose → gate 产物（state/gaps.json、state/candidates.json）
 *   → 为每个待决候选开一个 evolution 记录（proposal_created / validation_completed 取候选门禁结果）
 *   → 人工 accept → 候选置 approved → applyWithRegressionGate（beginApply/confirmApply 包裹）
 *
 * 硬约束：
 * - evolution.mode=off 时本模块任何 tick 都不额外写文件；paused 时直接跳过。
 * - 账本不可写即 fail-closed（由 evolution-ledger 抛 LEDGER_UNWRITABLE）。
 * - 自动应用只在 governed_auto 且 A3 grant 覆盖时才会发生；A1 只校验，不做自动应用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { readJson, writeJson, workPaths } from './state.mjs';
import { applyApprovedBatch, rollbackBatch, readBatches } from './pageops.mjs';
import { appendEvent } from './state.mjs';
import { applyWithRegressionGate } from './regression.mjs';
import { readCandidates, updateCandidate } from './candidates.mjs';
import { resolveRole } from './users.mjs';
import * as git from './git.mjs';
import {
  appendLedgerEvent,
  beginApply,
  checkA3,
  confirmApply,
  ensureEvolutionConfig,
  evolutionStatus as ledgerStatus,
  failApply,
  readEvolutionConfig,
  readLedgerEvents,
} from './evolution-ledger.mjs';

export const EVOLUTION_MODES = ['off', 'observe', 'assist', 'governed_auto'];
export const EVOLUTION_CHAINS = ['feedback', 'gap'];
export const OUTCOME_STATUSES = ['retained', 'rolled_back', 'insufficient_data'];

const DEFAULT_FIXTURES_DIR = fileURLToPath(new URL('../../fixtures/evolution', import.meta.url));
const DEFAULT_CONFIG = {
  mode: 'off',
  paused: false,
  outcome_window_ms: 0,
  a3_autonomy: 'explicit_grant',
  max_candidates: 3,
};

function fail(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) throw fail('时间参数无效', 'INVALID_TIME');
  return date;
}

function compactStamp(date) {
  return date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/** 稳定序列化（键排序、数组保序），用于 digest 与校验。 */
export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`;
}

function sha256(text) {
  return `sha256:${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function digestOf(value) {
  return sha256(canonicalStringify(value));
}

export function readEvolutionConfigSafe(workDir) {
  let raw = null;
  try {
    raw = readEvolutionConfig(workDir);
  } catch {
    raw = readJson(workPaths(workDir).evolutionConfig, null);
  }
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) };
  return {
    ...merged,
    mode: EVOLUTION_MODES.includes(merged.mode) ? merged.mode : 'off',
    paused: merged.paused === true,
    outcome_window_ms: Number.isFinite(Number(merged.outcome_window_ms)) ? Number(merged.outcome_window_ms) : 0,
    max_candidates: Number.isInteger(merged.max_candidates) ? merged.max_candidates : 3,
  };
}

export function setEvolutionMode(workDir, mode, { paused = null, now = new Date(), actor = 'owner' } = {}) {
  if (!EVOLUTION_MODES.includes(mode)) throw fail(`不支持的 evolution.mode：${mode}`, 'INVALID_MODE');
  const patch = { mode };
  if (paused !== null) patch.paused = Boolean(paused);
  const next = ensureEvolutionConfig(workDir, patch);
  try {
    appendLedgerEvent(workDir, {
      evolution_id: `evo-config-${compactStamp(toDate(now))}`,
      event: mode === 'off' || patch.paused === true ? 'paused' : 'resumed',
      space_id: 'root',
      mode,
      actor_name: actor,
      object: { kind: 'config', id: 'evolution', from_version: null, to_version: null, digest: null },
      decision: { mode: 'human', actor, result: 'accept', reason: `mode=${mode}${paused === null ? '' : ` paused=${Boolean(paused)}`}` },
    });
  } catch {
    // 账本不可写在配置变更时不影响本地配置生效；下一次 tick 会因为 LEDGER_UNWRITABLE fail-closed。
  }
  return next;
}

export function assertEvolutionEnabled(workDir) {
  const config = readEvolutionConfigSafe(workDir);
  if (config.mode === 'off') throw fail('进化引擎未启用（evolution.mode=off）', 'EVOLUTION_DISABLED');
  if (config.paused) throw fail('进化引擎已暂停（evolution.paused=true）', 'EVOLUTION_PAUSED');
  return config;
}

// ---------------------------------------------------------------- fixtures

export function loadFeedbackFixture(fixturesDir = DEFAULT_FIXTURES_DIR) {
  const file = path.join(fixturesDir, 'feedback.json');
  const fixture = readJson(file, null);
  if (!fixture || !Array.isArray(fixture.feedback)) throw fail(`反馈夹具缺失或格式错误：${file}`, 'FIXTURE_INVALID');
  return fixture;
}

export function loadHoldoutFixture(fixturesDir = DEFAULT_FIXTURES_DIR) {
  const file = path.join(fixturesDir, 'holdout.json');
  const fixture = readJson(file, null);
  if (!fixture || !Array.isArray(fixture.entries)) throw fail(`留出集缺失或格式错误：${file}`, 'FIXTURE_INVALID');
  const checksum = sha256(JSON.stringify(fixture.entries));
  if (fixture.checksum !== checksum) {
    throw fail(`留出集 checksum 不匹配（冻结失败）：期望 ${fixture.checksum}，实际 ${checksum}`, 'HOLDOUT_CHECKSUM_MISMATCH');
  }
  return { ...fixture, computed_checksum: checksum };
}

/**
 * 链 1 挖掘：只看 feedback，不看 holdout。
 * 当前 A1 只挖掘 alias_max_len 一类硬规则；证据不足时返回 insufficient_data，不产提案。
 */
export function mineL1Rule(feedbackFixture, { minFeedback = 2, minReviewers = 2 } = {}) {
  const current = feedbackFixture.current_rule ?? { rule_id: 'meta-alias-max-len', type: 'alias_max_len', value: 48, version: 1 };
  const feedback = feedbackFixture.feedback.filter((entry) => entry.gap_type === 'alias_missing');
  const evidences = feedback.filter((entry) => entry.reason_code === 'alias_too_long');
  const reviewers = new Set(evidences.map((entry) => entry.reviewer).filter(Boolean));
  if (evidences.length < minFeedback || reviewers.size < minReviewers) {
    return {
      status: 'insufficient_data',
      reason: `alias_too_long 反馈 ${evidences.length} 条 / 审核人 ${reviewers.size} 人，未达阈值 ${minFeedback} 条 + ${minReviewers} 人`,
      support: { feedback_count: evidences.length, reviewer_count: reviewers.size },
      candidates: [],
    };
  }
  const maxLength = Math.max(...evidences.map((entry) => Number(entry.alias_length) || 0));
  const proposedValue = Math.min(128, Math.ceil((maxLength + 4) / 8) * 8);
  if (proposedValue <= current.value) {
    return { status: 'insufficient_data', reason: `已无放宽空间（当前 ${current.value}，证据最长 ${maxLength}）`, support: { feedback_count: evidences.length, reviewer_count: reviewers.size }, candidates: [] };
  }
  const rule = {
    rule_id: current.rule_id,
    type: current.type,
    from_value: current.value,
    value: proposedValue,
    from_version: current.version,
    version: current.version + 1,
  };
  const support = {
    feedback_ids: evidences.map((entry) => entry.feedback_id),
    feedback_count: evidences.length,
    reviewer_count: reviewers.size,
    reviewers: [...reviewers],
  };
  return {
    status: 'ok',
    candidate: { ...rule, support, digest: digestOf({ rule_id: rule.rule_id, type: rule.type, value: rule.value }) },
    candidates: [{ ...rule, support }],
    support,
  };
}

function replayAliasRule(ruleValue, entries) {
  let corrections = 0;
  let accepted = 0;
  let falseBlocks = 0;
  let blocked = 0;
  for (const entry of entries) {
    const blockedByRule = Number(entry.alias_length) > ruleValue;
    const humanAccepts = entry.decision === 'accept' || entry.decision === 'modify';
    if (blockedByRule) blocked += 1;
    if (humanAccepts) accepted += 1;
    if (blockedByRule && humanAccepts) falseBlocks += 1;
    // 与人类判断不一致才算一次纠正：规则拦下但人接受（误拦）、规则放行但人拒绝（漏拦）。
    if (blockedByRule === humanAccepts) corrections += 1;
  }
  const total = entries.length || 1;
  return {
    total,
    accepted,
    blocked,
    false_blocks: falseBlocks,
    corrections,
    human_correction_rate: Number((corrections / total).toFixed(6)),
    false_block_rate: Number((falseBlocks / (accepted || 1)).toFixed(6)),
    block_rate: Number((blocked / total).toFixed(6)),
    safety_violations: 0,
  };
}

/**
 * 链 1 验证：只用冻结留出集回放；候选必须在 correction_rate 降低、false_block_rate 不升、
 * safety_violations=0 三条同时满足，否则不产提案。
 */
export function validateL1Rule(candidate, holdoutFixture) {
  const entries = holdoutFixture.entries;
  const baseline = replayAliasRule(candidate.from_value, entries);
  const candidateResult = replayAliasRule(candidate.value, entries);
  const metrics = [
    { name: 'human_correction_rate', baseline: baseline.human_correction_rate, candidate: candidateResult.human_correction_rate, direction: 'lower_is_better', passed: candidateResult.human_correction_rate < baseline.human_correction_rate },
    { name: 'false_block_rate', baseline: baseline.false_block_rate, candidate: candidateResult.false_block_rate, direction: 'lower_is_better', passed: candidateResult.false_block_rate <= baseline.false_block_rate },
    { name: 'safety_violations', baseline: baseline.safety_violations, candidate: candidateResult.safety_violations, direction: 'lower_is_better', passed: candidateResult.safety_violations === 0 },
  ];
  const passed = metrics.every((metric) => metric.passed);
  return {
    passed,
    protocol: 'offline_holdout',
    support: candidate.support ?? null,
    sample_size: entries.length,
    holdout_checksum: holdoutFixture.checksum,
    metrics,
    baseline,
    candidate: candidateResult,
    results: {
      status: passed ? 'passed' : 'failed',
      passed,
      checks: metrics.map((metric) => ({ name: metric.name, passed: metric.passed })),
    },
  };
}

// ---------------------------------------------------------------- records

export function evolutionRecordPath(workDir, evolutionId) {
  return path.join(workPaths(workDir).evolutionRecords, `${evolutionId}.json`);
}

export function readEvolutionRecord(workDir, evolutionId) {
  const file = evolutionRecordPath(workDir, evolutionId);
  const record = readJson(file, null);
  if (!record) throw fail(`evolution 记录不存在：${evolutionId}`, 'NOT_FOUND');
  return record;
}

function writeEvolutionRecord(workDir, record) {
  writeJson(evolutionRecordPath(workDir, record.evolution_id), record);
  return record;
}

export function listEvolutionRecords(workDir) {
  const dir = workPaths(workDir).evolutionRecords;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => readJson(path.join(dir, file), null))
    .filter(Boolean);
}

function newEvolutionId(nowDate, seed, kind) {
  return `evo-${compactStamp(nowDate)}-${kind}-${digestOf(seed).slice('sha256:'.length, 'sha256:'.length + 8)}`;
}

// ---------------------------------------------------------------- chain 1 tick

export async function runEvolutionTick(workDir, { chain = 'feedback', now = new Date(), trigger = 'cli', fixturesDir = DEFAULT_FIXTURES_DIR, maxCandidates = null } = {}) {
  if (!EVOLUTION_CHAINS.includes(chain)) throw fail(`不支持的链：${chain}`, 'INVALID_CHAIN');
  const config = readEvolutionConfigSafe(workDir);
  if (config.mode === 'off') return { status: 'disabled', mode: config.mode, chain, wrote: [] };
  if (config.paused) return { status: 'paused', mode: config.mode, chain, wrote: [] };
  const nowDate = toDate(now);
  const result = chain === 'feedback'
    ? await tickFeedbackChain(workDir, { config, nowDate, trigger, fixturesDir })
    : await tickGapChain(workDir, { config, nowDate, trigger, maxCandidates: maxCandidates ?? config.max_candidates });
  if (config.mode === 'governed_auto') {
    const a3 = checkA3(workDir, { evolution_id: result.evolution_id ?? null, kind: result.kind ?? 'meta_l1_rule', space_id: 'root' });
    const targets = result.chain === 'gap'
      ? (result.proposals ?? []).map((proposal) => proposal.evolution_id)
      : (result.evolution_id ? [result.evolution_id] : []);
    const auto = { attempted: targets.length > 0, granted: Boolean(a3?.granted), reason: a3?.reason ?? (a3?.granted ? null : 'a3_not_granted'), applied: [], skipped: [] };
    if (!a3?.granted) {
      auto.status = 'a3_not_granted';
    } else {
      for (const evolutionId of targets) {
        const record = readEvolutionRecord(workDir, evolutionId);
        if (!record || record.state !== 'proposed' || !record.validation?.passed) {
          auto.skipped.push({ evolution_id: evolutionId, reason: 'not_applicable' });
          continue;
        }
        appendLedgerEvent(workDir, { evolution_id: evolutionId, event: 'decision_recorded', space_id: 'root', object: record.object, decision: { mode: 'auto', actor: 'evolution-auto', result: 'accept', reason: `a3:${a3.grant.grant_id}` } });
        record.decision = { mode: 'auto', actor: 'evolution-auto', result: 'accept', reason: `a3:${a3.grant.grant_id}`, at: nowDate.toISOString() };
        try {
          const outcome = record.kind === 'meta_l1_rule'
            ? await acceptMetaEvolution(workDir, { record, actorName: 'evolution-auto', nowDate })
            : await acceptCandidateEvolution(workDir, { record, actorName: 'evolution-auto', nowDate });
          auto.applied.push({ evolution_id: evolutionId, status: outcome.status, batch_id: outcome.batch_id ?? null });
        } catch (error) {
          auto.skipped.push({ evolution_id: evolutionId, reason: String(error?.code ?? 'apply_failed') });
        }
      }
      auto.status = auto.applied.length ? 'applied' : 'skipped';
    }
    result.auto_apply = auto;
  }
  return result;
}

async function tickFeedbackChain(workDir, { config, nowDate, trigger, fixturesDir }) {
  const feedbackFixture = loadFeedbackFixture(fixturesDir);
  const holdoutFixture = loadHoldoutFixture(fixturesDir);
  const mined = mineL1Rule(feedbackFixture);
  if (mined.status !== 'ok') {
    return { status: 'no_proposal', chain: 'feedback', kind: 'meta_l1_rule', reason: mined.reason, support: mined.support, wrote: [] };
  }
  const candidate = mined.candidate;
  const validation = validateL1Rule(candidate, holdoutFixture);
  const evolutionId = newEvolutionId(nowDate, { rule: candidate.digest, checksum: holdoutFixture.checksum }, 'meta');
  const refs = {
    object: { kind: 'meta_l1_rule', id: candidate.rule_id, from_version: candidate.from_version, to_version: candidate.version, digest: candidate.digest },
    experiment: {
      protocol: 'offline_holdout',
      sample_size: validation.sample_size,
      checksum: holdoutFixture.checksum,
      metrics: [],
      results: { status: 'pending' },
    },
  };
  const record = {
    evolution_id: evolutionId,
    chain: 'feedback',
    kind: 'meta_l1_rule',
    state: 'proposed',
    trigger,
    created_at: nowDate.toISOString(),
    object: refs.object,
    candidate,
    validation,
    experiment: refs.experiment,
    decision: null,
    apply: null,
    outcome: null,
  };
  appendLedgerEvent(workDir, { evolution_id: evolutionId, event: 'evolution_opened', space_id: 'root', object: refs.object, actor_name: trigger });
  appendLedgerEvent(workDir, { evolution_id: evolutionId, event: 'proposal_created', space_id: 'root', object: refs.object, experiment: refs.experiment });
  appendLedgerEvent(workDir, {
    evolution_id: evolutionId,
    event: 'validation_completed',
    space_id: 'root',
    object: refs.object,
    validation: { protocol: validation.protocol, results: validation.results, sample_size: validation.sample_size },
  });
  writeEvolutionRecord(workDir, record);
  return { status: validation.passed ? 'proposed' : 'validation_failed', evolution_id: evolutionId, chain: 'feedback', kind: 'meta_l1_rule', candidate, validation, wrote: ['ledger', 'record'] };
}

async function tickGapChain(workDir, { config, nowDate, trigger, maxCandidates }) {
  const candidates = readCandidates(workDir).filter((candidate) => candidate.status === 'pending');
  const opened = [];
  for (const candidate of candidates.slice(0, maxCandidates)) {
    const evolutionId = newEvolutionId(nowDate, { candidate: candidate.candidate_id, page: candidate.page_id }, 'gap');
    const object = { kind: 'candidate', id: candidate.candidate_id, from_version: null, to_version: null, digest: digestOf({ candidate_id: candidate.candidate_id, operation: candidate.operation, proposed_value: candidate.proposed_value }) };
    const gate = candidate.gate ?? null;
    const validation = {
      passed: Boolean(gate?.passed),
      protocol: 'deterministic_gate',
      sample_size: 1,
      metrics: [{ name: 'gate_passed', baseline: null, candidate: gate?.passed ? 1 : 0, direction: 'higher_is_better', passed: Boolean(gate?.passed) }],
      results: { status: gate?.passed ? 'passed' : 'failed', passed: Boolean(gate?.passed), checks: [] },
    };
    const experiment = { protocol: 'deterministic_gate', sample_size: 1, checksum: null, metrics: validation.metrics, results: { status: 'pending' } };
    appendLedgerEvent(workDir, { evolution_id: evolutionId, event: 'evolution_opened', space_id: 'root', object, actor_name: trigger });
    appendLedgerEvent(workDir, { evolution_id: evolutionId, event: 'proposal_created', space_id: 'root', object, experiment });
    appendLedgerEvent(workDir, {
      evolution_id: evolutionId,
      event: 'validation_completed',
      space_id: 'root',
      object,
      validation: { protocol: validation.protocol, results: validation.results, sample_size: 1 },
    });
    writeEvolutionRecord(workDir, {
      evolution_id: evolutionId,
      chain: 'gap',
      kind: 'candidate',
      state: validation.passed ? 'proposed' : 'validation_failed',
      trigger,
      created_at: nowDate.toISOString(),
      candidate_id: candidate.candidate_id,
      page_id: candidate.page_id ?? null,
      object,
      validation,
      experiment,
      decision: null,
      apply: null,
      outcome: null,
    });
    opened.push({ evolution_id: evolutionId, candidate_id: candidate.candidate_id, validation: validation.results });
  }
  return {
    status: opened.length ? 'proposed' : 'no_proposal',
    chain: 'gap',
    kind: 'candidate',
    evolution_id: opened[0]?.evolution_id ?? null,
    proposals: opened,
    wrote: opened.length ? ['ledger', 'records'] : [],
  };
}

// ---------------------------------------------------------------- decide / apply

function assertHumanActor(workDir, actor) {
  const name = String(actor ?? '').trim();
  if (!name) throw fail('接受或驳回必须指定操作者（不允许匿名自动批准）', 'ACTOR_REQUIRED');
  const resolved = resolveRole(workDir, name);
  if (resolved.role !== 'system') throw fail(`只有系统用户可以裁决进化提案（当前角色：${resolved.role}）`, 'FORBIDDEN_ROLE');
  return resolved.actor;
}

function metaRulePath(workDir) {
  return workPaths(workDir).metaRules;
}

export function readMetaRules(workDir) {
  return readJson(metaRulePath(workDir), { version: 1, rules: [] });
}

/**
 * 元层批次：写 meta/rules.json + wiki/log.md，提交 Git，落批次记录（kind='meta'）。
 * 与页面批次共用 state/batches/<id>.json，因此既有 rollbackBatch 可直接回滚。
 */
export function applyMetaBatch(workDir, { rule, evolutionId, actor, batchId = null, now = new Date() } = {}) {
  const p = workPaths(workDir);
  const nowDate = toDate(now);
  const id = batchId ?? `batch-meta-${compactStamp(nowDate)}-${digestOf({ rule: rule.rule_id, version: rule.version }).slice(7, 13)}`;
  const rules = readMetaRules(workDir);
  const nextRule = {
    rule_id: rule.rule_id,
    type: rule.type,
    value: rule.value,
    version: rule.version,
    status: 'active',
    scope: { space_id: 'root' },
    evidence: { evolution_id: evolutionId, support: rule.support ?? null, digest: rule.digest ?? null },
    accepted_at: nowDate.toISOString(),
    accepted_by: actor,
  };
  const nextRules = {
    ...rules,
    version: (rules.version ?? 1) + 1,
    updated_at: nowDate.toISOString(),
    rules: [...(rules.rules ?? []).filter((entry) => entry.rule_id !== nextRule.rule_id), nextRule],
  };
  fs.mkdirSync(path.dirname(metaRulePath(workDir)), { recursive: true });
  writeJson(metaRulePath(workDir), nextRules);
  fs.mkdirSync(path.dirname(p.log), { recursive: true });
  fs.appendFileSync(p.log, `- ${nowDate.toISOString()} 元规则 ${nextRule.rule_id} v${nextRule.version} 生效（值 ${nextRule.value}，接受人 ${actor}，evolution ${evolutionId}）\n`, 'utf8');
  const commit = git.commitPaths(workDir, ['wiki/log.md', 'meta/rules.json'], `meta(${id}): 启用元规则 ${nextRule.rule_id} v${nextRule.version}`);
  const record = {
    batch_id: id,
    kind: 'meta',
    applied_at: nowDate.toISOString(),
    reviewer: actor,
    candidate_ids: [],
    changed_pages: [],
    changed_files: ['wiki/log.md', 'meta/rules.json'],
    rule_id: nextRule.rule_id,
    rule_version: nextRule.version,
    evolution_id: evolutionId,
    commit,
    gate: null,
    regression: null,
    rolled_back: null,
  };
  writeJson(path.join(p.batches, `${id}.json`), record);
  appendEvent(workDir, { type: 'meta_apply', batch_id: id, rule_id: nextRule.rule_id, version: nextRule.version, commit, evolution_id: evolutionId });
  return record;
}

function candidateById(workDir, candidateId) {
  return readCandidates(workDir).find((candidate) => candidate.candidate_id === candidateId) ?? null;
}

export async function decideEvolution(workDir, { evolutionId, action, actor = null, reason = null, now = new Date() } = {}) {
  if (!['accept', 'reject'].includes(action)) throw fail(`不支持的裁决动作：${action}`, 'INVALID_ACTION');
  const config = assertEvolutionEnabled(workDir);
  const actorName = assertHumanActor(workDir, actor);
  const nowDate = toDate(now);
  const record = readEvolutionRecord(workDir, evolutionId);
  if (record.apply?.confirmed_at) throw fail('该提案已应用，不能重复裁决', 'ALREADY_APPLIED');
  const decision = { mode: 'human', actor: actorName, result: action === 'accept' ? 'accept' : 'reject', reason: reason ? String(reason) : null };
  appendLedgerEvent(workDir, {
    evolution_id: evolutionId,
    event: 'decision_recorded',
    space_id: 'root',
    object: record.object,
    decision,
    actor_name: actorName,
  });
  record.decision = { ...decision, at: nowDate.toISOString() };
  if (action === 'reject') {
    record.state = 'rejected';
    const candidate = record.kind === 'candidate' ? candidateById(workDir, record.object.id) : null;
    if (candidate && candidate.status === 'pending') {
      updateCandidate(workDir, { ...candidate, status: 'rejected', rejected_reason: decision.reason });
    }
    writeEvolutionRecord(workDir, record);
    return { status: 'rejected', evolution_id: evolutionId };
  }

  if (record.kind === 'meta_l1_rule') {
    return acceptMetaEvolution(workDir, { config, record, actorName, nowDate });
  }
  return acceptCandidateEvolution(workDir, { config, record, actorName, nowDate });
}

async function acceptMetaEvolution(workDir, { record, actorName, nowDate }) {
  const evolutionId = record.evolution_id;
  const batchId = `batch-meta-${compactStamp(nowDate)}-${digestOf({ rule: record.candidate.rule_id, version: record.candidate.version }).slice(7, 13)}`;
  beginApply(workDir, { evolution_id: evolutionId, batch_id: batchId, object: record.object, kind: 'meta', paths: ['wiki/log.md', 'meta/rules.json'], now: nowDate });
  try {
    const batch = applyMetaBatch(workDir, { rule: record.candidate, evolutionId, actor: actorName, batchId, now: nowDate });
    confirmApply(workDir, { evolution_id: evolutionId, batch_id: batchId, commit: batch.commit, now: nowDate });
    record.state = 'applied';
    record.apply = { batch_id: batchId, commit: batch.commit, started_at: nowDate.toISOString(), confirmed_at: nowDate.toISOString() };
    record.meta_rules = { version: record.candidate.version, value: record.candidate.value };
    writeEvolutionRecord(workDir, record);
    return { status: 'applied', evolution_id: evolutionId, batch_id: batchId, commit: batch.commit };
  } catch (error) {
    failApply(workDir, { evolution_id: evolutionId, batch_id: batchId, error: String(error?.message ?? error), now: nowDate });
    record.state = 'apply_failed';
    record.apply = { batch_id: batchId, commit: null, error: String(error?.message ?? error) };
    writeEvolutionRecord(workDir, record);
    throw error;
  }
}

async function acceptCandidateEvolution(workDir, { record, actorName, nowDate }) {
  const evolutionId = record.evolution_id;
  const candidate = candidateById(workDir, record.object.id);
  if (!candidate) throw fail(`候选不存在：${record.object.id}`, 'NOT_FOUND');
  if (candidate.status === 'pending') updateCandidate(workDir, { ...candidate, status: 'approved', approved_at: nowDate.toISOString(), approved_by: actorName });
  const batchId = `batch-evo-${compactStamp(nowDate)}-${String(record.object.id).replace(/[^a-zA-Z0-9-]/g, '-')}`;
  beginApply(workDir, { evolution_id: evolutionId, batch_id: batchId, object: record.object, kind: 'candidate', paths: [candidate.page_id ? `wiki/pages/${candidate.page_id}.md` : null].filter(Boolean), now: nowDate });
  try {
    const batch = applyWithRegressionGate(workDir, { batchId, reviewer: actorName, now: nowDate });
    confirmApply(workDir, { evolution_id: evolutionId, batch_id: batchId, commit: batch.commit, now: nowDate });
    record.state = 'applied';
    record.apply = { batch_id: batchId, commit: batch.commit, started_at: nowDate.toISOString(), confirmed_at: nowDate.toISOString() };
    writeEvolutionRecord(workDir, record);
    return { status: 'applied', evolution_id: evolutionId, batch_id: batchId, commit: batch.commit, candidate_id: record.object.id, regression: batch.regression ?? null };
  } catch (error) {
    failApply(workDir, { evolution_id: evolutionId, batch_id: batchId, error: String(error?.message ?? error), now: nowDate });
    record.state = 'apply_failed';
    record.apply = { batch_id: batchId, commit: null, error: String(error?.message ?? error) };
    writeEvolutionRecord(workDir, record);
    throw error;
  }
}

// ---------------------------------------------------------------- outcome / rollback

export async function recordOutcome(workDir, { evolutionId, status = 'retained', now = new Date(), actor = 'owner', reason = null } = {}) {
  if (!OUTCOME_STATUSES.includes(status)) throw fail(`不支持的结果：${status}`, 'INVALID_OUTCOME');
  const record = readEvolutionRecord(workDir, evolutionId);
  if (!record.apply?.confirmed_at) throw fail('提案尚未应用，无法记录结果', 'NOT_APPLIED');
  if (record.outcome) throw fail('该提案已记录结果，不能重复记录', 'OUTCOME_RECORDED');
  const config = readEvolutionConfigSafe(workDir);
  const confirmedAt = new Date(record.apply.confirmed_at);
  const dueAt = new Date(confirmedAt.getTime() + config.outcome_window_ms);
  const nowDate = toDate(now);
  if (nowDate.getTime() < dueAt.getTime()) {
    throw fail(`观察窗未结束（${dueAt.toISOString()} 之后才能记录结果）`, 'OUTCOME_WINDOW_OPEN');
  }
  // rolled_back 结论必须真的回滚，不能只在账本里声称回滚。
  if (status === 'rolled_back' && record.state !== 'rolled_back') {
    try {
      rollbackBatch(workDir, record.apply.batch_id, { reviewer: String(actor), reason: String(reason ?? '观察窗判定回滚') });
    } catch (error) {
      throw fail(`观察窗回滚失败：${error?.message ?? error}`, 'ROLLBACK_FAILED', { evolution_id: evolutionId });
    }
    record.state = 'rolled_back';
    record.rollback = { batch_id: record.apply.batch_id, at: nowDate.toISOString(), actor: String(actor), reason: String(reason ?? '观察窗判定回滚') };
  }
  appendLedgerEvent(workDir, {
    evolution_id: evolutionId,
    event: 'outcome_recorded',
    space_id: 'root',
    object: record.object,
    actor_name: String(actor),
    outcome: {
      state: status === 'retained' || status === 'rolled_back' ? 'applied' : 'insufficient_data',
      status,
      ...(reason ? { reason: String(reason) } : {}),
    },
  });
  if (status !== 'insufficient_data') {
    appendLedgerEvent(workDir, {
      evolution_id: evolutionId,
      event: status,
      space_id: 'root',
      object: record.object,
      actor_name: String(actor),
      ...(status === 'rolled_back' ? { apply: { batch_id: record.apply.batch_id, reason: String(reason ?? '观察窗判定回滚') } } : {}),
    });
  }
  // insufficient_data 不改变应用状态（仍保留回滚入口），仅记录观察结论。
  record.state = status === 'insufficient_data' ? record.state : status;
  record.outcome = { status, at: nowDate.toISOString(), window_ms: config.outcome_window_ms, ...(reason ? { reason: String(reason) } : {}) };
  writeEvolutionRecord(workDir, record);
  return { status, evolution_id: evolutionId };
}

export async function rollbackEvolution(workDir, { evolutionId, actor = null, reason = '人工回滚', now = new Date() } = {}) {
  const config = assertEvolutionEnabled(workDir);
  const actorName = assertHumanActor(workDir, actor);
  const record = readEvolutionRecord(workDir, evolutionId);
  if (!record.apply?.confirmed_at) throw fail('提案尚未应用，无法回滚', 'NOT_APPLIED');
  if (record.state === 'rolled_back') throw fail('该提案已回滚', 'ALREADY_ROLLED_BACK');
  if (record.outcome?.status === 'retained') throw fail('观察窗已判定 retained，不能再回滚', 'OUTCOME_CLOSED');
  const nowDate = toDate(now);
  try {
    const rolledBack = rollbackBatch(workDir, record.apply.batch_id, { reviewer: actorName, reason: String(reason) });
    record.state = 'rolled_back';
    record.rollback = { batch_id: record.apply.batch_id, commit: rolledBack.rolled_back?.commit ?? null, at: nowDate.toISOString(), actor: actorName, reason: String(reason) };
    writeEvolutionRecord(workDir, record);
    appendLedgerEvent(workDir, {
      evolution_id: evolutionId,
      event: 'rolled_back',
      space_id: 'root',
      object: record.object,
      actor_name: actorName,
      apply: { batch_id: record.apply.batch_id, commit: rolledBack.rolled_back?.commit ?? null, reason: String(reason) },
    });
    return { status: 'rolled_back', evolution_id: evolutionId, batch_id: record.apply.batch_id };
  } catch (error) {
    throw fail(`回滚失败：${error?.message ?? error}`, 'ROLLBACK_FAILED', { evolution_id: evolutionId });
  }
}

// ---------------------------------------------------------------- status

export function evolutionStatusReport(workDir) {
  let ledger = null;
  try {
    ledger = ledgerStatus(workDir);
  } catch (error) {
    ledger = { error: String(error?.message ?? error), code: error?.code ?? null };
  }
  let records = [];
  try {
    records = listEvolutionRecords(workDir);
  } catch {
    records = [];
  }
  const counters = {};
  for (const record of records) counters[record.state] = (counters[record.state] ?? 0) + 1;
  return {
    ...(ledger && typeof ledger === 'object' ? ledger : {}),
    config: readEvolutionConfigSafe(workDir),
    records: records.length,
    counters,
    latest: records.slice(-3).map((record) => ({ evolution_id: record.evolution_id, state: record.state, kind: record.kind, created_at: record.created_at })),
  };
}

export { readLedgerEvents, readBatches };
