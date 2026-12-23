/**
 * v1.0 阶段 B1：使用事件（usage-events）测试。
 *
 * 覆盖：默认关闭零文件、配置 schema、7 类事件白名单与枚举、敏感字段脱敏、
 * event_id 去重与确定性、写入失败隔离、夹具回放幂等、检测器输出结构、
 * gaps-live 合并、HTTP/CLI/agent-loop 埋点、保留期清理。
 *
 * 所有测试在临时工作区运行（ensureWork 建沙箱与 Git 基线），结束清理。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ensureWork, readJson, writeJson } from '../src/lib/state.mjs';
import { sha256Checksum } from '../src/lib/gap-labels.mjs';
import { runEnterpriseAgentLoop } from '../src/lib/agent-loop.mjs';
import {
  EVENT_TYPES,
  USAGE_DEFINITION_VERSION,
  actorKeyHash,
  loadUsageConfig,
  pruneUsageEvents,
  queryFeatureHash,
  readUsageEvents,
  readUsageErrors,
  recordUsage,
  usageEnabled,
  usagePaths,
  writeUsageConfig,
} from '../src/lib/usage-events.mjs';
import {
  USAGE_DETECTOR_COVERAGE,
  USAGE_DETECTOR_SYSTEM,
  buildUsageViews,
  runUsageDetectors,
} from '../src/lib/usage-detectors.mjs';

const FIXTURE_DIR = path.join('fixtures', 'usage-events');
const MIXED_FIXTURE = path.join(FIXTURE_DIR, 'mixed.jsonl');
const DUP_FIXTURE = path.join(FIXTURE_DIR, 'duplicate-id.jsonl');
const SENSITIVE_FIXTURE = path.join(FIXTURE_DIR, 'sensitive.jsonl');
const HEX16 = /^[0-9a-f]{16}$/;
const HEX12 = /^[0-9a-f]{12}$/;

function makeWorkDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-usage-'));
  ensureWork(dir, { reset: true });
  return dir;
}

function withWork(callback) {
  const dir = makeWorkDir();
  try {
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withEnabledWork(callback) {
  const dir = makeWorkDir();
  try {
    writeJson(usagePaths(dir).config, {
      version: 1,
      enabled: true,
      retention_days: null,
      sample_rate: 1,
      min_support: 2,
      spaces: null,
    });
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function usageFiles(dir) {
  const p = usagePaths(dir);
  return [p.config, p.events, p.errors, p.gapsView, p.systemView, p.contentErrorsView, p.manifest]
    .filter((file) => fs.existsSync(file));
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function copyFixture(dir, fixture = MIXED_FIXTURE) {
  fs.copyFileSync(fixture, usagePaths(dir).events);
}

function viewText(dir, name) {
  return fs.readFileSync(path.join(usagePaths(dir).viewsDir, name), 'utf8');
}

function readView(dir, name) {
  return JSON.parse(viewText(dir, name));
}

const baseQueryEvent = {
  event_type: 'query_result',
  occurred_at: '2026-12-20T00:00:00.000Z',
  space_id: 'root',
  actor_key: 'owner',
  query: '差速器异响如何排查？',
  coverage_gap: true,
  confidence: 0.2,
  evidence_score: 0.1,
};

test('默认关闭：ensureWork 后零文件，埋点与检测器都不落盘', () => withWork((dir) => {
  assert.equal(fs.existsSync(usagePaths(dir).config), false);
  assert.deepEqual(usageFiles(dir), []);
  assert.equal(fs.existsSync(path.join(dir, 'views', 'usage')), false);
  assert.equal(usageEnabled(dir), false);

  const result = recordUsage(baseQueryEvent, { workDir: dir });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'usage_disabled');
  assert.deepEqual(usageFiles(dir), []);
  assert.equal(fs.existsSync(path.join(dir, 'views', 'usage')), false);

  const detector = runUsageDetectors(dir);
  assert.equal(detector.status, 'disabled');
  assert.deepEqual(detector.writes, []);
  assert.deepEqual(usageFiles(dir), []);
  assert.equal(fs.existsSync(path.join(dir, 'state', 'usage-config.json')), false);
}));

test('配置 schema：缺省关闭、enabled 生效、坏配置 fail-closed', () => withWork((dir) => {
  const p = usagePaths(dir);
  const absent = loadUsageConfig(dir);
  assert.equal(absent.exists, false);
  assert.equal(absent.enabled, false);
  assert.equal(absent.min_support, 2);
  assert.equal(absent.sample_rate, 1);

  writeUsageConfig(dir, { enabled: true });
  const enabled = loadUsageConfig(dir);
  assert.equal(enabled.exists, true);
  assert.equal(enabled.valid, true);
  assert.equal(enabled.enabled, true);
  assert.equal(usageEnabled(dir), true);
  writeUsageConfig(dir, { enabled: false });
  assert.equal(usageEnabled(dir), false);

  writeJson(p.config, { version: 1, enabled: true, sample_rate: 1.5 });
  const bad = loadUsageConfig(dir);
  assert.equal(bad.valid, false);
  assert.equal(bad.enabled, false);
  assert.equal(usageEnabled(dir), false);
  assert.equal(recordUsage(baseQueryEvent, { workDir: dir }).reason, 'usage_disabled');

  writeJson(p.config, { version: 1, enabled: true, unknown_key: true });
  assert.equal(loadUsageConfig(dir).valid, false);

  fs.writeFileSync(p.config, '{ 损坏的 JSON');
  const broken = loadUsageConfig(dir);
  assert.equal(broken.valid, false);
  assert.equal(broken.enabled, false);
  assert.equal(recordUsage(baseQueryEvent, { workDir: dir }).reason, 'usage_disabled');
  assert.equal(fs.existsSync(p.events), false);
}));

test('事件 schema：7 类白名单接受，未知字段与非法枚举拒绝', () => withEnabledWork((dir) => {
  const accepted = [
    {
      event_type: 'query_result',
      occurred_at: '2026-12-20T00:00:00.000Z',
      space_id: 'root',
      actor_key: 'owner',
      role: 'business',
      channel: 'portal',
      query: '差速器异响如何排查？',
      confidence: 0.8,
      evidence_score: 0.7,
      coverage_gap: false,
      route_trace: { visited: 3, truncated: false, stop_reason: null },
      result_ids: ['page-differential'],
    },
    {
      event_type: 'answer_feedback',
      occurred_at: '2026-12-20T00:01:00.000Z',
      query: '差速器异响',
      helpful: true,
      reason_code: 'other',
      claim_id: 'claim-1',
    },
    {
      event_type: 'citation_event',
      occurred_at: '2026-12-20T00:02:00.000Z',
      query_hash: 'abcd1234abcd1234',
      page_id: 'page-differential',
      claim_id: 'claim-1',
      citation_missing: false,
      expanded_evidence: true,
    },
    {
      event_type: 'agent_step',
      occurred_at: '2026-12-20T00:03:00.000Z',
      tool_sequence: ['sync', 'detect'],
      duration_ms: 500,
      prune_reason: 'budget',
    },
    {
      event_type: 'task_outcome',
      occurred_at: '2026-12-20T00:04:00.000Z',
      success: true,
      status: 'success',
      duration_ms: 1000,
      stop_reason: 'converged',
    },
    {
      event_type: 'deliverable_feedback',
      occurred_at: '2026-12-20T00:05:00.000Z',
      deliverable_id: 'deliv-1',
      decision: 'adopted',
      version: '1.0.0',
    },
    {
      event_type: 'skill_event',
      occurred_at: '2026-12-20T00:06:00.000Z',
      action: 'export',
      skill_pack_id: 'skill-a',
      version: '1.0.0',
    },
  ];
  for (const event of accepted) {
    const result = recordUsage(event, { workDir: dir });
    assert.equal(result.accepted, true, `${event.event_type} 应被接受: ${result.reason ?? ''}`);
    assert.match(result.event_id, HEX16);
  }
  const p = usagePaths(dir);
  const lines = fs.readFileSync(p.events, 'utf8').trim().split('\n');
  assert.equal(lines.length, 7);
  const events = readUsageEvents(dir);
  assert.deepEqual(events.map((event) => event.event_type).sort(), [...EVENT_TYPES].sort());
  for (const event of events) {
    assert.equal(event.schema_version, '1.0');
    assert.match(event.event_id, HEX16);
    assert.match(event.actor_key, HEX12);
    assert.equal(['portal', 'cli'].includes(event.channel), true);
  }
  assert.equal(fs.readFileSync(p.events, 'utf8').includes('差速器异响如何排查'), false);

  const before = readUsageEvents(dir).length;
  const unknown = recordUsage({ event_type: 'query_result', occurred_at: baseQueryEvent.occurred_at, space_id: 'root', actor_key: 'owner', totally_unknown: 'x' }, { workDir: dir });
  assert.equal(unknown.accepted, false);
  assert.equal(unknown.reason, 'unknown_fields');
  assert.deepEqual(unknown.fields, ['totally_unknown']);
  assert.equal(readUsageEvents(dir).length, before);
  assert.equal(readUsageErrors(dir).counters.rejected_unknown_fields, 1);

  const badEnum = recordUsage({ event_type: 'answer_feedback', occurred_at: '2026-12-20T01:00:00.000Z', space_id: 'root', actor_key: 'owner', helpful: true, reason_code: 'bogus_code' }, { workDir: dir });
  assert.equal(badEnum.accepted, false);
  assert.equal(badEnum.reason, 'invalid_field');
  assert.deepEqual(badEnum.fields, ['reason_code']);

  const badChannel = recordUsage({ ...baseQueryEvent, channel: 'web' }, { workDir: dir });
  assert.equal(badChannel.accepted, false);
  assert.equal(badChannel.fields.includes('channel'), true);

  const badType = recordUsage({ event_type: 'bogus_event' }, { workDir: dir });
  assert.equal(badType.accepted, false);
  assert.equal(badType.reason, 'unknown_event_type');
  assert.equal(readUsageErrors(dir).counters.rejected_unknown_event_type, 1);
  assert.equal(readUsageEvents(dir).length, 7);
}));

test('敏感字段：原文/口令/token 不入盘，query_hash 与 actor 哈希保留', () => withEnabledWork((dir) => {
  const lines = fs.readFileSync(SENSITIVE_FIXTURE, 'utf8').trim().split('\n').filter(Boolean);
  for (const line of lines) {
    const result = recordUsage(JSON.parse(line), { workDir: dir });
    assert.equal(result.accepted, true, result.reason ?? '');
  }
  const p = usagePaths(dir);
  const text = fs.readFileSync(p.events, 'utf8');
  for (const marker of ['ALPHA', 'BETA', 'GAMMA', 'DELTA', 'EPSILON', 'ZETA', 'ETA', '机密问题', '机密追问', 'owner-raw-identity']) {
    assert.equal(text.includes(marker), false, `敏感内容 ${marker} 不应落盘`);
  }
  const events = readUsageEvents(dir);
  assert.equal(events.length, 2);
  assert.equal(events[0].event_type, 'query_result');
  assert.equal(events[0].io, undefined);
  assert.match(events[0].query_hash, HEX16);
  assert.equal(events[0].query_hash, queryFeatureHash('机密问题-ALPHA'));
  assert.equal(events[0].query_length, 9);
  assert.equal('query' in events[0], false);
  assert.equal('text' in events[0], false);
  assert.equal('token' in events[0], false);
  assert.equal('password' in events[0], false);
  assert.equal('authorization' in events[0], false);
  for (const event of events) assert.match(event.actor_key, HEX12);
  assert.equal(actorKeyHash('owner-raw-identity'), actorKeyHash('owner-raw-identity'));
  assert.notEqual(actorKeyHash('owner-raw-identity'), actorKeyHash('maintainer'));
  const errors = readUsageErrors(dir);
  assert.ok(errors.counters.sanitized_fields >= 2);
}));

test('event_id：确定性生成，重复写入丢弃且不产生重复行', () => withEnabledWork((dir) => {
  const p = usagePaths(dir);
  assert.equal(queryFeatureHash(' 差速器 异响 如何排查？ '), queryFeatureHash('差速器异响如何排查？'));

  const first = recordUsage({ ...baseQueryEvent }, { workDir: dir });
  assert.equal(first.accepted, true);
  assert.match(first.event_id, HEX16);
  const second = recordUsage({ ...baseQueryEvent }, { workDir: dir });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, 'duplicate_event_id');
  assert.equal(second.event_id, first.event_id);
  assert.equal(fs.readFileSync(p.events, 'utf8').trim().split('\n').length, 1);
  assert.equal(readUsageErrors(dir).counters.deduplicated, 1);

  fs.copyFileSync(DUP_FIXTURE, p.events);
  const dupLine = JSON.parse(fs.readFileSync(DUP_FIXTURE, 'utf8').trim().split('\n')[0]);
  const dupResult = recordUsage(dupLine, { workDir: dir });
  assert.equal(dupResult.accepted, false);
  assert.equal(dupResult.reason, 'duplicate_event_id');
  assert.equal(readUsageEvents(dir).filter((event) => event.event_id === dupResult.event_id).length, 2);
}));

test('写入失败隔离：事件文件异常不抛错，错误计数可观测', () => withEnabledWork((dir) => {
  const p = usagePaths(dir);
  fs.mkdirSync(p.events, { recursive: true });
  const result = recordUsage({ ...baseQueryEvent, occurred_at: '2026-12-20T05:00:00.000Z' }, { workDir: dir });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'write_failed');
  assert.ok(readUsageErrors(dir).counters.write_failed >= 1);
  assert.equal(fs.existsSync(p.errors), true);

  fs.rmSync(p.events, { recursive: true, force: true });
  const retry = recordUsage({ ...baseQueryEvent, occurred_at: '2026-12-20T05:01:00.000Z' }, { workDir: dir });
  assert.equal(retry.accepted, true);
  assert.equal(readUsageEvents(dir).length, 1);
}));

test('夹具回放幂等：views/usage 逐字节一致，gaps-live 与元反馈不重复', () => withEnabledWork((dir) => {
  copyFixture(dir);
  const first = runUsageDetectors(dir);
  assert.equal(first.status, 'ok');
  assert.equal(first.event_count, 14);
  assert.equal(first.clusters, 1);
  assert.equal(first.system_signals > 0, true);
  assert.equal(first.content_errors, 1);
  assert.equal(first.feedback_appended, 4);

  const names = ['gaps-live.json', 'system.json', 'content-errors.json', 'manifest.json'];
  const before = Object.fromEntries(names.map((name) => [name, viewText(dir, name)]));
  const liveBefore = fs.readFileSync(path.join(dir, 'state', 'gaps-live.json'), 'utf8');
  const feedbackBefore = fs.readFileSync(path.join(dir, 'meta', 'feedback.jsonl'), 'utf8');

  const second = runUsageDetectors(dir);
  assert.equal(second.status, 'ok');
  assert.equal(second.feedback_appended, 0);
  for (const name of names) assert.equal(viewText(dir, name), before[name], `${name} 二次回放应逐字节一致`);
  assert.equal(fs.readFileSync(path.join(dir, 'state', 'gaps-live.json'), 'utf8'), liveBefore);
  assert.equal(fs.readFileSync(path.join(dir, 'meta', 'feedback.jsonl'), 'utf8'), feedbackBefore);
  const feedbackLines = feedbackBefore.trim().split('\n');
  assert.equal(feedbackLines.length, 4);
  for (const line of feedbackLines) {
    const entry = JSON.parse(line);
    assert.equal(entry.source, 'usage');
    assert.equal(['not_helpful', 'rejected'].includes(entry.decision), true);
    assert.match(entry.feedback_id, /^fb-usage-[0-9a-f]{12}$/);
    assert.equal(entry.reason_text.length > 0, true);
  }

  // 另一个全新工作区回放同一夹具，视图与状态应逐字节一致（不含墙钟字段）。
  const replayDir = makeWorkDir();
  try {
    writeJson(usagePaths(replayDir).config, { version: 1, enabled: true, min_support: 2 });
    copyFixture(replayDir);
    const replay = runUsageDetectors(replayDir);
    assert.equal(replay.status, 'ok');
    for (const name of names) assert.equal(viewText(replayDir, name), before[name], `${name} 跨工作区回放应一致`);
    assert.equal(fs.readFileSync(path.join(replayDir, 'state', 'gaps-live.json'), 'utf8'), liveBefore);
    assert.equal(fs.readFileSync(path.join(replayDir, 'meta', 'feedback.jsonl'), 'utf8'), feedbackBefore);
  } finally {
    fs.rmSync(replayDir, { recursive: true, force: true });
  }
}));

test('检测器输出：聚类结构、排序、系统问题隔离与 manifest 确定性', () => withEnabledWork((dir) => {
  copyFixture(dir);
  const result = runUsageDetectors(dir);
  const p = usagePaths(dir);
  const gaps = readView(dir, 'gaps-live.json');
  assert.equal(gaps.detector, USAGE_DETECTOR_COVERAGE);
  assert.equal(gaps.definition_version, USAGE_DEFINITION_VERSION);
  assert.equal(gaps.schema_version, '1.0');
  assert.equal(gaps.data_cutoff, '2026-12-20T01:10:00.000Z');
  assert.equal(gaps.min_support, 2);
  assert.equal(gaps.clusters.length, 1);

  const cluster = gaps.clusters[0];
  assert.match(cluster.cluster_key, HEX16);
  assert.equal(cluster.query_hash, 'cccc3333dddd4444');
  assert.equal(cluster.space_id, 'root');
  assert.equal(cluster.support, 5);
  assert.equal(cluster.first_seen_at, '2026-12-20T00:05:00.000Z');
  assert.equal(cluster.last_seen_at, '2026-12-20T00:45:00.000Z');
  assert.deepEqual(cluster.signals, {
    citation_missing: 1,
    coverage_gap: 2,
    low_confidence: 2,
    low_evidence: 2,
    'negative_feedback:missing_material': 1,
    repeated_query: 2,
    task_abandoned: 1,
  });
  assert.deepEqual(cluster.reason_codes, { missing_material: 1 });
  assert.equal(cluster.event_ids.includes('ev-usage-0004'), false, '预算截断不得误报为覆盖缺口');

  const gap = cluster.gap;
  assert.equal(gap.gap_id, `gap:usage:${cluster.cluster_key}`);
  assert.equal(gap.gap_type, 'coverage_gap');
  assert.equal(gap.source, 'usage');
  assert.equal(gap.detector, USAGE_DETECTOR_COVERAGE);
  assert.equal(gap.page_id, null);
  assert.equal(gap.query, null);
  assert.equal(gap.occurrences, 5);
  assert.equal(gap.dedupe_key, cluster.cluster_key);
  assert.equal(gap.evidence.length, 5);
  assert.ok(gap.target.includes('使用事件聚类'));
  assert.equal(gap.context.usage_cluster_key, cluster.cluster_key);
  assert.equal(gap.context.event_count, 5);
  assert.equal(gap.created_at, cluster.first_seen_at);
  assert.equal(gap.last_seen_at, cluster.last_seen_at);

  // min_support 过滤：单事件 wrong_answer 簇不出现；降到 1 时出现并保持 support desc 排序。
  assert.equal(gaps.clusters.some((item) => item.query_hash === 'ffff9999aaaa0000'), false);
  const loose = buildUsageViews(dir, { minSupport: 1 }).coverage;
  assert.equal(loose.clusters.length, 2);
  assert.ok(loose.clusters[0].support >= loose.clusters[1].support);
  for (let i = 1; i < loose.clusters.length; i++) {
    const a = loose.clusters[i - 1];
    const b = loose.clusters[i];
    assert.ok(a.support > b.support || (a.support === b.support && a.cluster_key <= b.cluster_key));
  }

  // 系统问题视图独立：预算截断/外部降级/未落地引用只进 system.json，绝不进 gaps-live。
  const system = readView(dir, 'system.json');
  assert.equal(system.detector, USAGE_DETECTOR_SYSTEM);
  assert.ok(system.signals.some((signal) => signal.key === 'system:budget:truncated' && signal.support === 1));
  assert.ok(system.signals.some((signal) => signal.key === 'system:degrade:external_degraded'));
  assert.ok(system.signals.some((signal) => signal.key === 'system:fallback:llm_unavailable'));
  for (const signal of system.signals) {
    assert.notEqual(signal.key.startsWith('gap:'), true);
    assert.equal(gaps.clusters.some((item) => item.cluster_key === signal.key), false);
  }
  assert.equal(gaps.clusters.some((item) => item.gap_id.includes('system')), false);

  // 内容错误：仅给 candidate_hint 证据视图，绑定 claim_id。
  const content = readView(dir, 'content-errors.json');
  assert.equal(content.clusters.length, 1);
  assert.equal(content.clusters[0].claim_id, 'claim-001');
  assert.equal(content.clusters[0].reason_code, 'stale_content');
  assert.equal(content.clusters[0].candidate_hint.operation, 'MARK_STALE');
  assert.equal(content.clusters[0].candidate_hint.claim_id, 'claim-001');

  const manifest = readView(dir, 'manifest.json');
  assert.equal(manifest.event_count, 14);
  assert.equal(manifest.definition_version, USAGE_DEFINITION_VERSION);
  assert.equal(manifest.partial, false);
  assert.equal(manifest.stale, false);
  assert.match(manifest.source_digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(manifest.checksum, /^sha256:[0-9a-f]{64}$/);
  assert.equal(manifest.files.length, 3);
  assert.equal(manifest.checksums['gaps-live.json'], sha256Checksum(gaps));
  assert.equal(manifest.checksums['system.json'], sha256Checksum(system));
  assert.equal(manifest.event_types.query_result, 5);
  assert.equal(result.writes.includes('views/usage/manifest.json'), true);
  assert.equal(fs.existsSync(p.events), true);
}));

test('gaps-live 合并：保留既有缺口与顶层字段，回放不重复', () => withEnabledWork((dir) => {
  const liveFile = path.join(dir, 'state', 'gaps-live.json');
  const existingGap = {
    gap_id: 'gap:existing-1',
    page_id: 'page-chassis',
    gap_type: 'broken_link',
    detector: 'broken-link-v1',
    source: 'detector',
    target: 'page-missing',
    dedupe_key: 'existing-key',
    occurrences: 2,
    severity: 'low',
    evidence: [],
    created_at: '2026-12-18T00:00:00.000Z',
    last_seen_at: '2026-12-18T00:00:00.000Z',
  };
  writeJson(liveFile, {
    generated_at: '2026-12-19T00:00:00.000Z',
    version: 1,
    note: '既有缺口文档',
    gaps: [existingGap],
  });
  copyFixture(dir);
  const first = runUsageDetectors(dir);
  assert.equal(first.gaps_merged, 1);
  assert.equal(first.removed_stale_gaps, 0);

  const doc = readJson(liveFile, null);
  assert.equal(doc.generated_at, '2026-12-19T00:00:00.000Z');
  assert.equal(doc.version, 1);
  assert.equal(doc.note, '既有缺口文档');
  assert.equal(doc.gaps.length, 2);
  assert.equal(doc.gaps[0].gap_id, 'gap:existing-1');
  assert.equal(doc.gaps[0].source, 'detector');
  assert.equal(doc.gaps[1].source, 'usage');
  assert.equal(doc.gaps[1].detector, USAGE_DETECTOR_COVERAGE);
  assert.equal(doc.gaps[1].gap_type, 'coverage_gap');
  assert.equal(doc.gaps[1].occurrences, 5);
  assert.equal(doc.gaps[1].page_id, null);
  assert.equal(doc.gaps[1].query, null);

  const raw = fs.readFileSync(liveFile, 'utf8');
  const second = runUsageDetectors(dir);
  assert.equal(second.removed_stale_gaps, 1);
  assert.equal(fs.readFileSync(liveFile, 'utf8'), raw);
  assert.equal(readJson(liveFile, null).gaps.length, 2);
}));

test('HTTP 埋点：查询出口写 query_result/citation_event，门户 Referer 记 portal', async () => {
  const workDir = makeWorkDir();
  const demo = spawnSync(process.execPath, ['src/commands/demo.mjs', '--work', workDir], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(demo.status, 0, demo.stderr || demo.stdout);
  writeJson(usagePaths(workDir).config, { version: 1, enabled: true, min_support: 2 });
  const port = 8907;
  const base = `http://127.0.0.1:${port}`;
  const question = '颠簸路面底盘异响怎么排查？';
  const enc = encodeURIComponent(question);
  const child = await startServer(workDir, port);
  try {
    const plain = await fetch(`${base}/api/query/agent?q=${enc}`);
    assert.equal(plain.status, 200);
    await plain.json();

    const portal = await fetch(`${base}/api/query/agent?q=${enc}`, { headers: { referer: `${base}/portal` } });
    assert.equal(portal.status, 200);
    await portal.json();

    const agentJoint = await fetch(`${base}/api/query/agent?q=${enc}&joint=1`);
    assert.equal(agentJoint.status, 200);
    await agentJoint.json();

    const joint = await fetch(`${base}/api/query/joint?q=${enc}`);
    assert.equal(joint.status, 200);
    await joint.json();

    const feedback = await fetch(`${base}/api/interactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', referer: `${base}/portal` },
      body: JSON.stringify({ type: 'feedback', text: question, verdict: 'not_helpful' }),
    });
    assert.equal(feedback.status, 200);

    const ready = await waitFor(() => {
      const events = readUsageEvents(workDir);
      return events.filter((event) => event.event_type === 'query_result').length >= 4;
    });
    assert.equal(ready, true, '查询出口应写入 query_result 事件');

    const events = readUsageEvents(workDir);
    const queryEvents = events.filter((event) => event.event_type === 'query_result');
    assert.equal(queryEvents.length >= 4, true);
    assert.deepEqual(queryEvents.map((event) => event.channel).sort(), ['api', 'api', 'api', 'portal']);
    for (const event of queryEvents) {
      assert.match(event.query_hash, HEX16);
      assert.equal('query' in event, false);
      assert.equal(event.space_id, 'root');
      assert.match(event.actor_key, HEX12);
    }
    assert.equal(events.some((event) => event.event_type === 'citation_event'), true);
    const feedbackEvent = events.find((event) => event.event_type === 'answer_feedback');
    assert.equal(feedbackEvent.helpful, false);
    assert.equal(feedbackEvent.channel, 'portal');
    assert.equal('query' in feedbackEvent, false);
    assert.equal('reason_code' in feedbackEvent, false);

    const raw = fs.readFileSync(usagePaths(workDir).events, 'utf8');
    assert.equal(raw.includes('颠簸路面'), false, '查询原文/问题文本不应落盘');
    assert.equal(raw.includes('底盘异响怎么排查'), false);
  } finally {
    child.kill();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('CLI usage：mine 生成视图并输出中文摘要；未启用时零文件', () => withWork((disabledDir) => {
  const runCli = (args, workDir) => spawnSync(process.execPath, ['src/commands/usage.mjs', ...args, '--work', workDir], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    windowsHide: true,
  });

  const disabledRun = runCli(['mine'], disabledDir);
  assert.equal(disabledRun.status, 0, disabledRun.stderr);
  assert.match(disabledRun.stdout, /未启用/);
  assert.deepEqual(usageFiles(disabledDir), []);
  assert.equal(fs.existsSync(path.join(disabledDir, 'views', 'usage')), false);

  const enabledDir = makeWorkDir();
  try {
    writeJson(usagePaths(enabledDir).config, { version: 1, enabled: true, min_support: 2 });
    copyFixture(enabledDir);
    const mine = runCli(['mine', '--json'], enabledDir);
    assert.equal(mine.status, 0, mine.stderr);
    const parsed = JSON.parse(mine.stdout);
    assert.equal(parsed.command, 'mine');
    assert.equal(parsed.result.status, 'ok');
    assert.equal(parsed.result.clusters, 1);
    assert.equal(parsed.result.feedback_appended, 4);
    assert.equal(fs.existsSync(usagePaths(enabledDir).manifest), true);

    const mineText = runCli(['mine'], enabledDir);
    assert.equal(mineText.status, 0);
    assert.match(mineText.stdout, /已挖掘使用事件/);
    assert.match(mineText.stdout, /覆盖缺口聚类：1 个/);

    const reportJson = runCli(['report', '--json'], enabledDir);
    assert.equal(reportJson.status, 0, reportJson.stderr);
    const report = JSON.parse(reportJson.stdout);
    assert.equal(report.enabled, true);
    assert.equal(report.event_count, 14);
    assert.equal(report.views.built, true);
    assert.equal(report.views.gaps_live.clusters, 1);
    assert.match(report.views.manifest.checksum, /^sha256:/);

    const reportText = runCli(['report'], enabledDir);
    assert.equal(reportText.status, 0);
    assert.match(reportText.stdout, /使用事件采集：已启用/);
  } finally {
    fs.rmSync(enabledDir, { recursive: true, force: true });
  }
}));

test('agent-loop 埋点：显式启用时写 agent_step 与 task_outcome', async () => {
  const dir = makeWorkDir();
  try {
    writeJson(usagePaths(dir).config, { version: 1, enabled: true, min_support: 2 });
    const result = await runEnterpriseAgentLoop(dir, { cycles: 1, dryRun: true });
    assert.equal(result.dry_run, true);
    const events = readUsageEvents(dir);
    const step = events.find((event) => event.event_type === 'agent_step');
    const outcome = events.find((event) => event.event_type === 'task_outcome');
    assert.ok(step, '应写入 agent_step 事件');
    assert.ok(outcome, '应写入 task_outcome 事件');
    assert.equal(step.channel, 'agent');
    assert.equal(step.agent_id, 'agent-loop');
    assert.equal(Array.isArray(step.tool_sequence) && step.tool_sequence.length > 0, true);
    assert.equal(typeof step.duration_ms === 'number' && step.duration_ms >= 0, true);
    assert.equal(outcome.success, true);
    assert.equal(outcome.status, 'success');
    assert.match(outcome.stop_reason, /max_cycles|converged/);
    const p = usagePaths(dir);
    assert.equal(fs.existsSync(p.events), true);
    assert.equal(fs.existsSync(p.errors), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('配置范围与采样：spaces 拦截越界事件，sample_rate 按 event_id 确定性采样', () => {
  const dir = makeWorkDir();
  try {
    writeJson(usagePaths(dir).config, { version: 1, enabled: true, spaces: ['ops'], sample_rate: 1 });
    const outOfRange = recordUsage({ ...baseQueryEvent }, { workDir: dir });
    assert.equal(outOfRange.accepted, false);
    assert.equal(outOfRange.reason, 'space_out_of_range');
    assert.equal(readUsageErrors(dir).counters.space_out_of_range, 1);
    const inRange = recordUsage({ ...baseQueryEvent, space_id: 'ops', occurred_at: '2026-12-20T00:00:01.000Z' }, { workDir: dir });
    assert.equal(inRange.accepted, true);
    assert.equal(readUsageEvents(dir)[0].space_id, 'ops');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const runSample = (rate) => {
    const work = makeWorkDir();
    try {
      writeJson(usagePaths(work).config, { version: 1, enabled: true, sample_rate: rate, min_support: 2 });
      const ids = [];
      for (let i = 0; i < 20; i++) {
        const result = recordUsage({
          event_type: 'query_result',
          occurred_at: `2026-12-20T00:${String(i).padStart(2, '0')}:00.000Z`,
          space_id: 'root',
          actor_key: 'owner',
          query_hash: 'aaaa1111bbbb2222',
          coverage_gap: true,
        }, { workDir: work });
        if (result.accepted) ids.push(result.event_id);
      }
      return {
        ids,
        sampledOut: readUsageErrors(work).counters.sampled_out ?? 0,
        kept: readUsageEvents(work).length,
      };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  };
  const half = runSample(0.5);
  const halfAgain = runSample(0.5);
  assert.deepEqual(half.ids, halfAgain.ids, '采样选择必须可复现（只依赖 event_id 摘要）');
  assert.equal(half.kept, half.ids.length);
  assert.ok(half.ids.length > 0 && half.sampledOut > 0);
  assert.equal(half.sampledOut + half.kept, 20);
  const full = runSample(1);
  assert.equal(full.sampledOut, 0);
  assert.equal(full.kept, 20);
});

test('保留期清理：prune 只删超期事件，保留期内与新事件不动', () => withEnabledWork((dir) => {
  const p = usagePaths(dir);
  writeUsageConfig(dir, { enabled: true, retention_days: 2, min_support: 2 });
  const events = [
    { event_type: 'query_result', occurred_at: '2026-12-18T00:00:00.000Z', space_id: 'root', query_hash: '1111222233334444', coverage_gap: true },
    { event_type: 'query_result', occurred_at: '2026-12-20T00:00:00.000Z', space_id: 'root', query_hash: '5555666677778888', coverage_gap: true },
    { event_type: 'query_result', occurred_at: '2026-12-21T00:00:00.000Z', space_id: 'root', query_hash: '9999aaaabbbbcccc', coverage_gap: true },
  ];
  fs.writeFileSync(p.events, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
  const pruned = pruneUsageEvents(dir, { now: new Date('2026-12-22T00:00:00.000Z') });
  assert.equal(pruned.status, 'ok');
  assert.equal(pruned.removed, 1);
  assert.equal(pruned.kept, 2);
  const remaining = readUsageEvents(dir);
  assert.equal(remaining.length, 2);
  assert.equal(remaining.some((event) => event.query_hash === '1111222233334444'), false);
  assert.equal(fs.readFileSync(p.events, 'utf8').trim().split('\n').length, 2);

  writeUsageConfig(dir, { enabled: true, retention_days: null });
  const noRetention = pruneUsageEvents(dir);
  assert.equal(noRetention.status, 'retention_unset');
}));

function startServer(workDir, port) {
  const child = spawn(process.execPath, ['src/commands/serve.mjs', '--port', String(port), '--work', workDir], {
    cwd: path.resolve('.'),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('服务器启动超时'));
    }, 20000);
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('已启动')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务器提前退出 (${code}): ${output}`));
    });
  });
}

async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
