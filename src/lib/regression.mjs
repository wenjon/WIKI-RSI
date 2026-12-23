import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workPaths, readJson, writeJson, nowStamp, appendEvent } from './state.mjs';
import { applyApprovedBatch } from './pageops.mjs';
import { recomputeFinalReport } from './evaluate.mjs';

const DEFAULT_POLICY = {
  enabled: true,
  metrics: ['query_hit_rate', 'repair_rate'],
  tolerance: 0,
  require_baseline: true,
  directions: {
    false_positives: 'lower',
    coverage_gaps: 'lower',
    pending_count: 'lower',
  },
};

const DEFAULT_DIRECTIONS = {
  false_positives: 'lower',
  coverage_gaps: 'lower',
  pending_count: 'lower',
};

const KNOWN_METRICS = new Set([
  'gap_recall',
  'gap_precision',
  'proposal_count',
  'matched_truth',
  'truth_total',
  'false_positives',
  'adoption_rate',
  'candidate_adoption_rate',
  'candidate_approved_count',
  'decision_adoption_rate',
  'decision_approved_count',
  'decision_modify_count',
  'decision_rejected_count',
  'decision_ignored_count',
  'approved_count',
  'applied_count',
  'rejected_count',
  'pending_count',
  'stale_detected',
  'stale_truth_total',
  'stale_marked',
  'repair_rate',
  'repaired_count',
  'query_hit_rate',
  'query_hits',
  'query_total',
  'citation_coverage',
  'coverage_gaps',
]);

function normalizePolicy(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const metrics = Array.isArray(raw.metrics)
    ? raw.metrics.filter((name) => typeof name === 'string' && name.trim())
    : DEFAULT_POLICY.metrics;
  return {
    enabled: raw.enabled === undefined ? DEFAULT_POLICY.enabled : Boolean(raw.enabled),
    metrics,
    tolerance: Number.isFinite(Number(raw.tolerance)) ? Math.max(0, Number(raw.tolerance)) : DEFAULT_POLICY.tolerance,
    require_baseline: raw.require_baseline === undefined ? DEFAULT_POLICY.require_baseline : Boolean(raw.require_baseline),
    directions: {
      ...DEFAULT_DIRECTIONS,
      ...(raw.directions && typeof raw.directions === 'object' ? raw.directions : {}),
    },
  };
}

export function loadRegressionPolicy(workDir) {
  const p = workPaths(workDir);
  const file = readJson(p.policy, null);
  return normalizePolicy(file?.regression ?? DEFAULT_POLICY);
}

export function detectRegression(before, after, policy = DEFAULT_POLICY) {
  const normalized = normalizePolicy(policy);
  if (!normalized.enabled) {
    return { checked: false, passed: true, reason: '策略已关闭', policy: normalized, metrics: [], regressions: [], ignored: [], missing: [] };
  }
  if (!before || !after) {
    return { checked: false, passed: true, reason: '缺少指标参照', policy: normalized, metrics: [], regressions: [], ignored: [], missing: [] };
  }
  const metrics = [];
  const ignored = [];
  const missing = [];
  for (const name of normalized.metrics) {
    if (!KNOWN_METRICS.has(name)) {
      ignored.push(name);
      continue;
    }
    const beforeValue = before[name];
    const afterValue = after[name];
    if (!Number.isFinite(Number(beforeValue)) || !Number.isFinite(Number(afterValue))) {
      missing.push(name);
      continue;
    }
    const direction = normalized.directions[name] === 'lower' ? 'lower' : 'higher';
    const beforeNumber = Number(beforeValue);
    const afterNumber = Number(afterValue);
    const delta = afterNumber - beforeNumber;
    const limit = normalized.tolerance + 1e-9;
    const regressed = direction === 'lower' ? delta > limit : delta < -limit;
    const improved = direction === 'lower' ? delta < -limit : delta > limit;
    metrics.push({
      name,
      before: beforeNumber,
      after: afterNumber,
      delta,
      direction,
      regressed,
      improved,
    });
  }
  const regressions = metrics.filter((metric) => metric.regressed);
  return {
    checked: metrics.length > 0,
    passed: regressions.length === 0,
    reason: metrics.length === 0 ? '策略中没有可用指标' : null,
    policy: normalized,
    metrics,
    regressions,
    ignored,
    missing,
  };
}

function metricSnapshot(workDir) {
  const p = workPaths(workDir);
  const final = readJson(path.join(p.reports, 'final.json'), null);
  const baseline = readJson(path.join(p.reports, 'baseline.json'), null);
  const report = final ?? baseline;
  if (!report) return null;
  return report.metrics && typeof report.metrics === 'object' ? report.metrics : report;
}

function readReferenceMetrics(workDir) {
  const p = workPaths(workDir);
  const final = readJson(path.join(p.reports, 'final.json'), null);
  if (final) return final.metrics ?? final;
  return readJson(path.join(p.reports, 'baseline.json'), null);
}

function regressionError(check, code = 'REGRESSION_BLOCKED') {
  const detail = check.regressions
    .map((metric) => `${metric.name} ${metric.before} → ${metric.after}`)
    .join('；');
  const error = new Error(`回归预检未通过：${detail || '指标下降'}`);
  error.code = code;
  error.regression = check;
  return error;
}

export function previewRegression(workDir, { policy = null, referenceMetrics = null } = {}) {
  const effectivePolicy = normalizePolicy(policy ?? loadRegressionPolicy(workDir));
  if (!effectivePolicy.enabled) {
    return { checked: false, passed: true, reason: '策略已关闭', policy: effectivePolicy, metrics: [], regressions: [], ignored: [], missing: [] };
  }
  const before = referenceMetrics ?? readReferenceMetrics(workDir);
  if (!before) {
    if (!effectivePolicy.require_baseline) {
      return {
        checked: false,
        passed: true,
        reason: '缺少基线，策略允许放行',
        policy: effectivePolicy,
        metrics: [],
        regressions: [],
        ignored: [],
        missing: [],
      };
    }
    const error = new Error('缺少评测基线，无法执行回归预检；请先运行 npm run demo 或 npm run eval');
    error.code = 'REGRESSION_REFERENCE_MISSING';
    throw error;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-preview-'));
  try {
    fs.cpSync(workDir, tempDir, { recursive: true, force: true });
    if (!fs.existsSync(path.join(workPaths(tempDir).reports, 'baseline.json'))) {
      writeJson(path.join(workPaths(tempDir).reports, 'baseline.json'), { ...before, phase: 'baseline' });
    }
    const previewBatch = applyApprovedBatch(tempDir, {
      reviewer: 'regression-preview',
      batchId: `preview-${nowStamp()}`,
    });
    recomputeFinalReport(tempDir);
    const after = metricSnapshot(tempDir);
    if (!after) throw new Error('预检副本没有生成终态指标');
    const check = detectRegression(before, after, effectivePolicy);
    return {
      ...check,
      checked_at: new Date().toISOString(),
      preview_batch_id: previewBatch.batch_id,
      preview_commit: previewBatch.commit,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function applyWithRegressionGate(workDir, options = {}) {
  const preview = previewRegression(workDir, {
    policy: options.policy ?? null,
    referenceMetrics: options.referenceMetrics ?? null,
  });
  if (!preview.passed) {
    appendEvent(workDir, {
      type: 'regression_blocked',
      reviewer: options.reviewer ?? 'ui:local',
      regressions: preview.regressions,
    });
    throw regressionError(preview);
  }
  const batch = applyApprovedBatch(workDir, { ...options, regression: preview });
  appendEvent(workDir, {
    type: 'regression_pass',
    batch_id: batch.batch_id,
    reviewer: options.reviewer ?? 'ui:local',
    metrics: preview.metrics,
  });
  return { ...batch, regression: preview };
}
