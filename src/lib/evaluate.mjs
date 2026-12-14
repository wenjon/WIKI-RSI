import path from 'node:path';
import { workPaths, readJson, writeJson, appendEvent } from './state.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, evaluateQueries } from './query.mjs';
import { detectAll } from './detectors.mjs';
import { readCandidates } from './candidates.mjs';
import { readReviews } from './review.mjs';
import { readBatches } from './pageops.mjs';
import {
  loadTruth, loadQueries, computeMetrics, compareMetrics, writeReports, buildSummaryMarkdown,
} from './metrics.mjs';
import { head } from './git.mjs';

export function recomputeFinalReport(workDir) {
  const p = workPaths(workDir);
  const truth = loadTruth(workDir);
  const queries = loadQueries(workDir);
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const index = buildSearchIndex(store);
  const queryEval = evaluateQueries(store, glossary, index, queries);
  const gaps = readJson(path.join(p.state, 'gaps.json'), { gaps: [] }).gaps ?? [];
  const candidates = readCandidates(workDir);
  const reviews = readReviews(workDir);
  const residual = detectAll(store, glossary, queryEval);
  const final = computeMetrics({
    truth, gaps, candidates, reviews, queryEval, residualGaps: residual,
  });
  const baseline = readJson(path.join(p.reports, 'baseline.json'));
  if (!baseline) throw new Error('缺少基线报告，请先运行 npm run demo');
  const summaryBefore = readJson(p.summary, null);
  const baselineMetrics = summaryBefore?.metrics?.baseline ?? baseline;
  const compare = compareMetrics(baselineMetrics, final);
  const finalReport = {
    ...final,
    phase: 'final',
    commit: head(workDir),
    generated_at: new Date().toISOString(),
    truth_checksum: truth.checksum,
    query_eval: queryEval.results,
  };
  const markdown = buildSummaryMarkdown({
    baseline: baselineMetrics,
    final,
    compare,
    truthMeta: {
      truth_total: truth.defects.length,
      checksum: truth.checksum,
      baseline_commit: summaryBefore?.baseline_commit ?? baseline.commit,
      final_commit: finalReport.commit,
    },
  });
  writeReports(workDir, { baseline, final: finalReport, compare, markdown });
  writeJson(path.join(p.state, 'gaps-final.json'), { generated_at: new Date().toISOString(), gaps: residual });
  if (summaryBefore) {
    writeJson(p.summary, {
      ...summaryBefore,
      generated_at: new Date().toISOString(),
      final_commit: finalReport.commit,
      pages_after: store.contentPages.length,
      pending_candidates: candidates.filter((candidate) => candidate.status === 'pending').map((candidate) => ({
        candidate_id: candidate.candidate_id,
        gap_type: candidate.gap_type,
        page_id: candidate.page_id,
        summary: candidate.summary,
        risk: candidate.risk,
        confidence: candidate.confidence,
      })),
      batches: readBatches(workDir),
      metrics: { baseline: baselineMetrics, final, compare },
    });
  }
  appendEvent(workDir, { type: 'eval', phase: 'refresh', totals: queryEval.totals });
  return { final, compare };
}
