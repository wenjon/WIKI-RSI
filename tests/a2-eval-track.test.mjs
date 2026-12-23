import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, workPaths, readJson, writeJson } from '../src/lib/state.mjs';
import { loadStore } from '../src/lib/store.mjs';
import {
  EVAL_TRACKS,
  DEGRADATION_LEVELS,
  EVAL_REPORT_SCHEMA_VERSION,
  resolveEvalWorkspace,
  evaluateWorkspace,
  writeEvalReport,
  loadEvalReport,
} from '../src/lib/eval-workspace.mjs';
import {
  GAP_LABELS_SCHEMA_VERSION,
  GAP_LABEL_MIN_SAMPLES,
  canonicalJson,
  sha256Checksum,
  gapLabelsPath,
  freezeGapLabels,
  loadGapLabels,
  scoreGapLabels,
} from '../src/lib/gap-labels.mjs';
import {
  SELECTION_TASKS_SCHEMA_VERSION,
  SELECTION_MIN_TASKS,
  selectionTasksPath,
  freezeSelectionTasks,
  loadSelectionTasks,
  scoreSelectionTasks,
  parseEvidenceRef,
} from '../src/lib/selection-tasks.mjs';

const REPO_ROOT = path.resolve('.');
const NOW = '2026-12-20T00:00:00.000Z';

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-a2-eval-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 把沙箱夹具语料复制成真实工作区（wiki + raw + glossary + eval/queries）。 */
function copyCorpus(base, target) {
  const p = workPaths(base);
  fs.mkdirSync(path.join(target, 'wiki'), { recursive: true });
  for (const file of fs.readdirSync(p.wiki).filter((name) => name.endsWith('.md'))) {
    fs.copyFileSync(path.join(p.wiki, file), path.join(target, 'wiki', file));
  }
  fs.cpSync(p.raw, path.join(target, 'raw'), { recursive: true });
  fs.copyFileSync(p.glossary, path.join(target, 'glossary.json'));
  fs.mkdirSync(path.join(target, 'eval'), { recursive: true });
  fs.copyFileSync(p.queries, path.join(target, 'eval', 'queries.json'));
  fs.mkdirSync(path.join(target, 'state'), { recursive: true });
  return target;
}

function makeRealWorkspace(base) {
  return copyCorpus(base, path.join(base, 'real'));
}

/** 生成正/负样本标签：正样本命中检测器输出时记 TP，负样本被误报时记 FP。 */
function makeLabels({ positives = 5, negatives = 5 } = {}) {
  const labels = [];
  for (let i = 0; i < positives; i++) {
    labels.push({
      label_id: `P${String(i + 1).padStart(2, '0')}`,
      gap_type: 'broken_link',
      page_id: `p${i + 1}`,
      entity: `e${i + 1}`,
      expected: 'positive',
      split: i % 2 === 0 ? 'train' : 'holdout',
      annotator: '标注员甲',
      evidence: { doc_ids: ['dfmea-003'], quotes: ['稳定杆衬套标准拧紧扭矩 45 N·m'] },
      notes: '人工确认缺口存在',
    });
  }
  for (let i = 0; i < negatives; i++) {
    labels.push({
      label_id: `N${String(i + 1).padStart(2, '0')}`,
      gap_type: 'broken_link',
      page_id: `n${i + 1}`,
      entity: `n${i + 1}`,
      expected: 'negative',
      split: i % 2 === 0 ? 'holdout' : 'train',
      annotator: '标注员乙',
      evidence: { doc_ids: [], quotes: [] },
      notes: '人工确认不是缺口',
    });
  }
  return labels;
}

/** 由标签构造检测器预测（只覆盖前 count 条正样本）。 */
function predictionsFor(labels, count) {
  return labels
    .filter((label) => label.expected === 'positive')
    .slice(0, count)
    .map((label) => ({
      gap_id: `gap:broken_link:${label.page_id}`,
      gap_type: label.gap_type,
      page_id: label.page_id,
      entity: label.entity,
    }));
}

function makeSelectionTasks() {
  return [
    {
      task_id: 'T01',
      intent_class: 'lookup',
      question: '稳定杆衬套的扭矩是多少',
      required_evidence: ['page:stabilizer-bushing', 'page:chassis-noise-troubleshooting'],
      expected_next_action: 'answer',
      split: 'holdout',
      expert_conclusion: '45 N·m',
    },
    {
      task_id: 'T02',
      intent_class: 'compare',
      question: '冷却液 G13 与 G12++ 有什么区别',
      required_evidence: ['page:coolant-spec'],
      expected_next_action: 'ask_clarification',
      split: 'train',
      expert_conclusion: '需确认车型年份',
    },
    {
      task_id: 'T03',
      intent_class: 'quantitative',
      question: '热失控报警温度阈值是多少',
      required_evidence: ['page:thermal-runaway-warning'],
      expected_next_action: 'answer',
      split: 'holdout',
      expert_conclusion: '55°C',
    },
  ];
}

function makeAnswers() {
  return {
    T01: { next_action: 'answer', cited_evidence: ['page:stabilizer-bushing'] },
    T02: { next_action: 'ask_clarification', cited_evidence: [] },
    T03: { next_action: 'answer', cited_evidence: ['page:thermal-runaway-warning'] },
  };
}

function runCli(args) {
  return spawnSync(process.execPath, ['src/commands/eval.mjs', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env },
  });
}

test('契约常量与 resolveEvalWorkspace：sandbox/real/路径解析与非法路径拒绝', async () => {
  assert.deepEqual(EVAL_TRACKS, ['sandbox', 'real']);
  assert.deepEqual(DEGRADATION_LEVELS, ['L0', 'L1', 'L2', 'L3']);
  await withWork(async (dir) => {
    const sandbox = resolveEvalWorkspace(dir);
    assert.equal(sandbox.track, 'sandbox');
    assert.equal(sandbox.requested, 'sandbox');
    assert.equal(sandbox.target_work_dir, path.resolve(dir));
    assert.equal(sandbox.target_exists, true);
    assert.equal(sandbox.has_corpus, true);
    assert.equal(sandbox.has_queries, true);
    assert.equal(sandbox.has_gap_labels, false);
    assert.equal(sandbox.has_selection_tasks, false);
    assert.equal(sandbox.degradation_level, 'L0');

    const real = resolveEvalWorkspace(dir, { workspace: 'real' });
    assert.equal(real.track, 'real');
    assert.equal(real.requested, 'real');
    assert.equal(real.target_work_dir, path.join(path.resolve(dir), 'real'));
    assert.equal(real.target_exists, false);
    assert.equal(real.has_corpus, false);
    assert.equal(real.degradation_level, 'L3');
    assert.ok(real.limitations.some((line) => line.includes('真实工作区不存在')));

    const absoluteTarget = path.join(os.tmpdir(), 'wiki-rsi-a2-absolute-workspace');
    const byPath = resolveEvalWorkspace(dir, { workspace: absoluteTarget });
    assert.equal(byPath.track, 'real');
    assert.equal(byPath.requested, path.resolve(absoluteTarget));
    assert.equal(byPath.target_work_dir, path.resolve(absoluteTarget));

    const relative = resolveEvalWorkspace(dir, { workspace: 'sub/real', cwd: dir });
    assert.equal(relative.target_work_dir, path.join(path.resolve(dir), 'sub', 'real'));

    assert.throws(
      () => resolveEvalWorkspace(dir, { workspace: '../outside' }),
      (error) => error.code === 'EVAL_WORKSPACE_INVALID',
    );
    const root = path.parse(path.resolve(dir)).root;
    assert.throws(
      () => resolveEvalWorkspace(dir, { workspace: root }),
      (error) => error.code === 'EVAL_WORKSPACE_INVALID',
    );
    assert.throws(
      () => resolveEvalWorkspace(dir, { workspace: true }),
      (error) => error.code === 'EVAL_WORKSPACE_INVALID',
    );
  });
});

test('真实轨道 L3：缺语料时 pending_validation，质量指标为 null 而非 0', async () => {
  await withWork(async (dir) => {
    const report = evaluateWorkspace(dir, { workspace: 'real', now: NOW });
    assert.equal(report.schema_version, EVAL_REPORT_SCHEMA_VERSION);
    assert.equal(report.track, 'real');
    assert.equal(report.workspace_path, path.join(path.resolve(dir), 'real'));
    assert.equal(report.degradation_level, 'L3');
    assert.equal(report.status, 'pending_validation');
    assert.equal(report.source_digest, null);
    assert.deepEqual(report.sample_size, {
      pages: 0, claims: 0, queries: 0, gap_labels: 0, selection_tasks: 0,
    });
    assert.equal(report.queries.total, 0);
    assert.equal(report.queries.hit_rate, null);
    assert.notEqual(report.queries.hit_rate, 0);
    assert.deepEqual(report.queries.details, []);
    assert.equal(report.gap_labels.status, 'pending_validation');
    assert.equal(report.gap_labels.precision, null);
    assert.equal(report.gap_labels.recall, null);
    assert.equal(report.gap_labels.fpr, null);
    assert.equal(report.gap_labels.checksum, null);
    assert.equal(report.selection_tasks.status, 'pending_validation');
    assert.equal(report.selection_tasks.evidence_presence, null);
    assert.equal(report.selection_tasks.expert_consistency, null);
    assert.equal(report.metrics_source, 'none');
    assert.ok(report.limitations.some((line) => line.includes('真实语料未接入')));
    assert.ok(report.limitations.some((line) => line.includes('缺少评测查询集')));
    assert.match(report.checksum, /^sha256:[0-9a-f]{64}$/);

    const paths = writeEvalReport(dir, report);
    assert.equal(paths.json_path, path.join(path.resolve(dir), 'eval', 'reports', 'real', 'latest.json'));
    assert.equal(fs.existsSync(paths.json_path), true);
    assert.equal(fs.existsSync(paths.markdown_path), true);
    const stamps = fs.readdirSync(path.dirname(paths.json_path)).filter((name) => /^\d{8}T\d{6}Z\.json$/.test(name));
    assert.equal(stamps.length, 1);
    const markdown = fs.readFileSync(paths.markdown_path, 'utf8');
    assert.match(markdown, /降级等级：L3/);
    assert.match(markdown, /pending_validation/);
    // 绝不写 reports/final.json（也不写 baseline.json）。
    assert.equal(fs.existsSync(path.join(workPaths(dir).reports, 'final.json')), false);
    assert.equal(fs.existsSync(path.join(workPaths(dir).reports, 'baseline.json')), false);
    assert.deepEqual(loadEvalReport(dir, { track: 'real' }), report);
    assert.equal(loadEvalReport(dir, { track: 'sandbox' }), null);
  });
});

test('报告 checksum 排除 generated_at/source_digest 且可复现、可独立重算', async () => {
  await withWork(async (dir) => {
    const first = evaluateWorkspace(dir, { now: '2026-12-20T00:00:00.000Z' });
    const second = evaluateWorkspace(dir, { now: '2026-12-21T12:34:56.000Z' });
    assert.notEqual(first.generated_at, second.generated_at);
    assert.equal(first.checksum, second.checksum);
    const payload = { ...first };
    delete payload.checksum;
    delete payload.generated_at;
    delete payload.source_digest;
    assert.equal(sha256Checksum(payload), first.checksum);
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
  });
});

test('sandbox 轨道：complete/L0、复用查询评测与 reports/final.json 的 totals', async () => {
  await withWork(async (dir) => {
    const report = evaluateWorkspace(dir, { now: NOW });
    assert.equal(report.track, 'sandbox');
    assert.equal(report.degradation_level, 'L0');
    assert.equal(report.status, 'complete');
    assert.equal(report.sample_size.pages, 14);
    assert.equal(report.queries.total, 24);
    assert.equal(report.queries.hit, 20);
    assert.equal(report.queries.hit_rate, 0.833);
    assert.equal(report.queries.coverage_gaps, 5);
    assert.equal(report.queries.details.length, 24);
    assert.deepEqual(Object.keys(report.queries.details[0]).sort(), ['coverage_gap', 'hit', 'query_id']);

    // 存在 reports/final.json 时优先复用它记录的 totals。
    writeJson(path.join(workPaths(dir).reports, 'final.json'), {
      query_total: 24,
      query_hits: 21,
      query_hit_rate: 0.875,
      coverage_gaps: 3,
    });
    const withFinal = evaluateWorkspace(dir, { now: NOW });
    assert.equal(withFinal.queries.total, 24);
    assert.equal(withFinal.queries.hit, 21);
    assert.equal(withFinal.queries.hit_rate, 0.875);
    assert.equal(withFinal.queries.coverage_gaps, 3);
    assert.equal(withFinal.metrics_source, 'reports/final.json');
    // 只读取，不覆盖既有报告。
    assert.equal(readJson(path.join(workPaths(dir).reports, 'final.json')).query_hits, 21);
  });
});

test('轨道报告严格分离：sandbox 与 real 各自写 latest，目录互不覆盖', async () => {
  await withWork(async (dir) => {
    const sandbox = evaluateWorkspace(dir, { now: NOW });
    const real = evaluateWorkspace(dir, { workspace: 'real', now: NOW });
    writeEvalReport(dir, sandbox);
    writeEvalReport(dir, real);
    const sandboxDir = path.join(path.resolve(dir), 'eval', 'reports', 'sandbox');
    const realDir = path.join(path.resolve(dir), 'eval', 'reports', 'real');
    assert.notEqual(sandboxDir, realDir);
    assert.equal(fs.existsSync(path.join(sandboxDir, 'latest.json')), true);
    assert.equal(fs.existsSync(path.join(realDir, 'latest.json')), true);
    assert.equal(loadEvalReport(dir, { track: 'sandbox' }).track, 'sandbox');
    assert.equal(loadEvalReport(dir, { track: 'real' }).track, 'real');
    assert.equal(loadEvalReport(dir, { track: 'sandbox' }).status, 'complete');
    assert.equal(loadEvalReport(dir, { track: 'real' }).status, 'pending_validation');
    assert.equal(fs.existsSync(path.join(workPaths(dir).reports, 'final.json')), false);
    assert.throws(
      () => writeEvalReport(dir, { ...real, track: 'other' }),
      (error) => error.code === 'EVAL_TRACK_INVALID',
    );
    assert.throws(
      () => loadEvalReport(dir, { track: 'other' }),
      (error) => error.code === 'EVAL_TRACK_INVALID',
    );
  });
});

test('降级阶梯 L2：有语料 + 有查询但无盲标', async () => {
  await withWork(async (dir) => {
    const target = makeRealWorkspace(dir);
    const resolved = resolveEvalWorkspace(dir, { workspace: 'real' });
    assert.equal(resolved.target_exists, true);
    assert.equal(resolved.has_corpus, true);
    assert.equal(resolved.has_queries, true);
    assert.equal(resolved.degradation_level, 'L2');
    const report = evaluateWorkspace(dir, { workspace: 'real', now: NOW });
    assert.equal(report.degradation_level, 'L2');
    assert.equal(report.status, 'complete');
    assert.equal(report.queries.total, 24);
    assert.equal(report.queries.hit, 20);
    assert.equal(report.queries.hit_rate, 0.833);
    assert.equal(report.metrics_source, 'eval/reports/real/latest.json');
    assert.equal(report.gap_labels.status, 'pending_validation');
    assert.ok(report.limitations.some((line) => line.includes('未冻结盲标缺口集')));
    assert.ok(report.limitations.some((line) => line.includes('未冻结选型任务集')));
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.existsSync(path.join(target, 'reports')), false);
  });
});

test('冻结盲标：canonical checksum、split 计数、篡改与非法数据即失败', async () => {
  await withWork(async (dir) => {
    const target = makeRealWorkspace(dir);
    const labels = makeLabels({ positives: 6, negatives: 5 });
    const frozen = freezeGapLabels(target, { labels, actor: '盲标审核', now: NOW });
    assert.equal(frozen.path, gapLabelsPath(target));
    assert.equal(frozen.checksum, `sha256:${frozen.checksum.slice(7)}`);
    assert.match(frozen.checksum, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(frozen.counts, { total: 11, positives: 6, negatives: 5, train: 5, holdout: 6 });

    const doc = loadGapLabels(target);
    assert.equal(doc.schema_version, GAP_LABELS_SCHEMA_VERSION);
    assert.equal(doc.split.train + doc.split.holdout, 11);
    assert.equal(doc.checksum, frozen.checksum);
    const recomputed = sha256Checksum({
      schema_version: doc.schema_version,
      version: doc.version,
      space_id: doc.space_id,
      split: doc.split,
      labels: doc.labels,
    });
    assert.equal(recomputed, doc.checksum);

    // 篡改标签内容 → checksum 失败
    const tampered = readJson(gapLabelsPath(target));
    tampered.labels[0].expected = 'negative';
    writeJson(gapLabelsPath(target), tampered);
    assert.throws(
      () => loadGapLabels(target),
      (error) => error.code === 'GAP_LABELS_CHECKSUM_MISMATCH',
    );
    // 篡改 checksum 本身 → 同样失败
    tampered.labels[0].expected = 'positive';
    tampered.checksum = 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
    writeJson(gapLabelsPath(target), tampered);
    assert.throws(
      () => loadGapLabels(target),
      (error) => error.code === 'GAP_LABELS_CHECKSUM_MISMATCH',
    );

    // 非法 schema、重复 label_id → GAP_LABELS_INVALID
    assert.throws(
      () => freezeGapLabels(target, { labels: [...labels, { ...labels[0] }], now: NOW }),
      (error) => error.code === 'GAP_LABELS_INVALID' && /重复 label_id/.test(error.message),
    );
    assert.throws(
      () => freezeGapLabels(target, { labels: [{ ...labels[0], expected: 'maybe' }], now: NOW }),
      (error) => error.code === 'GAP_LABELS_INVALID' && /expected/.test(error.message),
    );
  });
});

test('盲标评分：P/R/FPR、正负样本不足 insufficient_data、无负样本 FPR 为 null', async () => {
  await withWork(async (dir) => {
    const target = makeRealWorkspace(dir);
    const labels = makeLabels({ positives: 6, negatives: 5 });
    const frozen = freezeGapLabels(target, { labels, now: NOW });
    const doc = loadGapLabels(target);
    // 命中 3 条正样本 + 1 条负样本 → recall 0.5，precision 3/4，FPR 1/5
    const predictions = [...predictionsFor(labels, 3), { gap_type: 'broken_link', page_id: 'n1', entity: 'n1' }];
    const score = scoreGapLabels(doc, { predictions });
    assert.equal(score.status, 'complete');
    assert.equal(score.positives, 6);
    assert.equal(score.negatives, 5);
    assert.equal(score.tp, 3);
    assert.equal(score.fp, 1);
    assert.equal(score.fn, 3);
    assert.equal(score.tn, 4);
    assert.equal(score.precision, 0.75);
    assert.equal(score.recall, 0.5);
    assert.equal(score.fpr, 0.2);
    assert.equal(Object.keys(score.splits).length, 2);
    // 每个 split 内样本均不足 5，故 split 级指标同样为 null。
    assert.equal(score.splits.train.status, 'insufficient_data');
    assert.equal(score.splits.train.precision, null);
    assert.equal(score.splits.holdout.fpr, null);

    // 正/负样本任一 <5 → insufficient_data 且所有指标 null
    const smallLabels = makeLabels({ positives: GAP_LABEL_MIN_SAMPLES - 1, negatives: GAP_LABEL_MIN_SAMPLES - 1 });
    const smallFrozen = freezeGapLabels(target, { labels: smallLabels, now: NOW });
    const smallDoc = loadGapLabels(target);
    const smallScore = scoreGapLabels(smallDoc, { predictions: predictionsFor(smallLabels, 2) });
    assert.equal(smallScore.status, 'insufficient_data');
    assert.equal(smallScore.precision, null);
    assert.equal(smallScore.recall, null);
    assert.equal(smallScore.fpr, null);
    assert.equal(smallFrozen.counts.positives, 4);

    // 只有正样本时 FPR 必须为 null（不得写 0）
    const noNegative = loadGapLabels(target);
    noNegative.labels = noNegative.labels.filter((label) => label.expected === 'positive');
    noNegative.split = { train: 3, holdout: 3 };
    noNegative.checksum = sha256Checksum({
      schema_version: noNegative.schema_version,
      version: noNegative.version,
      space_id: noNegative.space_id,
      split: noNegative.split,
      labels: noNegative.labels,
    });
    const noNegScore = scoreGapLabels(noNegative, { predictions: [] });
    assert.equal(noNegScore.negatives, 0);
    assert.equal(noNegScore.fpr, null);
    assert.equal(noNegScore.status, 'insufficient_data');
  });
});

test('降级阶梯 L1（+冻结盲标）与 L0（+选型任务与系统输出）', async () => {
  await withWork(async (dir) => {
    const target = makeRealWorkspace(dir);
    const labels = makeLabels({ positives: 6, negatives: 5 });
    freezeGapLabels(target, { labels, now: NOW });
    const predictions = predictionsFor(labels, 3);

    const l1 = evaluateWorkspace(dir, { workspace: 'real', now: NOW, predictions });
    assert.equal(l1.degradation_level, 'L1');
    assert.equal(l1.status, 'complete');
    assert.equal(l1.gap_labels.status, 'complete');
    assert.equal(l1.gap_labels.precision, 1);
    assert.equal(l1.gap_labels.recall, 0.5);
    assert.equal(l1.gap_labels.fpr, 0);
    assert.equal(l1.gap_labels.positives, 6);
    assert.equal(l1.gap_labels.negatives, 5);
    assert.equal(l1.gap_labels.checksum, loadGapLabels(target).checksum);
    assert.equal(l1.sample_size.gap_labels, 11);
    assert.equal(l1.selection_tasks.status, 'pending_validation');
    assert.ok(l1.limitations.some((line) => line.includes('未冻结选型任务集')));

    freezeSelectionTasks(target, { tasks: makeSelectionTasks(), now: NOW });
    const noAnswers = evaluateWorkspace(dir, { workspace: 'real', now: NOW, predictions });
    assert.equal(noAnswers.degradation_level, 'L1');
    assert.equal(noAnswers.selection_tasks.status, 'insufficient_data');
    assert.equal(noAnswers.selection_tasks.evidence_presence, 1);
    assert.equal(noAnswers.selection_tasks.expert_consistency, null);
    assert.ok(noAnswers.limitations.some((line) => line.includes('选型任务样本不足')));

    const l0 = evaluateWorkspace(dir, { workspace: 'real', now: NOW, predictions, answers: makeAnswers() });
    assert.equal(l0.degradation_level, 'L0');
    assert.equal(l0.selection_tasks.status, 'complete');
    assert.equal(l0.selection_tasks.evidence_presence, 1);
    assert.equal(l0.selection_tasks.expert_consistency, 1);
    assert.deepEqual(l0.selection_tasks.missing_evidence, []);
    assert.equal(l0.sample_size.selection_tasks, 3);
    assert.equal(l0.selection_tasks.checksum, loadSelectionTasks(target).checksum);
  });
});

test('选型任务：证据引用校验、证据存在率、缺失证据与无 answers 的 insufficient_data', async () => {
  await withWork(async (dir) => {
    // 非法前缀直接拒绝
    assert.throws(
      () => freezeSelectionTasks(dir, {
        tasks: [{ ...makeSelectionTasks()[0], required_evidence: ['doc:dfmea-003'] }],
        now: NOW,
      }),
      (error) => error.code === 'SELECTION_TASKS_INVALID' && /非法证据引用/.test(error.message),
    );
    assert.throws(
      () => freezeSelectionTasks(dir, { tasks: [...makeSelectionTasks(), makeSelectionTasks()[0]], now: NOW }),
      (error) => error.code === 'SELECTION_TASKS_INVALID' && /重复 task_id/.test(error.message),
    );
    assert.deepEqual(parseEvidenceRef('page:coolant-spec'), { kind: 'page', id: 'coolant-spec', ref: 'page:coolant-spec' });
    assert.equal(parseEvidenceRef('doc:x'), null);

    const target = makeRealWorkspace(dir);
    const tasks = [
      { ...makeSelectionTasks()[0], required_evidence: ['page:stabilizer-bushing', 'page:not-exists'] },
      makeSelectionTasks()[1],
      makeSelectionTasks()[2],
    ];
    const frozen = freezeSelectionTasks(target, { tasks, now: NOW });
    assert.equal(frozen.path, selectionTasksPath(target));
    assert.equal(frozen.counts.total, 3);
    const doc = loadSelectionTasks(target);
    assert.equal(doc.schema_version, SELECTION_TASKS_SCHEMA_VERSION);
    assert.equal(doc.tasks[0].required_evidence[0], 'page:stabilizer-bushing');
    assert.equal(doc.checksum, frozen.checksum);

    const store = loadStore(target);
    const scored = scoreSelectionTasks(doc, { store, claims: [], answers: null });
    // T01 存在率 1/2，T02/T03 各 1 → 平均 (0.5 + 1 + 1) / 3 ≈ 0.833
    assert.equal(scored.status, 'insufficient_data');
    assert.equal(scored.evidence_presence, 0.833);
    assert.deepEqual(scored.missing_evidence, [{ task_id: 'T01', ref: 'page:not-exists' }]);
    assert.equal(scored.expert_consistency, null);
    assert.equal(scored.total_tasks, 3);
    assert.equal(scored.answered_tasks, 0);

    const answered = scoreSelectionTasks(doc, { store, claims: [], answers: makeAnswers() });
    assert.equal(answered.status, 'complete');
    assert.equal(answered.expert_consistency, 1);
    // T01 引用 2 条需求证据中的 1 条（0.5）、T02 未引用（0）、T03 全部引用（1）→ 平均 0.5
    assert.equal(answered.citation_coverage, 0.5);
    assert.equal(answered.answered_tasks, 3);

    // 任务数 < 3 → insufficient_data（即使给了 answers）
    const tiny = freezeSelectionTasks(target, { tasks: makeSelectionTasks().slice(0, SELECTION_MIN_TASKS - 1), now: NOW });
    const tinyDoc = loadSelectionTasks(target);
    const tinyScore = scoreSelectionTasks(tinyDoc, { store, claims: [], answers: makeAnswers() });
    assert.equal(tinyScore.status, 'insufficient_data');
    assert.equal(tinyScore.total_tasks, 2);
    assert.equal(tiny.counts.total, 2);

    // 篡改任务集 → checksum 失败
    const tampered = readJson(selectionTasksPath(target));
    tampered.tasks[0].expected_next_action = 'escalate';
    writeJson(selectionTasksPath(target), tampered);
    assert.throws(
      () => loadSelectionTasks(target),
      (error) => error.code === 'SELECTION_TASKS_CHECKSUM_MISMATCH',
    );
  });
});

test('CLI：默认无参数模式保持原输出，且不创建评测报告目录', async () => {
  await withWork(async (dir) => {
    const result = runCli(['--work', dir]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /查询/);
    assert.match(result.stdout, /Top-3/);
    assert.ok(result.stdout.includes('"hit_rate": 0.833'));
    assert.equal(fs.existsSync(path.join(workPaths(dir).state, 'eval-latest.json')), true);
    const latest = readJson(path.join(workPaths(dir).state, 'eval-latest.json'));
    assert.equal(latest.totals.queries, 24);
    // 默认零额外文件：不创建 eval/reports、views/smartness、views/knowledge-pack
    assert.equal(fs.existsSync(path.join(workPaths(dir).eval, 'reports')), false);
    assert.equal(fs.existsSync(path.join(workPaths(dir).viewsDir, 'smartness')), false);
    assert.equal(fs.existsSync(path.join(workPaths(dir).viewsDir, 'knowledge-pack')), false);
  });
});

test('CLI：--workspace real 输出 pending_validation（退出码 0）且 --json 可解析', async () => {
  await withWork(async (dir) => {
    const result = runCli(['--work', dir, '--workspace', 'real', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /pending_validation/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.track, 'real');
    assert.equal(report.degradation_level, 'L3');
    assert.equal(report.status, 'pending_validation');
    assert.equal(report.queries.hit_rate, null);
    assert.equal(fs.existsSync(path.join(path.resolve(dir), 'eval', 'reports', 'real', 'latest.json')), true);
    assert.equal(fs.existsSync(path.join(workPaths(dir).reports, 'final.json')), false);
  });
});

test('CLI：--workspace <path> 打印摘要并写入 real 轨道报告', async () => {
  await withWork(async (dir) => {
    const target = makeRealWorkspace(dir);
    const result = runCli(['--work', dir, '--workspace', target]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /轨道：real/);
    assert.match(result.stdout, /降级等级：L2/);
    assert.match(result.stdout, /状态：complete/);
    assert.match(result.stdout, /样本：页面 14/);
    assert.match(result.stdout, /未冻结盲标缺口集/);
    assert.equal(fs.existsSync(path.join(path.resolve(dir), 'eval', 'reports', 'real', 'latest.md')), true);
    const stored = loadEvalReport(dir, { track: 'real' });
    assert.equal(stored.degradation_level, 'L2');
    assert.equal(stored.workspace_path, path.resolve(target));
  });
});

test('CLI：--freeze-labels 冻结并打印 checksum；非法 workspace 退出码 1', async () => {
  await withWork(async (dir) => {
    const target = makeRealWorkspace(dir);
    const labelsFile = path.join(dir, 'raw-labels.json');
    writeJson(labelsFile, makeLabels({ positives: 5, negatives: 5 }));
    const result = runCli(['--work', dir, '--freeze-labels', '--workspace', target, '--labels', labelsFile]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /checksum: sha256:/);
    assert.equal(fs.existsSync(gapLabelsPath(target)), true);
    const doc = loadGapLabels(target);
    assert.equal(doc.labels.length, 10);
    assert.equal(resolveEvalWorkspace(dir, { workspace: 'real' }).has_gap_labels, true);

    assert.equal(runCli(['--work', dir, '--freeze-labels', '--workspace', target]).status, 1);
    const invalid = runCli(['--work', dir, '--workspace', '../outside']);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /评测命令失败/);
    const missingValue = runCli(['--work', dir, '--workspace']);
    assert.equal(missingValue.status, 1);
  });
});
