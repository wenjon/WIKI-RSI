/**
 * A2 阶段「智能成长最小版」D8：智能成长记分卡。
 *
 * 六维度：capability_coverage / grounding / retrieval / task_success /
 * questioning / learning。每维度给出 status（complete|insufficient_data）
 * 与 sample_size；样本不足必须显式 insufficient_data，不得用 0 冒充完整。
 * 不输出任何单一综合分。输出视图：views/smartness/scorecard.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJson, workPaths } from './state.mjs';
import { loadClaims } from './claims.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, evaluateQueries } from './query.mjs';
import {
  coverageMatrix,
  readSmartnessView,
  sourceDigest,
  viewChecksum,
  writeSmartnessView,
} from './competency.mjs';

export const SCORECARD_SCHEMA_VERSION = 'wiki-rsi-smartness-scorecard/1';
export const SCORECARD_VIEW_NAME = 'scorecard';
export const SCORECARD_DIMENSIONS = [
  'capability_coverage',
  'grounding',
  'retrieval',
  'task_success',
  'questioning',
  'learning',
];

const CLOSED_GAP_STATUSES = new Set(['closed', 'fixed', 'resolved', 'ignored']);

function claimState(claim) {
  return String(claim?.state ?? claim?.status ?? '').trim();
}

function readGaps(workDir) {
  const data = readJson(path.join(workDir, 'state', 'gaps.json'), null);
  return Array.isArray(data?.gaps) ? data.gaps : [];
}

function openGaps(gaps) {
  return gaps.filter((gap) => {
    const status = String(gap?.status ?? '').toLowerCase();
    return !status || !CLOSED_GAP_STATUSES.has(status);
  });
}

function sandboxEvalReportPath(workDir) {
  return path.join(workDir, 'eval', 'reports', 'sandbox', 'latest.json');
}

function realEvalReportPath(workDir) {
  return path.join(workDir, 'eval', 'reports', 'real', 'latest.json');
}

function coverageDimension(workDir, { spaceId, now }) {
  const coverage = coverageMatrix(workDir, { spaceId, now });
  const summary = coverage.summary;
  return {
    status: summary.total > 0 ? 'complete' : 'insufficient_data',
    capability_coverage: summary.coverage_rate,
    uncovered_cq: summary.missing,
    partial_cq: summary.partial,
    sample_size: summary.total,
    source: 'views/smartness/competency.json',
    reason: summary.total > 0 ? null : '问题库为空或当前空间没有 CQ，无法计算能力覆盖',
  };
}

function groundingDimension(workDir) {
  const claims = (() => {
    try {
      return loadClaims(workDir).claims ?? [];
    } catch {
      return [];
    }
  })();
  const gaps = readGaps(workDir);
  const disputedClaims = claims.filter((claim) => claimState(claim) === 'disputed').length;
  const staleClaims = claims.filter((claim) => ['superseded', 'invalidated'].includes(claimState(claim))).length;
  const brokenLinks = gaps.filter((gap) => gap?.gap_type === 'broken_link').length;
  const sampleSize = claims.length;
  return {
    status: sampleSize > 0 ? 'complete' : 'insufficient_data',
    disputed_claims: disputedClaims,
    stale_claims: staleClaims,
    broken_links: brokenLinks,
    sample_size: sampleSize,
    source: 'claims/claims.json + state/gaps.json',
    reason: sampleSize > 0 ? null : '事实账本为空，落地质量维度没有可统计的 Claim 样本',
  };
}

function retrievalDimension(workDir, { now }) {
  const sandboxReport = readJson(sandboxEvalReportPath(workDir), null);
  if (sandboxReport?.queries && typeof sandboxReport.queries.total === 'number') {
    const total = sandboxReport.queries.total;
    return {
      status: total > 0 ? 'complete' : 'insufficient_data',
      hit_rate: sandboxReport.queries.hit_rate ?? null,
      top3_recall: null,
      coverage_gap_rate: total > 0
        ? Number(((sandboxReport.queries.coverage_gaps ?? 0) / total).toFixed(3))
        : null,
      sample_size: total,
      source: 'eval/reports/sandbox/latest.json',
      reason: total > 0 ? null : '沙箱评测查询样本为 0，检索维度样本不足',
    };
  }

  const queriesData = readJson(workPaths(workDir).queries, null);
  const queries = Array.isArray(queriesData?.queries) ? queriesData.queries : [];
  if (!queries.length) {
    return {
      status: 'insufficient_data',
      hit_rate: null,
      top3_recall: null,
      coverage_gap_rate: null,
      sample_size: 0,
      source: 'eval/queries.json',
      reason: '没有评测查询，检索维度样本不足',
    };
  }
  try {
    const store = loadStore(workDir);
    const glossary = loadGlossary(workDir);
    const index = buildSearchIndex(store);
    const evaluated = evaluateQueries(store, glossary, index, queries);
    const totals = evaluated.totals;
    return {
      status: 'complete',
      hit_rate: totals.hit_rate,
      top3_recall: null,
      coverage_gap_rate: totals.queries > 0
        ? Number((totals.coverage_gaps / totals.queries).toFixed(3))
        : null,
      sample_size: totals.queries,
      source: 'eval/queries.json',
      reason: null,
    };
  } catch (error) {
    return {
      status: 'insufficient_data',
      hit_rate: null,
      top3_recall: null,
      coverage_gap_rate: null,
      sample_size: queries.length,
      source: 'eval/queries.json',
      reason: `检索评测无法运行：${error.message}`,
    };
  }
}

function taskSuccessDimension(workDir) {
  const realReport = readJson(realEvalReportPath(workDir), null);
  const selection = realReport?.selection_tasks;
  if (selection?.status === 'complete' && typeof selection.evidence_presence === 'number') {
    return {
      status: 'complete',
      evidence_presence: selection.evidence_presence,
      expert_consistency: selection.expert_consistency ?? null,
      sample_size: Array.isArray(selection.tasks) ? selection.tasks.length : 0,
      source: 'eval/reports/real/latest.json',
      reason: null,
    };
  }
  return {
    status: 'insufficient_data',
    evidence_presence: null,
    expert_consistency: null,
    sample_size: 0,
    source: 'eval/reports/real/latest.json（缺失）',
    reason: '真实选型任务尚未冻结或尚未提供系统输出，任务成功率样本不足',
  };
}

function questioningDimension(workDir) {
  const backlog = readSmartnessView(workDir, 'question-backlog');
  if (!backlog) {
    return {
      status: 'insufficient_data',
      backlog_count: 0,
      adopted_rate: null,
      sample_size: 0,
      source: 'views/smartness/question-backlog.json（缺失）',
      reason: '尚未生成问题待办（先运行 smartness diagnose）',
    };
  }
  return {
    status: 'complete',
    backlog_count: Array.isArray(backlog.questions) ? backlog.questions.length : 0,
    adopted_rate: null,
    sample_size: Array.isArray(backlog.questions) ? backlog.questions.length : 0,
    source: 'views/smartness/question-backlog.json',
    reason: null,
  };
}

function learningDimension() {
  return {
    status: 'insufficient_data',
    retained_rate: null,
    sample_size: 0,
    source: 'none',
    reason: '尚未接入学习回放与采纳数据，学习维度暂无法计算',
  };
}

/**
 * 构建智能成长记分卡（只读计算，不写盘）。
 */
export function buildSmartnessScorecard(workDir, {
  spaceId = 'root',
  now = new Date().toISOString(),
} = {}) {
  const dimensions = {
    capability_coverage: coverageDimension(workDir, { spaceId, now }),
    grounding: groundingDimension(workDir),
    retrieval: retrievalDimension(workDir, { now }),
    task_success: taskSuccessDimension(workDir),
    questioning: questioningDimension(workDir),
    learning: learningDimension(),
  };

  const limitations = [];
  for (const name of SCORECARD_DIMENSIONS) {
    const dimension = dimensions[name];
    if (dimension.status === 'insufficient_data' && dimension.reason) {
      limitations.push(`${name}：${dimension.reason}`);
    }
  }
  limitations.push('本记分卡只逐维度披露状态与样本量，不提供任何综合分，避免用单一数字掩盖样本不足');

  const report = {
    schema_version: SCORECARD_SCHEMA_VERSION,
    generated_at: now,
    source_digest: sourceDigest(workDir),
    space_id: spaceId,
    dimensions,
    limitations,
  };
  report.checksum = viewChecksum(report);
  return report;
}

/** 落盘 views/smartness/scorecard.json。 */
export function writeSmartnessScorecard(workDir, report) {
  const written = writeSmartnessView(workDir, SCORECARD_VIEW_NAME, report);
  return { report, ...written };
}

/** 读取已落盘的记分卡（缺失返回 null）。 */
export function readSmartnessScorecard(workDir) {
  return readSmartnessView(workDir, SCORECARD_VIEW_NAME);
}

/** 记分卡视图是否已存在于磁盘（仅供 CLI 显示）。 */
export function scorecardExists(workDir) {
  return fs.existsSync(path.join(workDir, 'views', 'smartness', 'scorecard.json'));
}
