import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork } from '../src/lib/state.mjs';
import { loadStore } from '../src/lib/store.mjs';
import { loadGlossary } from '../src/lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../src/lib/query.mjs';
import { detectAll, gapTypeCounts } from '../src/lib/detectors.mjs';
import { buildCandidates, saveCandidates, readCandidates } from '../src/lib/candidates.mjs';
import { gateCandidates } from '../src/lib/gates.mjs';
import { autoReview, readReviews, recordReview } from '../src/lib/review.mjs';
import { applyApprovedBatch, rollbackBatch, readBatches } from '../src/lib/pageops.mjs';
import { loadTruth, loadQueries, matchTruthToGaps, computeMetrics } from '../src/lib/metrics.mjs';

function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-test-'));
  try {
    ensureWork(dir, { reset: true });
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function context(dir) {
  const store = loadStore(dir);
  const glossary = loadGlossary(dir);
  const index = buildSearchIndex(store);
  const queries = loadQueries(dir);
  const queryEval = evaluateQueries(store, glossary, index, queries);
  return { store, glossary, index, queries, queryEval };
}

test('六类检测器在沙箱中产出 15 条缺口，14 条命中真值', () => withWork((dir) => {
  const { store, glossary, queryEval } = context(dir);
  const truth = loadTruth(dir);
  const gaps = detectAll(store, glossary, queryEval);
  assert.equal(gaps.length, 15);
  const counts = gapTypeCounts(gaps);
  assert.deepEqual(counts, {
    alias_missing: 2, broken_link: 2, coverage_gap: 2,
    cross_page_conflict: 4, entity_missing: 2, stale_content: 3,
  });
  const { matched, unmatchedTruth, unmatchedGaps } = matchTruthToGaps(truth, gaps);
  assert.equal(truth.defects.length, 14);
  assert.equal(matched.length, 14);
  assert.equal(unmatchedTruth.length, 0);
  assert.equal(unmatchedGaps.length, 1);
  assert.equal(unmatchedGaps[0].stale_kind, 'future_version');
}));

test('候选生成、门禁与三态审核符合预期', () => withWork((dir) => {
  const { store, glossary, queryEval } = context(dir);
  const gaps = detectAll(store, glossary, queryEval);
  const candidates = buildCandidates(gaps, store, glossary);
  saveCandidates(dir, candidates);
  assert.equal(candidates.length, 15);
  const gates = gateCandidates(candidates, { store, glossary });
  candidates.forEach((candidate, i) => { candidate.gate = gates[i]; });
  saveCandidates(dir, candidates);

  const future = candidates.find((c) => c.gap_type === 'stale_content' && c.proposed_value.future);
  assert.ok(future, '应有未来版本提醒候选');
  assert.equal(future.gate.passed, false);
  assert.ok(future.gate.failed_rules.includes('effective'));
  assert.equal(future.risk, 'medium');
  assert.equal(summaryCount(candidates) > 0, true);

  const coverage = candidates.filter((c) => c.gap_type === 'coverage_gap');
  assert.equal(coverage.length, 2);
  for (const candidate of coverage) {
    assert.equal(candidate.risk, 'high');
    assert.equal(candidate.status, 'pending');
  }

  const decisions = autoReview(dir, candidates);
  assert.equal(decisions.filter((d) => d.verdict === 'approve').length, 12);
  assert.equal(decisions.filter((d) => d.verdict === 'reject').length, 1);
  const staged = readCandidates(dir);
  assert.equal(staged.filter((c) => c.status === 'approved').length, 12);
  assert.equal(staged.filter((c) => c.status === 'pending').length, 2);
  assert.equal(staged.filter((c) => c.status === 'rejected').length, 1);
  assert.equal(readReviews(dir).length, 13);

  const conflictCandidates = staged.filter((c) => c.gap_type === 'cross_page_conflict');
  assert.equal(conflictCandidates.length, 4);
  for (const candidate of conflictCandidates) {
    assert.equal(candidate.operation, 'ADD_CONFLICT');
    assert.ok(candidate.confidence >= 0.7);
  }
}));

test('应用批次写入页面、Git 提交、再回滚', () => withWork((dir) => {
  const { store, glossary, queryEval } = context(dir);
  const truth = loadTruth(dir);
  const gaps = detectAll(store, glossary, queryEval);
  const candidates = buildCandidates(gaps, store, glossary);
  saveCandidates(dir, candidates);
  const gates = gateCandidates(candidates, { store, glossary });
  candidates.forEach((candidate, i) => { candidate.gate = gates[i]; });
  saveCandidates(dir, candidates);
  autoReview(dir, candidates);

  assert.equal(store.contentPages.length, 14);
  const batch = applyApprovedBatch(dir, { reviewer: 'test' });
  assert.equal(batch.candidate_ids.length, 12);
  assert.ok(batch.commit);

  const after = loadStore(dir);
  assert.equal(after.contentPages.length, 16);
  assert.equal(after.unresolved.length, 0);
  assert.equal(after.get('coolant-spec').status, 'stale');
  assert.equal(after.get('hvac-defog-policy').status, 'stale');
  assert.equal(after.get('battery-thermal-management').status, 'disputed');
  assert.equal(after.get('thermal-runaway-warning').status, 'disputed');
  assert.ok(after.get('ota-update-policy').aliases.includes('车机升级'));
  assert.ok(after.get('sunroof-policy').aliases.includes('开天窗'));
  assert.ok(after.get('brake-ebooster'));
  assert.ok(after.get('seat-heating'));
  assert.ok(after.get('battery-thermal-management').conflicts.length >= 1);
  assert.ok(after.get('soc-estimation').conflicts.length >= 1);

  const finalEval = evaluateQueries(after, loadGlossary(dir), buildSearchIndex(after), loadQueries(dir));
  assert.equal(finalEval.totals.hits, 22);
  assert.equal(finalEval.totals.coverage_gaps, 2);

  const residual = detectAll(after, loadGlossary(dir), finalEval);
  const finalMetrics = computeMetrics({
    truth, gaps, candidates: readCandidates(dir), reviews: readReviews(dir),
    queryEval: finalEval, residualGaps: residual,
  });
  assert.equal(finalMetrics.gap_recall, 1);
  assert.equal(finalMetrics.gap_precision, Number((14 / 15).toFixed(3)));
  assert.equal(finalMetrics.candidate_adoption_rate, 0.8);
  assert.equal(finalMetrics.adoption_rate, finalMetrics.candidate_adoption_rate);
  assert.equal(finalMetrics.repair_rate, Number((10 / 14).toFixed(3)));
  assert.equal(finalMetrics.stale_marked, 2);

  // 人工通过一条缺页候选，形成第二个批次，再多批连续回滚（回归：log.md 未提交会阻断下一次 revert）
  const pending = readCandidates(dir).find((c) => c.status === 'pending');
  recordReview(dir, pending.candidate_id, { verdict: 'approve', reviewer: 'test' });
  const secondBatch = applyApprovedBatch(dir, { reviewer: 'test' });
  assert.equal(secondBatch.candidate_ids.length, 1);
  assert.equal(loadStore(dir).contentPages.length, 17);
  assert.throws(
    () => rollbackBatch(dir, batch.batch_id, { reviewer: 'test', reason: '越序回滚' }),
    /只能从最新批次开始回滚/,
  );

  const secondRollback = rollbackBatch(dir, secondBatch.batch_id, { reviewer: 'test', reason: '先回滚后一批' });
  assert.ok(secondRollback.rolled_back.commit);
  assert.equal(loadStore(dir).contentPages.length, 16);
  const rolledCandidate = readCandidates(dir).find((c) => c.candidate_id === pending.candidate_id);
  assert.equal(rolledCandidate.status, 'approved');
  assert.equal(rolledCandidate.applied_batch, null);

  const record = rollbackBatch(dir, batch.batch_id, { reviewer: 'test', reason: '再回滚前一批' });
  assert.ok(record.rolled_back.commit);
  const restored = loadStore(dir);
  assert.equal(restored.contentPages.length, 14);
  assert.equal(restored.unresolved.length, 2);
  assert.equal(restored.get('coolant-spec').status, 'active');
  const status = spawnSync('git', ['status', '--short', '--', 'wiki/log.md'], { cwd: dir, encoding: 'utf8' });
  assert.equal(status.stdout.trim(), '', '回滚后 wiki/log.md 不应留在未提交状态');
  const batches = readBatches(dir);
  assert.equal(batches.filter((b) => b.rolled_back).length, 2);
  assert.ok(batches.find((b) => b.batch_id === batch.batch_id).rolled_back);
  assert.ok(batches.find((b) => b.batch_id === secondBatch.batch_id).rolled_back);
}));

test('驳回必须给原因；修改后通过保存修改内容', () => withWork((dir) => {
  const { store, glossary, queryEval } = context(dir);
  const gaps = detectAll(store, glossary, queryEval);
  const candidates = buildCandidates(gaps, store, glossary);
  saveCandidates(dir, candidates);
  const gates = gateCandidates(candidates, { store, glossary });
  candidates.forEach((candidate, i) => { candidate.gate = gates[i]; });
  saveCandidates(dir, candidates);

  const coverage = candidates.find((c) => c.gap_type === 'coverage_gap');
  assert.throws(() => recordReview(dir, coverage.candidate_id, { verdict: 'reject' }), /驳回必须选择合法原因/);
  assert.throws(() => recordReview(dir, coverage.candidate_id, { verdict: 'modify' }), /必须提供修改内容/);
  const decision = recordReview(dir, coverage.candidate_id, {
    verdict: 'modify',
    reviewer: 'tester',
    modified_value: { note: '需要人工补充 12V 亏电的排查来源' },
  });
  assert.equal(decision.verdict, 'modify');
  assert.equal(decision.reviewer, 'tester');
  const staged = readCandidates(dir).find((c) => c.candidate_id === coverage.candidate_id);
  assert.equal(staged.status, 'approved');
  assert.equal(staged.proposed_value.note, '需要人工补充 12V 亏电的排查来源');
}));

function summaryCount(candidates) {
  return candidates.filter((c) => typeof c.summary === 'string' && c.summary.length > 0).length;
}
