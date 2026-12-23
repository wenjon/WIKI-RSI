/**
 * B1 D8 运营大盘（views/ops）测试。
 *
 * 覆盖：显式构建/只读读取、8 指标口径、event_id 去重、最小聚合组抑制、
 * space/role ACL、幂等与 checksums、stale 标记、分母 0、G9 口径 parity、CLI。
 * 测试只用临时工作区手写状态与事件，不依赖 ensureWork / Git，也不触碰并行代理的模块。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildOpsDashboard,
  readOpsDashboard,
  computeOpsMetrics,
  opsViewPaths,
  OPS_METRIC_KEYS,
  OPS_ADOPTION_METRIC_KEYS,
  OPS_QUALITY_METRIC_KEYS,
  OPS_DEFINITION_VERSION,
} from '../src/lib/ops-metrics.mjs';
import { computeMetrics, computeDecisionAdoption } from '../src/lib/metrics.mjs';
import { actorKeyHash } from '../src/lib/usage-events.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const workDirs = new Set();

test.after(() => {
  for (const dir of workDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响断言结果。
    }
  }
});

function makeWorkDir(prefix = 'wiki-rsi-ops') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  workDirs.add(dir);
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  return dir;
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function writeJsonFile(dir, relative, value) {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, jsonText(value), 'utf8');
}

function writeText(dir, relative, text) {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function writeEvents(dir, rows) {
  writeText(dir, 'state/usage-events.jsonl', `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function appendEvents(dir, rows) {
  fs.appendFileSync(path.join(dir, 'state', 'usage-events.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function usersFixture(actors, spaces) {
  return { version: 2, default_role: 'system', actors, spaces };
}

function spaceAcl({ grants = [], admins = [] } = {}) {
  return { admins, members: [], business_grants: grants };
}

function sha256OfFile(file) {
  return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
}

/** 一天内的稳定时间戳，window 由数据截止时间反推，测试间无真实时钟依赖。 */
function sampleAt(hour) {
  return `2026-12-18T${String(hour).padStart(2, '0')}:00:00.000Z`;
}

function assertMetric(metric, { value, numerator, denominator, insufficient = false, suppressed = false, reason = null }) {
  assert.equal(metric.definition_version, OPS_DEFINITION_VERSION);
  assert.equal(metric.value, value);
  assert.equal(metric.numerator, numerator);
  assert.equal(metric.denominator, denominator);
  assert.equal(metric.insufficient_data, insufficient);
  assert.equal(metric.suppressed, suppressed);
  if (reason !== undefined) assert.equal(metric.reason, reason);
  assert.equal(typeof metric.label, 'string');
}

/** 全量指标夹具：覆盖 8 个指标的分母 > 0 路径。 */
function seedRichWork(dir) {
  const at = sampleAt;
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [
      { id: 'owner', name: '负责人', role: 'system' },
      { id: 'b1', name: '业务1', role: 'business' },
      { id: 'b2', name: '业务2', role: 'business' },
      { id: 'b3', name: '业务3', role: 'business' },
      { id: 'b4', name: '业务4', role: 'business' },
      { id: 'b5', name: '业务5', role: 'business' },
    ],
    { root: spaceAcl({ grants: ['b1', 'b2', 'b3', 'b4', 'b5'], admins: ['owner'] }) },
  ));
  writeEvents(dir, [
    { event_id: 'e1', event_type: 'query_result', occurred_at: at(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', success: true, coverage_gap: false },
    { event_id: 'e2', event_type: 'query_result', occurred_at: at(2), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b2', success: true, coverage_gap: false },
    { event_id: 'e3', event_type: 'query_result', occurred_at: at(3), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b3', success: false, coverage_gap: true },
    { event_id: 'e4', event_type: 'task_outcome', occurred_at: at(4), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true, outcome: 'success' },
    { event_id: 'e5', event_type: 'task_outcome', occurred_at: at(5), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b2', agent_id: 'agent-b', success: false, outcome: 'abandoned' },
    { event_id: 'e6', event_type: 'task_outcome', occurred_at: at(6), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a', success: true, outcome: 'success' },
    { event_id: 'e7', event_type: 'citation_event', occurred_at: at(6), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a' },
    { event_id: 'e8', event_type: 'citation_event', occurred_at: at(7), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a' },
    { event_id: 'e9', event_type: 'citation_event', occurred_at: at(8), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a' },
    { event_id: 'e10', event_type: 'citation_event', occurred_at: at(9), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-b' },
    { event_id: 'e11', event_type: 'agent_step', occurred_at: at(9), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a', llm_ungrounded_citation: true },
    { event_id: 'e12', event_type: 'agent_step', occurred_at: at(10), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a', llm_ungrounded_citation: false },
    { event_id: 'e13', event_type: 'deliverable_feedback', occurred_at: at(10), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b1', deliverable_id: 'd1', deliverable_version: '1', decision: 'adopted' },
    { event_id: 'e14', event_type: 'deliverable_feedback', occurred_at: at(11), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b2', deliverable_id: 'd2', deliverable_version: '1', decision: 'rejected' },
    { event_id: 'e15', event_type: 'deliverable_feedback', occurred_at: at(11), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b3', deliverable_id: 'd3', deliverable_version: '1', decision: 'partially_adopted' },
    { event_id: 'e16', event_type: 'deliverable_feedback', occurred_at: at(12), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b4', deliverable_id: 'd2', deliverable_version: '1', decision: 'adopted' },
  ]);
  writeJsonFile(dir, 'state/decision-window.json', {
    version: 1,
    updated_at: at(12),
    items: {
      w1: { state: 'decided', decision: { status: 'approve', at: at(5), actor: 'owner' } },
      w2: { state: 'decided', decision: { status: 'modify', at: at(6), actor: 'owner' } },
      w3: { state: 'decided', decision: { status: 'reject', at: at(7), actor: 'owner' } },
      w4: { state: 'decided', decision: { status: 'ignore', at: at(8), actor: 'owner' } },
    },
  });
  writeJsonFile(dir, 'state/material-requests.json', {
    version: 1,
    requests: [
      { request_id: 'r1', status: 'linked', created_at: at(2), created_by: 'b1', history: [{ status: 'linked', at: at(4) }] },
      { request_id: 'r2', status: 'linked', created_at: at(3), created_by: 'b2', history: [{ status: 'linked', at: at(5) }] },
      { request_id: 'r3', status: 'requested', created_at: at(4), created_by: 'b3', history: [] },
      { request_id: 'r4', status: 'notified', created_at: at(5), created_by: 'b4', history: [] },
    ],
  });
  writeJsonFile(dir, 'state/agent-registry.json', {
    version: 1,
    agents: [{ agent_id: 'agent-a', enabled: true }, { agent_id: 'agent-b', enabled: true }],
  });
  writeJsonFile(dir, 'staging/c1.json', { candidate_id: 'c1', status: 'approved', created_at: at(3) });
  writeJsonFile(dir, 'staging/c2.json', { candidate_id: 'c2', status: 'pending', created_at: at(4) });
  writeJsonFile(dir, 'staging/c3.json', { candidate_id: 'c3', status: 'approved', created_at: at(5) });
  writeJsonFile(dir, 'reviews/rv1.json', { candidate_id: 'c3', verdict: 'approve', decided_at: at(6) });
  return { at };
}

test('readOpsDashboard 在未显式构建时返回 built:false 且不创建 views/ops', () => {
  const dir = makeWorkDir('ops-unbuilt');
  const result = readOpsDashboard(dir);
  assert.equal(result.built, false);
  assert.equal(result.reason, 'views_missing');
  assert.equal(fs.existsSync(opsViewPaths(dir).dir), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'state')), []);
});

test('空工作区显式构建：8 指标全部样本不足，绝不伪造 0', () => {
  const dir = makeWorkDir('ops-empty');
  const built = buildOpsDashboard(dir, { period: '7d' });
  assert.equal(built.built, true);
  const paths = opsViewPaths(dir);
  assert.deepEqual(
    fs.readdirSync(paths.dir).sort(),
    ['adoption.json', 'manifest.json', 'quality.json', 'summary.md'],
  );
  assert.equal(built.manifest.definition_version, OPS_DEFINITION_VERSION);
  assert.equal(built.manifest.min_cohort, 5);
  assert.equal(built.manifest.metric_keys.length, 8);
  assert.deepEqual(Object.keys(built.adoption.metrics), OPS_ADOPTION_METRIC_KEYS);
  assert.deepEqual(Object.keys(built.quality.metrics), OPS_QUALITY_METRIC_KEYS);
  assert.equal(built.metrics.human_active_rate.value, null);
  assert.equal(built.metrics.human_active_rate.reason, 'source_missing:users.json');
  assert.equal(built.metrics.agent_active_rate.value, null);
  assert.equal(built.metrics.agent_active_rate.reason, 'source_missing:agent-registry');
  for (const key of ['candidate_adoption_rate', 'decision_adoption_rate', 'deliverable_adoption_rate', 'material_completion_rate', 'ungrounded_citation_rate', 'task_success_rate']) {
    assert.equal(built.metrics[key].value, null, `${key} 无数据应为 null`);
    assert.equal(built.metrics[key].insufficient_data, true, `${key} 应标 insufficient_data`);
  }
  const summary = fs.readFileSync(paths.summary, 'utf8');
  assert.match(summary, /样本不足/);
  assert.match(summary, /不提供单一综合分/);
  assert.match(summary, /文件不存在（采样未启用）/);
  // 构建只写派生视图，不创建任何事实源（尤其不创建 usage-events.jsonl）。
  assert.deepEqual(fs.readdirSync(path.join(dir, 'state')), []);
  const read = readOpsDashboard(dir, { period: '7d' });
  assert.equal(read.built, true);
  assert.equal(read.source, 'views');
  assert.equal(read.quality.metrics.task_success_rate.value, null);
  assert.equal(read.metrics.task_success_rate.value, null);
  assert.deepEqual(read.cohorts, []);
  assert.equal(read.data_health.usage_events.exists, false);
});

test('8 指标计算口径与窗口来自数据截止时间', () => {
  const dir = makeWorkDir('ops-values');
  const { at } = seedRichWork(dir);
  const built = buildOpsDashboard(dir, { period: '7d', min_cohort: 1 });
  assert.equal(built.data_cutoff, at(12));
  assert.equal(built.window.period, '7d');
  assert.equal(built.window.end, at(12));
  assert.equal(built.window.start, '2026-12-11T12:00:00.000Z');
  assertMetric(built.metrics.human_active_rate, { value: 0.8, numerator: 4, denominator: 5 });
  assertMetric(built.metrics.agent_active_rate, { value: 0.5, numerator: 1, denominator: 2 });
  assertMetric(built.metrics.candidate_adoption_rate, { value: 0.667, numerator: 2, denominator: 3 });
  assertMetric(built.metrics.decision_adoption_rate, { value: 0.333, numerator: 1, denominator: 3 });
  assertMetric(built.metrics.deliverable_adoption_rate, { value: 0.667, numerator: 2, denominator: 3 });
  assertMetric(built.metrics.material_completion_rate, { value: 0.5, numerator: 2, denominator: 4 });
  assertMetric(built.metrics.ungrounded_citation_rate, { value: 0.25, numerator: 1, denominator: 4 });
  assertMetric(built.metrics.task_success_rate, { value: 0.667, numerator: 2, denominator: 3 });
  assert.deepEqual(built.metrics.decision_adoption_rate.breakdown, { approve: 1, modify: 1, reject: 1, ignore: 1 });
  assert.deepEqual(built.metrics.deliverable_adoption_rate.breakdown, { adopted: 2, partially_adopted: 1, rejected: 0 });
  // 同一成品的重复反馈按 deliverable_id+version 去重，后到的 adopted 覆盖 rejected。
  assert.equal(built.metrics.deliverable_adoption_rate.denominator, 3);
  for (const key of OPS_METRIC_KEYS) {
    assert.deepEqual(built.metrics[key].window, built.window, `${key} 必须带统一窗口`);
    assert.equal(built.manifest.definitions[key].numerator.length > 0, true);
    assert.equal(built.manifest.definitions[key].definition_version, OPS_DEFINITION_VERSION);
  }
  const cohorts = built.cohorts;
  assert.equal(cohorts.length, 3);
  const portal = cohorts.find((cohort) => cohort.space === 'root' && cohort.role === 'business' && cohort.channel === 'portal');
  assert.equal(portal.cohort_size, 5);
  assert.equal(portal.metrics.task_success_rate.numerator, 1);
  assert.equal(portal.metrics.task_success_rate.denominator, 2);
});

test('event_id 去重与非法行：重复事件不翻倍，非法行计入 partial', () => {
  const dir = makeWorkDir('ops-dedupe');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [{ id: 'b1', name: '业务1', role: 'business' }],
    { root: spaceAcl({ grants: ['b1'] }) },
  ));
  const rows = [
    { event_id: 'dup', event_type: 'task_outcome', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true },
    { event_id: 'dup', event_type: 'task_outcome', occurred_at: sampleAt(2), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true },
    { event_id: 'other', event_type: 'task_outcome', occurred_at: sampleAt(3), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true },
  ];
  writeText(dir, 'state/usage-events.jsonl', `${rows.map((row) => JSON.stringify(row)).join('\n')}\n{not-json\n`);
  const built = buildOpsDashboard(dir, { period: '7d', min_cohort: 1 });
  assert.equal(built.metrics.task_success_rate.numerator, 2);
  assert.equal(built.metrics.task_success_rate.denominator, 2);
  assert.equal(built.metrics.human_active_rate.value, 1);
  assert.equal(built.data_health.usage_events.deduplicated, 1);
  assert.equal(built.data_health.usage_events.invalid_lines, 1);
  assert.equal(built.partial, true);
  assert.match(built.partial_reasons.join(' '), /usage-events-invalid-lines:1/);
  assert.equal(built.manifest.partial, true);
  assert.match(fs.readFileSync(opsViewPaths(dir).summary, 'utf8'), /非法行 1/);
});

test('最小聚合组 <5 只显示 <5，保留原始分子/分母；min_cohort=1 不抑制', () => {
  const dir = makeWorkDir('ops-cohort');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [{ id: 'b1', name: '业务1', role: 'business' }],
    { root: spaceAcl({ grants: ['b1'] }) },
  ));
  writeEvents(dir, [1, 2, 3].map((hour) => ({
    event_id: `t${hour}`,
    event_type: 'task_outcome',
    occurred_at: sampleAt(hour),
    space_id: 'root',
    role: 'business',
    channel: 'portal',
    actor_key: 'b1',
    agent_id: 'agent-a',
    success: true,
  })));
  const suppressedBuild = buildOpsDashboard(dir);
  const suppressed = suppressedBuild.metrics.task_success_rate;
  assert.equal(suppressed.value, null);
  assert.equal(suppressed.suppressed, true);
  assert.equal(suppressed.insufficient_data, false);
  assert.equal(suppressed.display, '<5');
  assert.equal(suppressed.numerator, 3);
  assert.equal(suppressed.denominator, 3);
  assert.equal(suppressed.raw_value, 1);
  const cohort = suppressedBuild.cohorts[0];
  assert.equal(cohort.suppressed, true);
  assert.equal(cohort.display, '<5');
  assert.equal(cohort.metrics.task_success_rate.display, '<5');
  assert.match(fs.readFileSync(opsViewPaths(dir).summary, 'utf8'), /<5/);
  const visibleBuild = buildOpsDashboard(dir, { min_cohort: 1 });
  const visible = visibleBuild.metrics.task_success_rate;
  assert.equal(visible.suppressed, false);
  assert.equal(visible.value, 1);
  assert.equal(visible.display, '100.0%');
  assert.equal(visibleBuild.manifest.min_cohort, 1);
});

test('空间 ACL：business 只算授权空间，system 全量；只读重算不写盘', () => {
  const dir = makeWorkDir('ops-acl');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [
      { id: 'owner', name: '负责人', role: 'business' },
      { id: 'b2', name: '业务2', role: 'business' },
      { id: 'f1', name: '财务业务', role: 'business' },
      { id: 'admin1', name: '空间管理员', role: 'system' },
    ],
    {
      root: spaceAcl({ grants: ['owner', 'b2'] }),
      thermal: spaceAcl({ grants: ['owner'], admins: ['admin1'] }),
      finance: spaceAcl({ grants: ['f1'] }),
    },
  ));
  writeEvents(dir, [
    { event_id: 'a1', event_type: 'task_outcome', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'owner', agent_id: 'agent-a', success: true },
    { event_id: 'a2', event_type: 'task_outcome', occurred_at: sampleAt(2), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b2', agent_id: 'agent-a', success: false },
    { event_id: 'a3', event_type: 'task_outcome', occurred_at: sampleAt(3), space_id: 'thermal', role: 'business', channel: 'portal', actor_key: 'owner', agent_id: 'agent-a', success: true },
    { event_id: 'a4', event_type: 'task_outcome', occurred_at: sampleAt(4), space_id: 'finance', role: 'business', channel: 'portal', actor_key: 'f1', agent_id: 'agent-a', success: true },
  ]);
  const systemBuild = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(systemBuild.metrics.task_success_rate.denominator, 4);
  assert.equal(systemBuild.acl.allowed_spaces, null);
  const manifestFile = opsViewPaths(dir).manifest;
  const bytesBefore = fs.readFileSync(manifestFile);
  const businessRead = readOpsDashboard(dir, { period: '7d', role: 'business', actor: 'owner' });
  assert.equal(businessRead.built, true);
  assert.equal(businessRead.source, 'recomputed');
  assert.equal(businessRead.metrics.task_success_rate.denominator, 3);
  assert.deepEqual(businessRead.acl.allowed_spaces, ['root', 'thermal']);
  assert.deepEqual(fs.readFileSync(manifestFile), bytesBefore, '只读读取不得改写已构建视图');
  const businessBuild = buildOpsDashboard(dir, { period: '7d', min_cohort: 1, role: 'business', actor: 'owner' });
  assert.equal(businessBuild.metrics.task_success_rate.denominator, 3);
  assert.equal(businessBuild.metrics.human_active_rate.denominator, 2);
  assert.deepEqual(businessBuild.manifest.acl.allowed_spaces, ['root', 'thermal']);
  assert.equal(businessBuild.data_health.usage_events.acl_denied, 1);
});

test('space_admin 与 --space 过滤；未知 actor 默认拒绝（不回落到全量）', () => {
  const dir = makeWorkDir('ops-space');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [
      { id: 'owner', name: '负责人', role: 'system' },
      { id: 'admin1', name: '空间管理员', role: 'system' },
      { id: 'b1', name: '业务1', role: 'business' },
      { id: 'b2', name: '业务2', role: 'business' },
    ],
    {
      root: spaceAcl({ grants: ['b1'], admins: ['owner'] }),
      thermal: spaceAcl({ grants: ['b2'], admins: ['admin1'] }),
    },
  ));
  writeEvents(dir, [
    { event_id: 's1', event_type: 'task_outcome', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true },
    { event_id: 's2', event_type: 'task_outcome', occurred_at: sampleAt(2), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: false },
    { event_id: 's3', event_type: 'task_outcome', occurred_at: sampleAt(3), space_id: 'thermal', role: 'business', channel: 'portal', actor_key: 'b2', agent_id: 'agent-a', success: true },
    { event_id: 's4', event_type: 'task_outcome', occurred_at: sampleAt(4), space_id: 'thermal', role: 'business', channel: 'portal', actor_key: 'b2', agent_id: 'agent-a', success: true },
    { event_id: 's5', event_type: 'task_outcome', occurred_at: sampleAt(5), space_id: 'thermal', role: 'business', channel: 'portal', actor_key: 'b2', agent_id: 'agent-a', success: true },
  ]);
  const systemSpace = buildOpsDashboard(dir, { min_cohort: 1, space: 'thermal' });
  assert.deepEqual(systemSpace.acl.allowed_spaces, ['thermal']);
  assert.equal(systemSpace.metrics.task_success_rate.denominator, 3);
  const adminBuild = buildOpsDashboard(dir, { min_cohort: 1, role: 'space_admin', actor: 'admin1', space: 'thermal' });
  assert.deepEqual(adminBuild.acl.allowed_spaces, ['thermal']);
  assert.equal(adminBuild.metrics.task_success_rate.denominator, 3);
  const ghostBuild = buildOpsDashboard(dir, { min_cohort: 1, role: 'business', actor: 'ghost' });
  assert.deepEqual(ghostBuild.acl.allowed_spaces, []);
  assert.equal(ghostBuild.metrics.task_success_rate.denominator, 0);
  assert.equal(ghostBuild.metrics.task_success_rate.insufficient_data, true);
  assert.match(ghostBuild.acl.default_deny_reason, /未知 actor/);
});

test('幂等构建：同输入两次输出逐字节一致，无生成时间戳，checksums 与字节匹配', () => {
  const dir = makeWorkDir('ops-idempotent');
  seedRichWork(dir);
  buildOpsDashboard(dir, { period: '7d', min_cohort: 1 });
  const paths = opsViewPaths(dir);
  const snapshot = Object.fromEntries(['adoption.json', 'quality.json', 'summary.md', 'manifest.json']
    .map((name) => [name, fs.readFileSync(path.join(paths.dir, name))]));
  const rebuilt = buildOpsDashboard(dir, { period: '7d', min_cohort: 1 });
  assert.deepEqual(rebuilt.stale_metrics, []);
  for (const name of ['adoption.json', 'quality.json', 'summary.md', 'manifest.json']) {
    assert.deepEqual(fs.readFileSync(path.join(paths.dir, name)), snapshot[name], `${name} 应逐字节一致`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(paths.dir, 'manifest.json'), 'utf8'));
  const manifestText = fs.readFileSync(path.join(paths.dir, 'manifest.json'), 'utf8');
  assert.equal(manifestText.includes('generated_at'), false);
  assert.equal(manifestText.includes('built_at'), false);
  assert.equal(typeof manifest.checksums['adoption.json'], 'string');
  assert.equal(manifest.checksums['adoption.json'], sha256OfFile(path.join(paths.dir, 'adoption.json')));
  assert.equal(manifest.checksums['quality.json'], sha256OfFile(path.join(paths.dir, 'quality.json')));
  assert.equal(manifest.checksums['summary.md'], sha256OfFile(path.join(paths.dir, 'summary.md')));
});

test('事件或状态变化后只读标 stale，重建后清除；读取不改写视图', () => {
  const dir = makeWorkDir('ops-stale');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [{ id: 'b1', name: '业务1', role: 'business' }],
    { root: spaceAcl({ grants: ['b1'] }) },
  ));
  writeEvents(dir, [
    { event_id: 'q1', event_type: 'task_outcome', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true },
    { event_id: 'q2', event_type: 'task_outcome', occurred_at: sampleAt(2), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: false },
  ]);
  const built = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.deepEqual(built.stale_metrics, []);
  const manifestFile = opsViewPaths(dir).manifest;
  const bytesBefore = fs.readFileSync(manifestFile);
  appendEvents(dir, [{ event_id: 'q3', event_type: 'task_outcome', occurred_at: sampleAt(3), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true }]);
  const read = readOpsDashboard(dir, { period: '7d' });
  assert.equal(read.stale, true);
  const expected = ['human_active_rate', 'agent_active_rate', 'deliverable_adoption_rate', 'ungrounded_citation_rate', 'task_success_rate'];
  assert.deepEqual([...read.stale_metrics].sort(), [...expected].sort());
  assert.equal(read.stale_metrics.includes('candidate_adoption_rate'), false);
  assert.deepEqual(fs.readFileSync(manifestFile), bytesBefore);
  const rebuilt = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.deepEqual([...rebuilt.stale_metrics].sort(), [...expected].sort());
  assert.equal(rebuilt.metrics.task_success_rate.denominator, 3);
  const after = readOpsDashboard(dir, { period: '7d' });
  assert.equal(after.stale, false);
  assert.deepEqual(after.stale_metrics, []);
});

test('分母为 0 的指标返回 null（决策窗口空 / 无 citation_event / 无 task_outcome）', () => {
  const dir = makeWorkDir('ops-zero');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [{ id: 'b1', name: '业务1', role: 'business' }],
    { root: spaceAcl({ grants: ['b1'] }) },
  ));
  writeEvents(dir, [
    { event_id: 'z1', event_type: 'query_result', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', success: true },
    { event_id: 'z2', event_type: 'deliverable_feedback', occurred_at: sampleAt(2), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b1', deliverable_id: 'd1', deliverable_version: '1', decision: 'rejected' },
  ]);
  const built = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(built.metrics.human_active_rate.value, 1);
  for (const key of ['task_success_rate', 'ungrounded_citation_rate', 'decision_adoption_rate', 'candidate_adoption_rate', 'material_completion_rate']) {
    assert.equal(built.metrics[key].value, null, `${key} 分母为 0 应为 null`);
    assert.equal(built.metrics[key].insufficient_data, true);
    assert.equal(built.metrics[key].display, '样本不足');
  }
  // 有显式 rejected 反馈时成品采纳率是真实的 0（分母 1），不是 null。
  assert.equal(built.metrics.deliverable_adoption_rate.value, 0);
  assert.equal(built.metrics.deliverable_adoption_rate.denominator, 1);
});

test('deliverable_feedback 按标准 decision/version 字段读取，并兼容旧字段别名', () => {
  const dir = makeWorkDir('ops-deliverable-fields');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [{ id: 'b1', name: '业务1', role: 'business' }],
    { root: spaceAcl({ grants: ['b1'] }) },
  ));
  // 标准 D6 字段名：version + decision；同一成品两个版本各自算一次显式反馈。
  writeEvents(dir, [
    { event_id: 'df1', event_type: 'deliverable_feedback', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b1', deliverable_id: 'd1', version: '1', decision: 'rejected' },
    { event_id: 'df2', event_type: 'deliverable_feedback', occurred_at: sampleAt(2), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b1', deliverable_id: 'd1', version: '2', decision: 'adopted' },
    // 同时出现标准名与旧别名时，以标准 decision/version 为准。
    { event_id: 'df3', event_type: 'deliverable_feedback', occurred_at: sampleAt(3), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b1', deliverable_id: 'd2', version: '2', decision: 'rejected', deliverable_version: '1', deliverable_decision: 'adopted' },
  ]);
  const standard = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(standard.metrics.deliverable_adoption_rate.numerator, 1);
  assert.equal(standard.metrics.deliverable_adoption_rate.denominator, 3);
  assert.equal(standard.metrics.deliverable_adoption_rate.value, 0.333);
  assert.deepEqual(standard.metrics.deliverable_adoption_rate.breakdown, { adopted: 1, partially_adopted: 0, rejected: 2 });
  // 旧字段别名（deliverable_decision/deliverable_version）仍可读，便于迁移旧夹具。
  writeEvents(dir, [
    { event_id: 'df4', event_type: 'deliverable_feedback', occurred_at: sampleAt(4), space_id: 'root', role: 'business', channel: 'deliverable', actor_key: 'b1', deliverable_id: 'd3', deliverable_version: '1', deliverable_decision: 'adopted' },
  ]);
  const legacy = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(legacy.metrics.deliverable_adoption_rate.numerator, 1);
  assert.equal(legacy.metrics.deliverable_adoption_rate.denominator, 1);
  assert.equal(legacy.metrics.deliverable_adoption_rate.value, 1);
});

test('G9 口径 parity：候选采纳率与 computeMetrics 一致，决策全量复用 computeDecisionAdoption', () => {
  const dir = makeWorkDir('ops-parity');
  const candidates = [
    { candidate_id: 'c1', gap_id: 'g1', status: 'approved', created_at: sampleAt(1) },
    { candidate_id: 'c2', gap_id: 'g2', status: 'pending', created_at: sampleAt(2) },
    { candidate_id: 'c3', gap_id: 'g3', status: 'applied', created_at: sampleAt(3) },
  ];
  const reviews = [{ candidate_id: 'c2', verdict: 'modify', decided_at: sampleAt(4) }];
  for (const candidate of candidates) writeJsonFile(dir, `staging/${candidate.candidate_id}.json`, candidate);
  for (const review of reviews) writeJsonFile(dir, `reviews/${review.candidate_id}.json`, review);
  writeJsonFile(dir, 'state/decision-window.json', {
    version: 1,
    updated_at: sampleAt(10),
    items: {
      w1: { state: 'decided', decision: { status: 'approve', at: sampleAt(5) } },
      w2: { state: 'decided', decision: { status: 'modify', at: sampleAt(6) } },
      w3: { state: 'decided', decision: { status: 'reject', at: sampleAt(7) } },
      w4: { state: 'decided', decision: { status: 'ignore', at: sampleAt(8) } },
    },
  });
  const built = buildOpsDashboard(dir, { period: 'all', min_cohort: 1 });
  const g9 = computeMetrics({
    truth: { defects: [] },
    gaps: [],
    candidates,
    reviews,
    queryEval: { totals: {} },
  });
  assert.equal(built.metrics.candidate_adoption_rate.numerator, g9.candidate_approved_count);
  assert.equal(built.metrics.candidate_adoption_rate.denominator, g9.proposal_count);
  assert.equal(built.metrics.candidate_adoption_rate.value, g9.candidate_adoption_rate);
  const decision = computeDecisionAdoption(dir);
  assert.equal(built.metrics.decision_adoption_rate.numerator, decision.decision_approved_count);
  assert.equal(built.metrics.decision_adoption_rate.denominator, decision.decision_denominator);
  assert.equal(built.metrics.decision_adoption_rate.value, decision.decision_adoption_rate);
  assert.deepEqual(built.metrics.decision_adoption_rate.breakdown, {
    approve: 1,
    modify: 1,
    reject: 1,
    ignore: 1,
  });
  assert.equal(built.window.start, null);
  assert.equal(built.window.period, 'all');
});

test('Agent 活跃率：注册表缺失为 null，启用/活跃口径为 1/2；非法注册表计入 partial', () => {
  const dir = makeWorkDir('ops-agent');
  writeEvents(dir, [
    { event_id: 'g1', event_type: 'task_outcome', occurred_at: sampleAt(1), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a', success: true },
    { event_id: 'g2', event_type: 'task_outcome', occurred_at: sampleAt(2), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-a', success: true },
    { event_id: 'g3', event_type: 'task_outcome', occurred_at: sampleAt(3), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-b', success: false },
    { event_id: 'g4', event_type: 'task_outcome', occurred_at: sampleAt(4), space_id: 'root', role: 'agent', channel: 'agent', agent_id: 'agent-c', success: true },
  ]);
  const missing = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(missing.metrics.agent_active_rate.value, null);
  assert.equal(missing.metrics.agent_active_rate.denominator, null);
  assert.equal(missing.metrics.agent_active_rate.reason, 'source_missing:agent-registry');
  writeJsonFile(dir, 'state/agent-registry.json', {
    version: 1,
    agents: [
      { agent_id: 'agent-a', enabled: true },
      { agent_id: 'agent-b', enabled: true },
      { agent_id: 'agent-c', enabled: false },
    ],
  });
  const registered = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(registered.metrics.agent_active_rate.numerator, 1);
  assert.equal(registered.metrics.agent_active_rate.denominator, 2);
  assert.equal(registered.metrics.agent_active_rate.value, 0.5);
  assert.equal(registered.metrics.agent_active_rate.insufficient_data, false);
  writeText(dir, 'state/agent-registry.json', '{broken-json\n');
  const invalid = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(invalid.metrics.agent_active_rate.value, null);
  assert.equal(invalid.metrics.agent_active_rate.reason, 'source_missing:agent-registry');
  assert.match(invalid.partial_reasons.join(' '), /agent-registry-invalid/);
});

test('人类活跃率：users.json 缺失→null；授权业务用户匹配；actor_key 无法归因→null 不猜 0', () => {
  const dir = makeWorkDir('ops-human');
  writeEvents(dir, [
    { event_id: 'h1', event_type: 'query_result', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', success: true },
  ]);
  const missingUsers = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(missingUsers.metrics.human_active_rate.value, null);
  assert.equal(missingUsers.metrics.human_active_rate.reason, 'source_missing:users.json');
  assert.equal(missingUsers.metrics.human_active_rate.denominator, null);
  assert.equal(missingUsers.data_health.missing_sources.includes('state/users.json'), true);
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [
      { id: 'b1', name: '业务1', role: 'business' },
      { id: 'b2', name: '业务2', role: 'business' },
    ],
    { root: spaceAcl({ grants: ['b1', 'b2'] }) },
  ));
  const matched = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(matched.metrics.human_active_rate.numerator, 1);
  assert.equal(matched.metrics.human_active_rate.denominator, 2);
  assert.equal(matched.metrics.human_active_rate.value, 0.5);
  assert.deepEqual(matched.metrics.human_active_rate.matched_actor_keys, ['b1']);
  // 事件被哈希/未知身份且没有任何可归因活动：返回 null + actor_key_unmapped，不显示 0%。
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [
      { id: 'u1', name: '用户1', role: 'business' },
      { id: 'u2', name: '用户2', role: 'business' },
    ],
    { root: spaceAcl({ grants: ['u1', 'u2'] }) },
  ));
  // 真实事件落盘的是 actor_key 短哈希：已授权用户必须能被哈希归因，而不是误判为“无法归因”。
  writeEvents(dir, [
    { event_id: 'h2', event_type: 'query_result', occurred_at: sampleAt(2), space_id: 'root', role: 'business', channel: 'portal', actor_key: actorKeyHash('u1'), success: true },
  ]);
  const hashed = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(hashed.metrics.human_active_rate.value, 0.5);
  assert.equal(hashed.metrics.human_active_rate.numerator, 1);
  assert.deepEqual(hashed.metrics.human_active_rate.matched_actor_keys, [actorKeyHash('u1')]);
  // 无法命中原有 actor（哈希或明文都不认识）时：null + actor_key_unmapped，不显示 0%。
  writeEvents(dir, [
    { event_id: 'h3', event_type: 'query_result', occurred_at: sampleAt(3), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'ffffffffffff', success: true },
  ]);
  const unmapped = buildOpsDashboard(dir, { min_cohort: 1 });
  assert.equal(unmapped.metrics.human_active_rate.value, null);
  assert.equal(unmapped.metrics.human_active_rate.reason, 'actor_key_unmapped');
  assert.equal(unmapped.metrics.human_active_rate.numerator, 0);
  assert.equal(unmapped.metrics.human_active_rate.denominator, 2);
  assert.equal(unmapped.metrics.human_active_rate.unmatched_actor_keys, 1);
});

test('CLI：中文摘要与 --json 可解析；非法 period 以 exit 1 拒绝且不写视图', () => {
  const dir = makeWorkDir('ops-cli');
  writeJsonFile(dir, 'state/users.json', usersFixture(
    [{ id: 'b1', name: '业务1', role: 'business' }],
    { root: spaceAcl({ grants: ['b1'] }) },
  ));
  writeEvents(dir, [
    { event_id: 'c1', event_type: 'task_outcome', occurred_at: sampleAt(1), space_id: 'root', role: 'business', channel: 'portal', actor_key: 'b1', agent_id: 'agent-a', success: true },
  ]);
  const script = path.join(REPO_ROOT, 'src', 'commands', 'dashboard.mjs');
  const jsonRun = spawnSync(process.execPath, [script, '--work', dir, '--period', '7d', '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const payload = JSON.parse(jsonRun.stdout);
  assert.equal(payload.built, true);
  assert.equal(payload.period, '7d');
  assert.equal(Object.keys(payload.metrics).length, 8);
  assert.equal(fs.existsSync(payload.paths.summary), true);
  assert.deepEqual(
    fs.readdirSync(opsViewPaths(dir).dir).sort(),
    ['adoption.json', 'manifest.json', 'quality.json', 'summary.md'],
  );
  const textRun = spawnSync(process.execPath, [script, '--work', dir], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(textRun.status, 0, textRun.stderr);
  assert.match(textRun.stdout, /运营大盘（7d）/);
  assert.match(textRun.stdout, /GET \/api\/dashboard/);
  const badDir = makeWorkDir('ops-cli-bad');
  const badRun = spawnSync(process.execPath, [script, '--work', badDir, '--period', '9d'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /OPS_PERIOD_INVALID|窗口 period 非法/);
  assert.equal(fs.existsSync(opsViewPaths(badDir).dir), false);
});

test('computeOpsMetrics 为纯计算：不写盘，可独立于构建调用', () => {
  const dir = makeWorkDir('ops-pure');
  seedRichWork(dir);
  const before = fs.readdirSync(dir).sort();
  const computed = computeOpsMetrics(dir, { period: '7d', min_cohort: 1 });
  assert.equal(computed.metrics.task_success_rate.denominator, 3);
  assert.equal(computed.definition_version, OPS_DEFINITION_VERSION);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.equal(fs.existsSync(opsViewPaths(dir).dir), false);
});
