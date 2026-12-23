import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWork, workPaths, writeJson } from '../src/lib/state.mjs';
import {
  computeMetrics, compareMetrics, buildSummaryMarkdown, computeDecisionAdoption,
} from '../src/lib/metrics.mjs';

const QUERY_EVAL = { totals: { hit_rate: 0.9, hits: 9, queries: 10, citation_coverage: 1, coverage_gaps: 1 } };

function metrics(candidateStatuses) {
  const candidates = candidateStatuses.map((status, i) => ({
    candidate_id: `C${i}`, gap_id: `G${i}`, status,
  }));
  return computeMetrics({
    truth: { defects: [], checksum: 'sha256:test' },
    gaps: [],
    candidates,
    reviews: [],
    queryEval: QUERY_EVAL,
    residualGaps: null,
  });
}

test('G9：候选采纳率拆出新字段，旧 adoption_rate 保留同值别名', () => {
  const result = metrics(['applied', 'approved', 'pending']);
  assert.equal(result.proposal_count, 3);
  assert.equal(result.candidate_adoption_rate, Number((2 / 3).toFixed(3)));
  assert.equal(result.adoption_rate, result.candidate_adoption_rate);
  assert.equal(result.candidate_approved_count, 2);
  assert.equal(result.candidate_definition_version, '1.0.0');
  assert.equal(metrics([]).candidate_adoption_rate, 0);
});

test('G9：决策窗口采纳率 approve/(approve+modify+reject)，ignore 单列且不伪造 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-ops-'));
  try {
    ensureWork(dir, { reset: true });
    const p = workPaths(dir);
    assert.equal(computeDecisionAdoption(dir).decision_adoption_rate, null);
    writeJson(p.decisionWindow, {
      version: 1,
      items: {
        c1: { decision: { status: 'approve' } },
        c2: { decision: { status: 'approve' } },
        c3: { decision: { status: 'modify' } },
        c4: { decision: { status: 'reject' } },
        c5: { decision: { status: 'ignore' } },
        c6: { state: 'manual_decision_required' },
      },
    });
    const result = computeDecisionAdoption(dir);
    assert.equal(result.decision_adoption_rate, Number((2 / 4).toFixed(3)));
    assert.equal(result.decision_approved_count, 2);
    assert.equal(result.decision_modify_count, 1);
    assert.equal(result.decision_rejected_count, 1);
    assert.equal(result.decision_ignored_count, 1);
    assert.equal(result.decision_denominator, 4);
    assert.equal(result.decision_definition_version, '1.0.0');

    // 只有 ignore/未决时分母为 0，返回 null 而不是 0。
    writeJson(p.decisionWindow, { version: 1, items: { c1: { decision: { status: 'ignore' } } } });
    const onlyIgnored = computeDecisionAdoption(dir);
    assert.equal(onlyIgnored.decision_adoption_rate, null);
    assert.equal(onlyIgnored.decision_denominator, 0);
    assert.equal(onlyIgnored.decision_ignored_count, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('G9：旧报告只有 adoption_rate 时对比表按别名回退', () => {
  const baseline = {
    gap_recall: 1, candidate_adoption_rate: 0, stale_marked: 0, stale_detected: 2,
    repair_rate: 0, query_hit_rate: 0.833, citation_coverage: 1, coverage_gaps: 5,
    pending_count: 15, false_positives: 1,
  };
  const final = {
    gap_recall: 1, candidate_adoption_rate: 0.8, stale_marked: 2, stale_detected: 2,
    repair_rate: 0.714, query_hit_rate: 0.917, citation_coverage: 1, coverage_gaps: 2,
    pending_count: 2, false_positives: 1,
  };
  const legacyBaseline = { ...baseline };
  delete legacyBaseline.candidate_adoption_rate;
  legacyBaseline.adoption_rate = 0;
  const compare = compareMetrics(legacyBaseline, final);
  assert.equal(compare.rows.candidate_adoption_rate.before, 0);
  assert.equal(compare.rows.candidate_adoption_rate.after, 0.8);
  const markdown = buildSummaryMarkdown({
    baseline: { ...baseline, adoption_rate: 0, query_total: 10, truth_total: 1 },
    final,
    compare,
    truthMeta: { truth_total: 1, checksum: 'sha256:test' },
  });
  assert.match(markdown, /| 候选采纳率 | 0.0% | 80.0% | \+80.0pp |/);
});
