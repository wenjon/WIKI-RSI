import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { detectRegression, applyWithRegressionGate, loadRegressionPolicy, previewRegression } from '../src/lib/regression.mjs';
import { readBatches } from '../src/lib/pageops.mjs';
import { recordReview } from '../src/lib/review.mjs';
import { readCandidates } from '../src/lib/candidates.mjs';
import { loadStore } from '../src/lib/store.mjs';
import { readJson, readEvents } from '../src/lib/state.mjs';
import { recomputeFinalReport } from '../src/lib/evaluate.mjs';
import { head } from '../src/lib/git.mjs';

function withDemo(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-regression-'));
  try {
    const demo = spawnSync(process.execPath, ['src/commands/demo.mjs', '--work', dir], {
      cwd: path.resolve('.'),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(demo.status, 0, demo.stderr || demo.stdout);
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('回归判定：方向、容差、未知与缺失指标', () => {
  const before = { query_hit_rate: 0.917, false_positives: 2, pending_count: 5 };
  const after = { query_hit_rate: 0.833, false_positives: 1, pending_count: 3 };
  const policy = {
    enabled: true,
    metrics: ['query_hit_rate', 'false_positives', 'pending_count'],
    tolerance: 0,
  };
  const check = detectRegression(before, after, policy);
  assert.equal(check.passed, false);
  assert.equal(check.metrics.length, 3);
  assert.equal(check.regressions.length, 1);
  assert.equal(check.regressions[0].name, 'query_hit_rate');
  assert.equal(check.metrics.find((m) => m.name === 'false_positives').improved, true);
  assert.equal(check.metrics.find((m) => m.name === 'pending_count').direction, 'lower');

  const tolerant = detectRegression(before, { ...after, query_hit_rate: 0.916 }, { ...policy, tolerance: 0.002 });
  assert.equal(tolerant.passed, true);
  assert.equal(tolerant.metrics.find((m) => m.name === 'query_hit_rate').regressed, false);

  const partial = detectRegression(before, after, {
    ...policy,
    metrics: ['query_hit_rate', 'unknown_metric', 'citation_coverage'],
  });
  assert.equal(partial.checked, true);
  assert.deepEqual(partial.ignored, ['unknown_metric']);
  assert.deepEqual(partial.missing, ['citation_coverage']);

  assert.equal(detectRegression(before, after, { ...policy, metrics: [] }).checked, false);
  assert.equal(detectRegression(before, after, { ...policy, enabled: false }).passed, true);
});

test('策略文件带 UTF-8 BOM 仍可读取', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-policy-bom-'));
  try {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'policy.json'), '\uFEFF' + JSON.stringify({
      regression: { enabled: true, metrics: ['query_hit_rate'], tolerance: 0.01 },
    }));
    const policy = loadRegressionPolicy(dir);
    assert.equal(policy.enabled, true);
    assert.deepEqual(policy.metrics, ['query_hit_rate']);
    assert.equal(policy.tolerance, 0.01);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺少基线时按 require_baseline 决定阻断或放行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-policy-no-baseline-'));
  try {
    assert.throws(
      () => previewRegression(dir),
      (error) => error.code === 'REGRESSION_REFERENCE_MISSING',
    );
    const preview = previewRegression(dir, {
      policy: { enabled: true, metrics: ['query_hit_rate'], require_baseline: false },
    });
    assert.equal(preview.passed, true);
    assert.equal(preview.checked, false);
    assert.equal(preview.reason, '缺少基线，策略允许放行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('回归阻断不写正式工作区；默认策略放行后记录证据', () => withDemo((dir) => {
  recordReview(dir, 'cand-05', { verdict: 'approve', reviewer: 'test' });
  const pagesBefore = loadStore(dir).contentPages.length;
  const batchesBefore = readBatches(dir).length;
  const headBefore = head(dir);
  const policy = {
    enabled: true,
    metrics: ['pending_count'],
    directions: { pending_count: 'higher' },
    tolerance: 0,
    require_baseline: true,
  };

  assert.throws(
    () => applyWithRegressionGate(dir, { reviewer: 'test', policy }),
    (error) => {
      assert.equal(error.code, 'REGRESSION_BLOCKED');
      assert.equal(error.regression.passed, false);
      assert.equal(error.regression.metrics[0].name, 'pending_count');
      assert.equal(error.regression.metrics[0].before, 2);
      assert.equal(error.regression.metrics[0].after, 1);
      return true;
    },
  );
  assert.equal(loadStore(dir).contentPages.length, pagesBefore);
  assert.equal(readBatches(dir).length, batchesBefore);
  assert.equal(head(dir), headBefore);
  assert.equal(readCandidates(dir).find((c) => c.candidate_id === 'cand-05').status, 'approved');
  assert.equal(readEvents(dir).at(-1).type, 'regression_blocked');

  const batch = applyWithRegressionGate(dir, { reviewer: 'test' });
  assert.equal(batch.regression.passed, true);
  assert.equal(batch.regression.checked, true);
  recomputeFinalReport(dir);
  assert.equal(loadStore(dir).contentPages.length, 17);
  assert.equal(readJson(path.join(dir, 'reports', 'final.json')).applied_count, 13);
  assert.equal(readBatches(dir).length, 2);
  assert.equal(readBatches(dir).at(-1).regression.passed, true);
  assert.ok(readEvents(dir).some((event) => event.type === 'regression_pass'));
}));
