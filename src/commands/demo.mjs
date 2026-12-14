import { ensureWork, DEFAULT_WORK, writeJson, appendEvent, readJson, workPaths } from '../lib/state.mjs';
import { loadStore } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../lib/query.mjs';
import { detectAll, gapTypeCounts } from '../lib/detectors.mjs';
import { buildCandidates, saveGaps, saveCandidates, readCandidates } from '../lib/candidates.mjs';
import { gateCandidates, summarizeGates } from '../lib/gates.mjs';
import { autoReview, readReviews } from '../lib/review.mjs';
import { readBatches } from '../lib/pageops.mjs';
import { applyWithRegressionGate } from '../lib/regression.mjs';
import { loadTruth, loadQueries, computeMetrics, compareMetrics, writeReports, buildSummaryMarkdown } from '../lib/metrics.mjs';
import { head } from '../lib/git.mjs';
import { parseArgs, printTable } from '../lib/cli.mjs';
import path from 'node:path';

const { flags } = parseArgs();
const workDir = path.resolve(flags.work ?? DEFAULT_WORK);

function stage(title) {
  console.log(`\n=== ${title} ===`);
}

function loadContext() {
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const index = buildSearchIndex(store);
  return { store, glossary, index };
}

function runEval(store, glossary, index, queries) {
  return evaluateQueries(store, glossary, index, queries);
}

ensureWork(workDir, { reset: true });
const p = workPaths(workDir);
const truth = loadTruth(workDir);
const queries = loadQueries(workDir);
const baselineCommit = head(workDir);
appendEvent(workDir, { type: 'freeze', commit: baselineCommit, truth_total: truth.defects.length });

stage('1. 冻结沙箱与基线');
console.log(`工作区: ${workDir}`);
console.log(`基线提交: ${baselineCommit}`);
console.log(`冻结真值: ${truth.defects.length} 条（校验和通过）`);
console.log(`评测查询: ${queries.length} 条`);

const before = loadContext();
const baselineEval = runEval(before.store, before.glossary, before.index, queries);
appendEvent(workDir, { type: 'eval', phase: 'baseline', totals: baselineEval.totals });
console.log(`页面: ${before.store.contentPages.length} 个；查询命中: ${baselineEval.totals.hits}/${baselineEval.totals.queries}；未覆盖查询: ${baselineEval.totals.coverage_gaps}`);

stage('2. 六类缺口检测');
const gaps = detectAll(before.store, before.glossary, baselineEval);
saveGaps(workDir, gaps);
appendEvent(workDir, { type: 'detect', gap_count: gaps.length, counts: gapTypeCounts(gaps) });
printTable(
  Object.entries(gapTypeCounts(gaps)).map(([type, count]) => ({ type, count })),
  [{ label: '缺口类型', get: (r) => r.type }, { label: '数量', get: (r) => r.count }],
);
console.log(`共 ${gaps.length} 条缺口，其中非真值提醒 ${gaps.filter((g) => g.gap_type === 'stale_content' && g.stale_kind === 'future_version').length} 条。`);

stage('3. 生成属性级候选与确定性门禁');
const candidates = buildCandidates(gaps, before.store, before.glossary);
saveCandidates(workDir, candidates);
const gates = gateCandidates(candidates, { store: before.store, glossary: before.glossary });
for (let i = 0; i < candidates.length; i++) candidates[i].gate = gates[i];
saveCandidates(workDir, candidates);
const gateSummary = summarizeGates(gates);
appendEvent(workDir, { type: 'propose', candidate_count: candidates.length, gates: gateSummary });
console.log(`候选: ${candidates.length} 条；门禁通过: ${gateSummary.passed}；拦截: ${gateSummary.failed}`);

const baselineMetrics = computeMetrics({
  truth, gaps, candidates, reviews: [], queryEval: baselineEval,
});

stage('4. 三态审核（演示策略：低/中风险自动通过，高风险留人工）');
const decisions = autoReview(workDir, candidates);
console.log(`自动决策: ${decisions.length} 条（通过 ${decisions.filter((d) => d.verdict === 'approve').length}，驳回 ${decisions.filter((d) => d.verdict === 'reject').length}）`);
const pending = readCandidates(workDir).filter((c) => c.status === 'pending');
console.log(`待人工审核: ${pending.length} 条（${pending.map((c) => `${c.candidate_id}:${c.gap_type}`).join('，')}）`);
appendEvent(workDir, { type: 'review', decided: decisions.length, pending: pending.length });

stage('5. 应用批次与 Git 留痕');
let batch = null;
try {
  batch = applyWithRegressionGate(workDir, { reviewer: 'auto-demo', referenceMetrics: baselineMetrics });
  const regression = batch.regression?.checked
    ? `；回归预检: 通过（${batch.regression.metrics.map((m) => `${m.name} ${m.before}→${m.after}`).join('，')}）`
    : '；回归预检: 未启用';
  console.log(`批次: ${batch.batch_id}；Git 提交: ${batch.commit}；变更页面: ${batch.changed_pages.join(', ')}${regression}`);
} catch (error) {
  console.error(`应用失败：${error.message}`);
  process.exitCode = 1;
}

const finalCommit = head(workDir);

stage('6. 终态评测与前后对比');
const after = loadContext();
const finalEval = runEval(after.store, after.glossary, after.index, queries);
appendEvent(workDir, { type: 'eval', phase: 'final', totals: finalEval.totals });
const finalCandidates = readCandidates(workDir);
const reviews = readReviews(workDir);
const residual = detectAll(after.store, after.glossary, finalEval);
const finalMetrics = computeMetrics({
  truth, gaps, candidates: finalCandidates, reviews, queryEval: finalEval, residualGaps: residual,
});
saveGaps(workDir, gaps);
writeJson(path.join(p.state, 'gaps-final.json'), { generated_at: new Date().toISOString(), gaps: residual });

const baselineReport = {
  ...baselineMetrics,
  phase: 'baseline', commit: baselineCommit, generated_at: new Date().toISOString(),
  truth_checksum: truth.checksum, query_eval: baselineEval.results,
};
const finalReport = {
  ...finalMetrics,
  phase: 'final', commit: finalCommit, generated_at: new Date().toISOString(),
  truth_checksum: truth.checksum, query_eval: finalEval.results,
};

const compare = compareMetrics(baselineMetrics, finalMetrics);
const markdown = buildSummaryMarkdown({
  baseline: baselineMetrics,
  final: finalMetrics,
  compare,
  truthMeta: {
    truth_total: truth.defects.length,
    checksum: truth.checksum,
    baseline_commit: baselineCommit,
    final_commit: finalCommit,
  },
});
writeReports(workDir, { baseline: baselineReport, final: finalReport, compare, markdown });
appendEvent(workDir, { type: 'report', compare: compare.rows });

console.log(`终态页面: ${after.store.contentPages.length} 个；查询命中: ${finalEval.totals.hits}/${finalEval.totals.queries}`);
console.log(`残差缺口: ${residual.length} 条（其中待人工 ${readCandidates(workDir).filter((c) => c.status === 'pending').length} 条）`);
printTable(
  Object.entries(compare.rows).map(([key, row]) => ({ key, before: row.before, after: row.after, delta: row.delta })),
  [
    { label: '指标', get: (r) => r.key },
    { label: '基线', get: (r) => r.before },
    { label: '终态', get: (r) => r.after },
    { label: '变化', get: (r) => (r.delta === null ? '—' : r.delta) },
  ],
);

const batches = readBatches(workDir);
const summary = {
  generated_at: new Date().toISOString(),
  work_dir: workDir,
  baseline_commit: baselineCommit,
  final_commit: finalCommit,
  pages_before: before.store.contentPages.length,
  pages_after: after.store.contentPages.length,
  gaps_total: gaps.length,
  gap_counts: gapTypeCounts(gaps),
  candidates_total: candidates.length,
  gate_summary: gateSummary,
  pending_candidates: readCandidates(workDir).filter((c) => c.status === 'pending').map((c) => ({
    candidate_id: c.candidate_id, gap_type: c.gap_type, page_id: c.page_id, summary: c.summary, risk: c.risk, confidence: c.confidence,
  })),
  batches,
  metrics: { baseline: baselineMetrics, final: finalMetrics, compare },
  truth: { total: truth.defects.length, checksum: truth.checksum },
};
writeJson(path.join(p.state, 'summary.json'), summary);
console.log(`\n报告: ${path.join(p.reports, 'summary.md')}`);
console.log('打开控制台人工审核：npm run serve  然后访问 http://127.0.0.1:8787');
console.log('注意：演示自动审核只处理低/中风险；高风险（如无来源新建页）留给人工。');
