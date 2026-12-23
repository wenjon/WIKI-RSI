/**
 * A2 阶段「智能成长最小版」D6：知识健康诊断、知识债排序与系统降级分离。
 *
 * 九类缺陷全部确定性检出、只读推演；不写 wiki/claims/raw。
 * 输出视图：views/smartness/health.json（checksum 不含 generated_at）。
 * 系统降级（system_degradation:true）单列，不进入知识债排序。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './state.mjs';
import { loadClaims } from './claims.mjs';
import { resolveLlmConfig } from './llm-provider.mjs';
import { loadConnectorsConfig } from './connectors.mjs';
import {
  ANSWER_GRADES,
  COMPETENCY_SPLITS,
  EVIDENCE_PREFIXES,
  INTENT_CLASSES,
  PRIORITIES,
  QUESTION_SOURCES,
  gradeQuestion,
  loadCompetencyQuestions,
  loadEvidenceContext,
  normalizeTerm,
  readSmartnessView,
  sha256Hex,
  sourceDigest,
  viewChecksum,
  writeSmartnessView,
} from './competency.mjs';

export const HEALTH_SCHEMA_VERSION = 'wiki-rsi-knowledge-health/1';
export const HEALTH_VIEW_NAME = 'health';
export const SYSTEM_DEGRADATION_TYPE = 'system_degradation';

/** D6 九类知识缺陷（顺序固定，用于 summary.types 稳定输出）。 */
export const HEALTH_ISSUE_TYPES = [
  'uncovered_cq',
  'single_source_claim',
  'disputed_claim',
  'stale_claim',
  'orphan_page',
  'duplicate_claim',
  'term_conflict',
  'oversized_page',
  'broken_link',
];

const SEVERITY_BY_TYPE = {
  uncovered_cq: 'high',
  single_source_claim: 'medium',
  disputed_claim: 'high',
  stale_claim: 'high',
  orphan_page: 'low',
  duplicate_claim: 'high',
  term_conflict: 'medium',
  oversized_page: 'low',
  broken_link: 'high',
};

/** 三层评分画像：impact/urgency/cost 均取 1–5 的确定性常量。 */
const PROFILE_BY_TYPE = {
  uncovered_cq: { impact: 4, urgency: 4, cost: 3 },
  single_source_claim: { impact: 3, urgency: 2, cost: 2 },
  disputed_claim: { impact: 4, urgency: 4, cost: 3 },
  stale_claim: { impact: 4, urgency: 3, cost: 3 },
  orphan_page: { impact: 2, urgency: 1, cost: 2 },
  duplicate_claim: { impact: 3, urgency: 3, cost: 4 },
  term_conflict: { impact: 3, urgency: 2, cost: 2 },
  oversized_page: { impact: 1, urgency: 2, cost: 2 },
  broken_link: { impact: 3, urgency: 3, cost: 2 },
};

const SUGGESTED_ACTIONS = {
  uncovered_cq: '补齐能力问题所需证据：补充页面、事实或术语条目，然后在覆盖矩阵复核',
  single_source_claim: '为事实补充第二来源（原始文档或台架记录），再走候选 → 门禁 → 审核',
  disputed_claim: '进入候选与审核流程裁决冲突取值，保留裁决理由',
  stale_claim: '更新仍引用旧值的页面正文与受管事实区块',
  orphan_page: '补充与相邻页面的链接，或在 index 中挂载',
  duplicate_claim: '合并同逻辑键的多条生效事实，保留权威来源',
  term_conflict: '统一术语映射，在术语索引中指定唯一权威实体',
  oversized_page: '拆分过长页面为多个可维护页面，并保留链接',
  broken_link: '修复失效链接指向，或创建缺失页面',
};

const CLOSED_GAP_STATUSES = new Set(['closed', 'fixed', 'resolved', 'ignored']);

/** 由缺陷类型 + 稳定 key 生成确定性 issue_id。 */
export function knowledgeIssueId(type, key) {
  return `KH_${sha256Hex(`${type}\u0000${key}`).slice(0, 10)}`;
}

function priorityScore(profile) {
  return Number(((profile.impact * profile.urgency) / profile.cost).toFixed(3));
}

function makeIssue({
  type,
  key,
  detail,
  evidenceRefs = [],
  relatedCq = null,
  suggestedAction = null,
}) {
  const severity = SEVERITY_BY_TYPE[type];
  const profile = PROFILE_BY_TYPE[type];
  return {
    issue_id: knowledgeIssueId(type, key),
    type,
    severity,
    key,
    detail,
    evidence_refs: [...new Set(evidenceRefs)].sort(),
    suggested_action: suggestedAction ?? SUGGESTED_ACTIONS[type],
    related_cq: relatedCq,
    impact: profile.impact,
    urgency: profile.urgency,
    cost: profile.cost,
    priority_score: priorityScore(profile),
    system_degradation: false,
  };
}

function formatClaimValue(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function claimState(claim) {
  return String(claim?.state ?? claim?.status ?? '').trim();
}

function claimSources(claim) {
  return Array.isArray(claim?.sources) ? claim.sources : [];
}

/** 页面是否仍引用某条已被取代/失效的事实：属性同名，或正文同时出现键与值。 */
function pageReferencesClaim(page, claim) {
  if (!page || page.status !== 'active') return false;
  if (Array.isArray(page.attributes) && page.attributes.some((attr) => attr?.key === claim.key)) {
    return true;
  }
  const value = formatClaimValue(claim.value);
  if (!value) return false;
  const body = String(page.body ?? '');
  return body.includes(claim.key) && body.includes(value);
}

function detectTermConflicts(glossary) {
  const byTerm = new Map();
  if (!glossary) return [];
  for (const entity of glossary.entities.values()) {
    const surfaces = [entity.id, entity.title, ...(entity.surface_forms ?? [])];
    const seen = new Set();
    for (const surface of surfaces) {
      const normalized = normalizeTerm(surface);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      if (!byTerm.has(normalized)) byTerm.set(normalized, new Set());
      byTerm.get(normalized).add(entity.id);
    }
  }
  const conflicts = [];
  for (const [term, ids] of byTerm.entries()) {
    if (ids.size <= 1) continue;
    const entities = [...ids].sort();
    conflicts.push(makeIssue({
      type: 'term_conflict',
      key: term,
      detail: `术语「${term}」同时映射到 ${entities.length} 个实体：${entities.join('、')}`,
      evidenceRefs: entities.map((id) => `entity:${id}`),
    }));
  }
  return conflicts.sort((a, b) => a.key.localeCompare(b.key));
}

function readGaps(workDir) {
  const file = path.join(workDir, 'state', 'gaps.json');
  const data = readJson(file, null);
  return Array.isArray(data?.gaps) ? data.gaps : [];
}

function detectGapIssues(gaps) {
  const issues = [];
  for (const gap of gaps) {
    if (!gap || typeof gap !== 'object') continue;
    if (String(gap.status ?? '').toLowerCase() && CLOSED_GAP_STATUSES.has(String(gap.status).toLowerCase())) continue;
    if (gap.gap_type !== 'broken_link') continue;
    const key = String(gap.gap_id ?? `${gap.page_id}:${gap.target}`);
    issues.push(makeIssue({
      type: 'broken_link',
      key,
      detail: `页面 ${gap.page_id ?? '未知'} 链接到不存在的「${gap.target ?? '未知'}」`,
      evidenceRefs: [
        ...(gap.page_id ? [`page:${gap.page_id}`] : []),
        `gap:${key}`,
      ],
    }));
  }
  return issues;
}

/** 系统降级项：真实语料未接入、LLM 未配置、外部连接器关闭。 */
export function detectSystemDegradation(workDir, { env = process.env } = {}) {
  const items = [];
  const push = ({ code, severity, detail }) => {
    items.push({
      issue_id: `KH_${sha256Hex(`${SYSTEM_DEGRADATION_TYPE}\u0000${code}`).slice(0, 10)}`,
      type: SYSTEM_DEGRADATION_TYPE,
      code,
      severity,
      detail,
      evidence_refs: [],
      suggested_action: '按运维手册补齐配置后重新运行智能成长诊断',
      system_degradation: true,
    });
  };

  const realReportPath = path.join(workDir, 'eval', 'reports', 'real', 'latest.json');
  if (!fs.existsSync(realReportPath)) {
    push({
      code: 'real_corpus_unavailable',
      severity: 'high',
      detail: '真实语料未接入（eval/reports/real 不存在），覆盖与检索维度仅有沙箱基线',
    });
  } else {
    const realReport = readJson(realReportPath, null);
    if (realReport?.degradation_level === 'L3') {
      push({
        code: 'real_corpus_degraded',
        severity: 'high',
        detail: '真实语料评测处于 L3 降级（语料或查询缺失），不能作为能力基线',
      });
    }
  }

  const llm = resolveLlmConfig({ env });
  if (!llm.configured) {
    push({
      code: 'llm_not_configured',
      severity: 'medium',
      detail: llm.unavailableReason ?? 'LLM 未配置，智能抽取与语义增强不可用',
    });
  }

  let connectors = { sources: [] };
  try {
    connectors = loadConnectorsConfig(workDir);
  } catch {
    connectors = { sources: [] };
  }
  const enabledSources = (connectors.sources ?? []).filter((source) => source?.enabled !== false);
  if (!enabledSources.length) {
    push({
      code: 'external_connector_disabled',
      severity: 'medium',
      detail: '外部连接器未启用（无启用中的 url/local/ima 文档源），外部知识不会自动汇入',
    });
  }

  return items.sort((a, b) => a.code.localeCompare(b.code));
}

/** 知识债排序：priority_score 降序，issue_id 升序；返回带 rank 的列表。 */
export function rankKnowledgeDebt(issues) {
  const sorted = [...issues].sort((a, b) => (
    b.priority_score - a.priority_score || a.issue_id.localeCompare(b.issue_id)
  ));
  return sorted.map((issue, index) => ({
    issue_id: issue.issue_id,
    type: issue.type,
    severity: issue.severity,
    priority_score: issue.priority_score,
    rank: index + 1,
  }));
}

/**
 * 知识健康诊断（只读）。返回报告对象，不写盘；由 writeHealthReport 落盘。
 */
export function diagnoseKnowledgeHealth(workDir, {
  spaceId = 'root',
  now = new Date().toISOString(),
  env = process.env,
  includeSystemDegradation = true,
  competencyQuestions = null,
} = {}) {
  const ctx = loadEvidenceContext(workDir);
  const store = ctx.store;
  const claims = ctx.claims;
  const glossary = ctx.glossary;
  const limitations = [];

  if (!store) limitations.push('未找到 wiki 页面，页面类缺陷（孤立页/超长页）无法评估');
  if (!claims.length) limitations.push('事实账本为空，事实类缺陷（单来源/争议/过期/重复）无样本');

  const issues = [];

  // 1) uncovered_cq：覆盖矩阵判定为 missing 的能力问题。
  const cqDoc = competencyQuestions ?? loadCompetencyQuestions(workDir);
  const allQuestions = Array.isArray(cqDoc) ? cqDoc : (cqDoc.questions ?? []);
  const cqQuestions = allQuestions.filter((question) => question.space_id === spaceId || spaceId === null);
  for (const question of cqQuestions) {
    const grade = gradeQuestion(question, ctx);
    if (grade.answer_grade !== 'missing') continue;
    issues.push(makeIssue({
      type: 'uncovered_cq',
      key: question.cq_id,
      detail: `能力问题「${question.question}」的证据全部缺失（${question.required_evidence.length} 个引用）`,
      evidenceRefs: question.required_evidence.map(String),
      relatedCq: question.cq_id,
    }));
  }

  // 2) single_source_claim / 3) disputed_claim / 4) stale_claim / 6) duplicate_claim
  const activePages = store ? store.contentPages.filter((page) => page.status === 'active') : [];
  const activeByLogicalKey = new Map();
  for (const claim of claims) {
    const state = claimState(claim);
    if (state === 'active') {
      const refs = new Set(claimSources(claim).map((source) => `${source.doc_id}@${source.version}`));
      if (refs.size < 2) {
        issues.push(makeIssue({
          type: 'single_source_claim',
          key: claim.claim_id,
          detail: `事实 ${claim.logical_key} 仅有 ${refs.size} 个来源，证据支撑不足`,
          evidenceRefs: [`claim:${claim.claim_id}`],
        }));
      }
      const list = activeByLogicalKey.get(claim.logical_key) ?? [];
      list.push(claim);
      activeByLogicalKey.set(claim.logical_key, list);
    } else if (state === 'disputed') {
      issues.push(makeIssue({
        type: 'disputed_claim',
        key: claim.claim_id,
        detail: `事实 ${claim.logical_key} 处于争议状态，取值 ${formatClaimValue(claim.value)} 待裁决`,
        evidenceRefs: [`claim:${claim.claim_id}`],
      }));
    } else if (state === 'superseded' || state === 'invalidated') {
      const referencing = activePages.filter((page) => pageReferencesClaim(page, claim));
      if (!referencing.length) continue;
      issues.push(makeIssue({
        type: 'stale_claim',
        key: claim.claim_id,
        detail: `已${state === 'superseded' ? '被取代' : '失效'}的事实 ${claim.logical_key} 仍被 ${referencing.length} 个生效页面引用`,
        evidenceRefs: [`claim:${claim.claim_id}`, ...referencing.map((page) => `page:${page.id}`)],
      }));
    }
  }
  for (const [logicalKey, list] of activeByLogicalKey.entries()) {
    if (list.length <= 1) continue;
    issues.push(makeIssue({
      type: 'duplicate_claim',
      key: logicalKey,
      detail: `同一逻辑键 ${logicalKey} 存在 ${list.length} 条生效事实`,
      evidenceRefs: list.map((claim) => `claim:${claim.claim_id}`),
    }));
  }

  // 5) orphan_page / 8) oversized_page
  const claimEntities = new Set(claims.map((claim) => claim.entity));
  for (const page of store ? store.contentPages : []) {
    const hasOutbound = Array.isArray(page.links) && page.links.length > 0;
    const hasInbound = (store.backlinks.get(page.id)?.size ?? 0) > 0;
    if (!hasOutbound && !hasInbound && !claimEntities.has(page.id)) {
      issues.push(makeIssue({
        type: 'orphan_page',
        key: page.id,
        detail: `页面 ${page.title}（${page.id}）既无出链/入链，也没有事实引用`,
        evidenceRefs: [`page:${page.id}`],
      }));
    }
    const bodyLength = String(page.body ?? '').length;
    if (bodyLength > 4000) {
      issues.push(makeIssue({
        type: 'oversized_page',
        key: page.id,
        detail: `页面 ${page.title}（${page.id}）正文 ${bodyLength} 字符，超过 4000 字符维护上限`,
        evidenceRefs: [`page:${page.id}`],
      }));
    }
  }

  // 7) term_conflict：同一归一化别名映射到多个 glossary 实体。
  issues.push(...detectTermConflicts(glossary));

  // 9) broken_link：state/gaps.json 中的失效链接缺口。
  issues.push(...detectGapIssues(readGaps(workDir)));

  const sortedIssues = [...issues].sort((a, b) => (
    b.priority_score - a.priority_score || a.issue_id.localeCompare(b.issue_id)
  ));
  const debt = rankKnowledgeDebt(sortedIssues);
  const systemDegradation = includeSystemDegradation ? detectSystemDegradation(workDir, { env }) : [];

  const types = {};
  for (const type of HEALTH_ISSUE_TYPES) types[type] = 0;
  for (const issue of sortedIssues) types[issue.type] += 1;
  const severity = { high: 0, medium: 0, low: 0 };
  for (const issue of sortedIssues) severity[issue.severity] += 1;

  if (systemDegradation.length) {
    for (const item of systemDegradation) limitations.push(`系统降级（不计入知识债）：${item.detail}`);
  }
  if (!sortedIssues.length) limitations.push('未检出知识缺陷；若样本为空，该结论不具统计意义');

  const report = {
    schema_version: HEALTH_SCHEMA_VERSION,
    generated_at: now,
    source_digest: sourceDigest(workDir),
    space_id: spaceId,
    issues: sortedIssues,
    debt,
    system_degradation: systemDegradation,
    summary: {
      types,
      severity,
      total: sortedIssues.length,
    },
    limitations,
  };
  report.checksum = viewChecksum(report);
  return report;
}

/** 落盘 views/smartness/health.json。 */
export function writeHealthReport(workDir, report) {
  const written = writeSmartnessView(workDir, HEALTH_VIEW_NAME, report);
  return { report, ...written };
}

/** 读取已落盘的健康视图（缺失返回 null）。 */
export function readHealthReport(workDir) {
  return readSmartnessView(workDir, HEALTH_VIEW_NAME);
}

/** 供其他模块复用的常量导出（避免重复硬编码）。 */
export const HEALTH_SCHEMA_CONSTANTS = {
  schema_version: HEALTH_SCHEMA_VERSION,
  issue_types: HEALTH_ISSUE_TYPES,
  system_degradation_type: SYSTEM_DEGRADATION_TYPE,
  intent_classes: INTENT_CLASSES,
  answer_grades: ANSWER_GRADES,
  priorities: PRIORITIES,
  splits: COMPETENCY_SPLITS,
  sources: QUESTION_SOURCES,
  evidence_prefixes: EVIDENCE_PREFIXES,
};
