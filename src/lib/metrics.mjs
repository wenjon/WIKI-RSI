import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { workPaths, readJson, writeJson } from './state.mjs';
import { normalizeKey } from './tokenize.mjs';

export function loadTruth(workDir, { verify = true } = {}) {
  const p = workPaths(workDir);
  const data = readJson(p.defects);
  if (!data || !Array.isArray(data.defects)) throw new Error('冻结真值文件缺失或格式错误');
  if (verify) {
    const actual = crypto.createHash('sha256').update(JSON.stringify(data.defects)).digest('hex');
    if (data.checksum !== `sha256:${actual}`) {
      throw new Error(`冻结真值校验和失败：期望 ${data.checksum}，实际 sha256:${actual}`);
    }
  }
  return data;
}

export function loadQueries(workDir) {
  return readJson(workPaths(workDir).queries, { queries: [] }).queries;
}

/**
 * G9：决策窗口采纳率与候选采纳率分开计算。
 * 口径：approve ÷ (approve + modify + reject)；ignore 单列、不进分母；无任何决策时返回 null，不用 0 冒充。
 * 决策来源：state/decision-window.json 的 items[*].decision.status（由 applyDecisionAction 写入）。
 */
export function computeDecisionAdoption(workDir) {
  const raw = readJson(workPaths(workDir).decisionWindow, null);
  const items = raw && typeof raw === 'object' && raw.items && typeof raw.items === 'object' ? raw.items : {};
  const counts = { approve: 0, modify: 0, reject: 0, ignore: 0 };
  for (const item of Object.values(items)) {
    const status = item?.decision?.status;
    if (status in counts) counts[status] += 1;
  }
  const denominator = counts.approve + counts.modify + counts.reject;
  return {
    decision_definition_version: '1.0.0',
    decision_adoption_rate: denominator ? Number((counts.approve / denominator).toFixed(3)) : null,
    decision_approved_count: counts.approve,
    decision_modify_count: counts.modify,
    decision_rejected_count: counts.reject,
    decision_ignored_count: counts.ignore,
    decision_denominator: denominator,
    decision_source: 'state/decision-window.json',
    decision_rate_includes_modify: false,
  };
}

function truthMatchesGap(truth, gap) {
  if (truth.gap_type !== gap.gap_type) return false;
  if (truth.gap_type === 'coverage_gap') {
    return normalizeKey(truth.query ?? '') === normalizeKey(gap.query ?? '');
  }
  return String(truth.page_id) === String(gap.page_id);
}

export function matchTruthToGaps(truth, gaps) {
  const used = new Set();
  const matched = [];
  const unmatchedTruth = [];
  for (const defect of truth.defects) {
    const index = gaps.findIndex((gap, i) => !used.has(i) && truthMatchesGap(defect, gap));
    if (index === -1) {
      unmatchedTruth.push(defect);
      continue;
    }
    used.add(index);
    matched.push({ defect, gap: gaps[index] });
  }
  const unmatchedGaps = gaps.filter((_, i) => !used.has(i));
  return { matched, unmatchedTruth, unmatchedGaps };
}

export function computeMetrics({ truth, gaps, candidates, reviews = [], queryEval, proposals = candidates, residualGaps = null }) {
  const { matched, unmatchedTruth, unmatchedGaps } = matchTruthToGaps(truth, gaps);
  const matchedGapIds = new Set(matched.map((m) => m.gap.gap_id));
  const matchedCandidates = proposals.filter((c) => matchedGapIds.has(c.gap_id));
  const fakeCandidates = proposals.filter((c) => !matchedGapIds.has(c.gap_id));
  const proposalByGap = new Map(proposals.map((c) => [c.gap_id, c]));
  const reviewByCandidate = new Map(reviews.map((r) => [r.candidate_id, r]));

  const approved = proposals.filter((c) =>
    c.status === 'approved' || c.status === 'applied' ||
    ['approve', 'modify'].includes(reviewByCandidate.get(c.candidate_id)?.verdict));
  const applied = proposals.filter((c) => c.status === 'applied');

  const staleDefects = truth.defects.filter((d) => d.gap_type === 'stale_content');
  const staleDetected = matched.filter((m) => m.defect.gap_type === 'stale_content');
  const staleMarked = staleDetected.filter(({ gap }) => {
    const candidate = proposalByGap.get(gap.gap_id);
    return candidate && applied.includes(candidate);
  });

  // “修复”只认终态复检里不再出现的真值缺口；标记过期但不改正文不算修复。
  const repaired = residualGaps
    ? matched.filter(({ gap }) => !residualGaps.some((residual) => truthMatchesGap({ ...gap, gap_type: gap.gap_type }, residual)))
    : [];

  const hitRate = queryEval?.totals?.hit_rate ?? 0;
  const citationCoverage = queryEval?.totals?.citation_coverage ?? 0;
  return {
    gap_recall: truth.defects.length ? Number((matched.length / truth.defects.length).toFixed(3)) : 0,
    gap_precision: proposals.length ? Number((matchedCandidates.length / proposals.length).toFixed(3)) : 0,
    proposal_count: proposals.length,
    matched_truth: matched.length,
    truth_total: truth.defects.length,
    false_positives: fakeCandidates.length,
    false_positive_types: fakeCandidates.map((c) => c.gap_type),
    // G9 口径拆分：候选采纳率是“被批准候选 ÷ 全部候选”，旧字段名保留为同值别名。
    candidate_adoption_rate: proposals.length ? Number((approved.length / proposals.length).toFixed(3)) : 0,
    adoption_rate: proposals.length ? Number((approved.length / proposals.length).toFixed(3)) : 0,
    candidate_approved_count: approved.length,
    candidate_definition_version: '1.0.0',
    approved_count: approved.length,
    applied_count: applied.length,
    rejected_count: proposals.filter((c) => c.status === 'rejected').length,
    pending_count: proposals.filter((c) => c.status === 'pending').length,
    stale_detected: staleDetected.length,
    stale_truth_total: staleDefects.length,
    stale_marked: staleMarked.length,
    repair_rate: truth.defects.length ? Number((repaired.length / truth.defects.length).toFixed(3)) : 0,
    repaired_count: repaired.length,
    resolved_truth: repaired.map((m) => m.defect.defect_id),
    uncovered_truth: unmatchedTruth.map((d) => d.defect_id),
    unmatched_gaps: unmatchedGaps.map((g) => ({ gap_id: g.gap_id, gap_type: g.gap_type, page_id: g.page_id, target: g.target })),
    query_hit_rate: hitRate,
    query_hits: queryEval?.totals?.hits ?? 0,
    query_total: queryEval?.totals?.queries ?? 0,
    citation_coverage: citationCoverage,
    coverage_gaps: queryEval?.totals?.coverage_gaps ?? 0,
  };
}

export function compareMetrics(baseline, final) {
  const keys = [
    'gap_recall', 'gap_precision', 'candidate_adoption_rate', 'stale_marked', 'stale_detected',
    'repair_rate', 'query_hit_rate', 'citation_coverage', 'coverage_gaps', 'pending_count', 'false_positives',
  ];
  const rows = {};
  for (const key of keys) {
    // 旧报告只含 adoption_rate 时按别名回退，避免升级后对比表空白。
    const beforeKey = key === 'candidate_adoption_rate' && !(key in baseline) && 'adoption_rate' in baseline
      ? 'adoption_rate' : key;
    const afterKey = key === 'candidate_adoption_rate' && !(key in final) && 'adoption_rate' in final
      ? 'adoption_rate' : key;
    if (!(beforeKey in baseline) || !(afterKey in final)) continue;
    const before = baseline[beforeKey];
    const after = final[afterKey];
    const delta = typeof before === 'number' && typeof after === 'number' ? Number((after - before).toFixed(3)) : null;
    rows[key] = { before, after, delta };
  }
  return {
    compared_at: new Date().toISOString(),
    rows,
    improved: keys.filter((k) => rows[k]?.delta > 0).length,
    regressed: keys.filter((k) => rows[k]?.delta < 0).length,
  };
}

const LABELS = {
  gap_recall: '缺口召回率',
  gap_precision: '缺口精确率',
  candidate_adoption_rate: '候选采纳率',
  stale_detected: '过期缺口检出数',
  stale_marked: '过期页面已标记数',
  repair_rate: '预埋缺陷修复率',
  query_hit_rate: '查询 Top-3 命中率',
  citation_coverage: '回答引用覆盖率',
  coverage_gaps: '未覆盖查询数',
  pending_count: '待人工审核候选数',
  false_positives: '非真值提案数',
};

const RATE_KEYS = new Set([
  'gap_recall', 'gap_precision', 'candidate_adoption_rate', 'repair_rate', 'query_hit_rate', 'citation_coverage',
]);

export function buildSummaryMarkdown({ baseline, final, compare, truthMeta = {} }) {
  const lines = [
    '# Wiki RSI v0.1 评测报告',
    '',
    `- 冻结真值：${truthMeta.truth_total ?? baseline.truth_total} 条（defects.json 校验和 ${truthMeta.checksum ?? '已校验'}）`,
    `- 查询集：${baseline.query_total} 条`,
    `- 基线快照：${truthMeta.baseline_commit ?? '见 reports/baseline.json'}`,
    `- 终态快照：${truthMeta.final_commit ?? '见 reports/final.json'}`,
    '',
    '| 指标 | 基线 | 终态 | 变化 |',
    '| --- | ---: | ---: | ---: |',
  ];
  for (const [key, row] of Object.entries(compare.rows)) {
    const isRate = RATE_KEYS.has(key);
    const before = typeof row.before === 'number' ? (isRate ? `${(row.before * 100).toFixed(1)}%` : String(row.before)) : row.before;
    const after = typeof row.after === 'number' ? (isRate ? `${(row.after * 100).toFixed(1)}%` : String(row.after)) : row.after;
    const delta = row.delta === null
      ? '—'
      : isRate
        ? `${row.delta > 0 ? '+' : ''}${(row.delta * 100).toFixed(1)}pp`
        : `${row.delta > 0 ? '+' : ''}${row.delta}`;
    lines.push(`| ${LABELS[key] ?? key} | ${before} | ${after} | ${delta} |`);
  }
  lines.push('', '## 口径说明', '');
  lines.push('- 缺口召回率 = 匹配真值数 / 冻结真值总数；缺口精确率 = 匹配真值的提案数 / 提案总数。');
  lines.push('- 提案清单之外的真实缺口会被记为误报；报告单列“非真值提案数”，避免用精确率掩盖漏检。');
  lines.push('- 过期感知：检出数与已标记数分开计数，便于区分“看见过期”和“处理过期”。');
  lines.push('- 查询命中率按 Top-3 页面是否包含期望页面计算；引用覆盖率按回答是否带来源文档计算。');
  lines.push('- 基线在冻结真值后、任何写入前运行；终态在本批次应用后运行。');
  lines.push('');
  return lines.join('\n');
}

export function writeReports(workDir, { baseline, final, compare, markdown }) {
  const p = workPaths(workDir);
  writeJson(path.join(p.reports, 'baseline.json'), baseline);
  writeJson(path.join(p.reports, 'final.json'), final);
  writeJson(path.join(p.reports, 'compare.json'), compare);
  fs.writeFileSync(path.join(p.reports, 'summary.md'), markdown, 'utf8');
  return p.reports;
}

export function loadReports(workDir) {
  const p = workPaths(workDir);
  return {
    baseline: readJson(path.join(p.reports, 'baseline.json')),
    final: readJson(path.join(p.reports, 'final.json')),
    compare: readJson(path.join(p.reports, 'compare.json')),
    summary: fs.existsSync(path.join(p.reports, 'summary.md'))
      ? fs.readFileSync(path.join(p.reports, 'summary.md'), 'utf8')
      : null,
  };
}
