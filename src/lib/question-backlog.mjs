/**
 * A2 阶段「智能成长最小版」D6：下一最佳问题（问题待办）。
 *
 * 输入：健康诊断中的五类知识缺陷 + state/gaps.json 中未关闭的缺口条目。
 * 处理：确定性打分、按 signature 去重、配额裁剪、冷却与过期、读取已忽略状态。
 * 输出视图：views/smartness/question-backlog.json（空集 status='empty'）。
 */
import path from 'node:path';
import { readJson } from './state.mjs';
import { diagnoseKnowledgeHealth } from './health.mjs';
import { loadCompetencyQuestions, readSmartnessView, sha256Hex, sourceDigest, viewChecksum, writeSmartnessView } from './competency.mjs';

export const QUESTION_BACKLOG_SCHEMA_VERSION = 'wiki-rsi-question-backlog/1';
export const QUESTION_BACKLOG_VIEW_NAME = 'question-backlog';

/** 参与问题待办的缺陷类型（D6 指定）。 */
export const BACKLOG_ISSUE_TYPES = ['uncovered_cq', 'disputed_claim', 'stale_claim', 'term_conflict', 'duplicate_claim'];

const CLOSED_GAP_STATUSES = new Set(['closed', 'fixed', 'resolved', 'ignored']);

const IMPACT_BY_SEVERITY = { high: 5, medium: 3, low: 1 };

const PROFILE_BY_SOURCE_TYPE = {
  uncovered_cq: { uncertainty: 4, reuse: 5, cost: 3 },
  disputed_claim: { uncertainty: 5, reuse: 3, cost: 3 },
  stale_claim: { uncertainty: 3, reuse: 2, cost: 2 },
  duplicate_claim: { uncertainty: 3, reuse: 3, cost: 4 },
  term_conflict: { uncertainty: 3, reuse: 2, cost: 2 },
  broken_link: { uncertainty: 3, reuse: 3, cost: 2 },
  coverage_gap: { uncertainty: 3, reuse: 3, cost: 3 },
  entity_missing: { uncertainty: 3, reuse: 3, cost: 3 },
  alias_missing: { uncertainty: 2, reuse: 3, cost: 1 },
  cross_page_conflict: { uncertainty: 4, reuse: 3, cost: 3 },
  stale_content: { uncertainty: 3, reuse: 2, cost: 2 },
};

const DEFAULT_PROFILE = { uncertainty: 3, reuse: 3, cost: 3 };

export function backlogStatePath(workDir) {
  return path.join(workDir, 'views', 'smartness', 'question-backlog-state.json');
}

/** 冷却/忽略状态：ignored[signature] 与 cooldowns[signature] 均由人工写入。 */
export function loadBacklogState(workDir) {
  const data = readJson(backlogStatePath(workDir), null);
  if (!data || typeof data !== 'object') return { version: 1, ignored: {}, cooldowns: {} };
  return {
    version: data.version ?? 1,
    ignored: data.ignored && typeof data.ignored === 'object' ? data.ignored : {},
    cooldowns: data.cooldowns && typeof data.cooldowns === 'object' ? data.cooldowns : {},
  };
}

/** signature = sha256(类型 + subject)，同 signature 视为同一个问题。 */
export function questionSignature(type, subject) {
  return sha256Hex(`${type}\u0000${String(subject ?? '')}`);
}

function computePriority(severity, sourceType) {
  const profile = PROFILE_BY_SOURCE_TYPE[sourceType] ?? DEFAULT_PROFILE;
  const impact = IMPACT_BY_SEVERITY[severity] ?? 3;
  return {
    ...profile,
    impact,
    priority: Number(((impact * profile.uncertainty) / profile.cost).toFixed(3)),
    priority_band: impact * profile.uncertainty / profile.cost >= 6 ? 'high' : (impact * profile.uncertainty / profile.cost >= 3 ? 'medium' : 'low'),
  };
}

function addDays(iso, days) {
  return new Date(new Date(iso).getTime() + days * 86400000).toISOString();
}

function subjectForIssue(issue) {
  if (issue.type === 'term_conflict') return issue.key;
  return issue.key ?? issue.issue_id;
}

function relatedIdsForIssue(issue) {
  const refs = Array.isArray(issue.evidence_refs) ? issue.evidence_refs : [];
  return [...new Set([`issue:${issue.issue_id}`, ...refs])].sort();
}

/** 未关闭的缺口条目（gap_type 多样，统一进入待办）。 */
export function loadOpenGaps(workDir) {
  const data = readJson(path.join(workDir, 'state', 'gaps.json'), null);
  const gaps = Array.isArray(data?.gaps) ? data.gaps : [];
  return gaps.filter((gap) => {
    if (!gap || typeof gap !== 'object') return false;
    const status = String(gap.status ?? '').toLowerCase();
    return !status || !CLOSED_GAP_STATUSES.has(status);
  });
}

function gapQuestion(gap) {
  const pageId = gap.page_id ?? '未知页面';
  const target = gap.target ?? gap.attribute ?? gap.gap_id ?? '未知对象';
  switch (gap.gap_type) {
    case 'broken_link':
      return `页面 ${pageId} 链接到不存在的「${target}」，应修正到哪个页面？`;
    case 'coverage_gap':
      return `「${target}」缺少知识覆盖，是否需要补充资料？`;
    case 'entity_missing':
      return `实体「${target}」缺少页面，是否需要创建？`;
    case 'alias_missing':
      return `页面 ${pageId} 缺少常用别名「${target}」，是否需要补充？`;
    case 'cross_page_conflict':
      return `页面 ${pageId} 与其它页面在「${target}」上存在取值冲突，以哪个为准？`;
    case 'stale_content':
      return `页面 ${pageId} 的内容「${target}」可能过期，是否需要更新？`;
    default:
      return `缺口「${gap.gap_type ?? 'unknown'}」需要处理：${target}`;
  }
}

function buildIssueCandidate(issue, { cqQuestionMap }) {
  let question = '';
  switch (issue.type) {
    case 'uncovered_cq': {
      const cq = cqQuestionMap.get(issue.related_cq ?? issue.key);
      question = cq ?? `能力问题 ${issue.related_cq ?? issue.key} 的证据缺口如何补齐？`;
      break;
    }
    case 'disputed_claim':
      question = `事实 ${issue.key} 存在争议取值，应采信哪一条？`;
      break;
    case 'stale_claim':
      question = `事实 ${issue.key} 已被取代但仍被页面引用，应如何更新页面？`;
      break;
    case 'duplicate_claim':
      question = `逻辑键 ${issue.key} 存在多条生效事实，应如何合并？`;
      break;
    case 'term_conflict':
      question = `术语「${issue.key}」映射到多个实体，应以哪个为准？`;
      break;
    default:
      question = issue.detail;
  }
  const severity = issue.severity ?? 'medium';
  const scored = computePriority(severity, issue.type);
  return {
    source_type: issue.type,
    subject: subjectForIssue(issue),
    question,
    related_ids: relatedIdsForIssue(issue),
    severity,
    ...scored,
  };
}

function gapCandidate(gap) {
  const subject = `${gap.page_id ?? ''}\u0000${gap.target ?? gap.attribute ?? gap.gap_id ?? ''}`;
  const relatedIds = [
    ...(gap.gap_id ? [`gap:${gap.gap_id}`] : []),
    ...(gap.page_id ? [`page:${gap.page_id}`] : []),
  ].sort();
  const severity = String(gap.severity ?? 'medium');
  const scored = computePriority(severity, String(gap.gap_type ?? 'coverage_gap'));
  return {
    source_type: String(gap.gap_type ?? 'coverage_gap'),
    subject,
    question: gapQuestion(gap),
    related_ids: relatedIds,
    severity,
    ...scored,
  };
}

/**
 * 构建问题待办（只读计算）。健康诊断可在 options.health 传入以避免重复计算。
 */
export function buildQuestionBacklog(workDir, {
  spaceId = 'root',
  limit = 20,
  now = new Date().toISOString(),
  cooldown_days = 7,
  expiry_days = 30,
  env = process.env,
  health = null,
} = {}) {
  const healthReport = health ?? diagnoseKnowledgeHealth(workDir, { spaceId, now, env });
  const cqDoc = loadCompetencyQuestions(workDir);
  const cqQuestionMap = new Map((cqDoc.questions ?? []).map((cq) => [cq.cq_id, cq.question]));
  const raw = [];
  for (const issue of healthReport.issues ?? []) {
    if (!BACKLOG_ISSUE_TYPES.includes(issue.type)) continue;
    raw.push(buildIssueCandidate(issue, { cqQuestionMap }));
  }
  for (const gap of loadOpenGaps(workDir)) raw.push(gapCandidate(gap));

  // 1) 按 signature 去重：同 signature 只留 priority 最高的一条（同分按 subject 稳定决胜）。
  const suppressed = [];
  const deduped = new Map();
  for (const candidate of raw) {
    const signature = questionSignature(candidate.source_type, candidate.subject);
    const existing = deduped.get(signature);
    if (!existing) {
      deduped.set(signature, { ...candidate, signature });
      continue;
    }
    const keepExisting = existing.priority >= candidate.priority;
    const loser = keepExisting ? candidate : existing;
    if (!keepExisting) deduped.set(signature, { ...candidate, signature });
    suppressed.push({
      signature,
      source_type: loser.source_type,
      related_ids: loser.related_ids,
      reason: 'duplicate',
      detail: `同 signature 已保留优先级更高的候选（${keepExisting ? existing.priority : candidate.priority}）`,
    });
  }

  const state = loadBacklogState(workDir);
  const priorReport = readSmartnessView(workDir, QUESTION_BACKLOG_VIEW_NAME);
  const priorBySignature = new Map((priorReport?.questions ?? []).map((question) => [question.signature, question]));

  const active = [];
  for (const candidate of deduped.values()) {
    const ignored = state.ignored?.[candidate.signature];
    if (ignored) {
      suppressed.push({
        signature: candidate.signature,
        source_type: candidate.source_type,
        related_ids: candidate.related_ids,
        reason: 'ignored',
        detail: ignored.reason ?? null,
      });
      continue;
    }
    const cooldown = state.cooldowns?.[candidate.signature];
    const cooldownUntil = typeof cooldown === 'string' ? cooldown : cooldown?.until ?? null;
    if (cooldownUntil && new Date(cooldownUntil).getTime() > new Date(now).getTime()) {
      suppressed.push({
        signature: candidate.signature,
        source_type: candidate.source_type,
        related_ids: candidate.related_ids,
        reason: 'cooldown',
        detail: `冷却至 ${cooldownUntil}`,
      });
      continue;
    }
    const prior = priorBySignature.get(candidate.signature);
    const withinPriorWindow = prior?.expires_at && new Date(prior.expires_at).getTime() > new Date(now).getTime();
    const createdAt = withinPriorWindow ? prior.created_at : now;
    const expiresAt = withinPriorWindow ? prior.expires_at : addDays(now, expiry_days);
    const cooldownUntilIso = withinPriorWindow ? prior.cooldown_until : addDays(now, cooldown_days);
    const questionId = `QB_${candidate.signature.slice(0, 8)}`;
    active.push({
      question_id: questionId,
      source_type: candidate.source_type,
      related_ids: candidate.related_ids,
      question: candidate.question,
      priority: candidate.priority,
      priority_band: candidate.priority_band,
      severity: candidate.severity,
      signature: candidate.signature,
      impact: candidate.impact,
      uncertainty: candidate.uncertainty,
      reuse: candidate.reuse,
      cost: candidate.cost,
      created_at: createdAt,
      expires_at: expiresAt,
      cooldown_until: cooldownUntilIso,
      space_id: spaceId,
    });
  }

  // 2) 排序 + 配额。
  const sorted = active.sort((a, b) => (
    b.priority - a.priority || a.question_id.localeCompare(b.question_id)
  ));
  const questions = sorted.slice(0, Math.max(0, limit));
  for (const dropped of sorted.slice(Math.max(0, limit))) {
    suppressed.push({
      signature: dropped.signature,
      source_type: dropped.source_type,
      related_ids: dropped.related_ids,
      reason: 'quota',
      detail: `受配额 ${limit} 限制未进入本轮任务清单`,
    });
  }

  const summary = {
    candidates: raw.length,
    deduplicated: raw.length - deduped.size,
    questions: questions.length,
    suppressed: suppressed.length,
    ignored: suppressed.filter((item) => item.reason === 'ignored').length,
    cooldown: suppressed.filter((item) => item.reason === 'cooldown').length,
    quota: suppressed.filter((item) => item.reason === 'quota').length,
    duplicate: suppressed.filter((item) => item.reason === 'duplicate').length,
  };

  const limitations = [];
  if (!questions.length) limitations.push('本轮没有可追问的问题（可能已被忽略/冷却，或知识缺陷为空集）');
  if (summary.quota > 0) limitations.push(`受配额 ${limit} 限制，部分候选问题未列入清单`);

  const report = {
    schema_version: QUESTION_BACKLOG_SCHEMA_VERSION,
    status: questions.length ? 'complete' : 'empty',
    generated_at: now,
    source_digest: sourceDigest(workDir),
    space_id: spaceId,
    limit,
    cooldown_days,
    expiry_days,
    questions,
    suppressed,
    summary,
    limitations,
  };
  report.checksum = viewChecksum(report);
  return report;
}

/** 落盘 views/smartness/question-backlog.json。 */
export function writeQuestionBacklog(workDir, report) {
  const written = writeSmartnessView(workDir, QUESTION_BACKLOG_VIEW_NAME, report);
  return { report, ...written };
}

/** 读取已落盘的问题待办视图（缺失返回 null）。 */
export function readQuestionBacklog(workDir) {
  return readSmartnessView(workDir, QUESTION_BACKLOG_VIEW_NAME);
}
