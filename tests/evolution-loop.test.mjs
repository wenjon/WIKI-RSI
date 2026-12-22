/**
 * v1.0 阶段 A1：进化闭环（双链 + 治理）集成测试。
 *
 * 覆盖：
 * - evolution.mode=off 时 tick 零写；paused 杀开关；
 * - 链 1（反馈 → L1 元规则）：挖掘 → 冻结留出集验证 → 人工 accept → 元层批次 + Git 提交；
 *   非 system 角色不能裁决；reject 只记录不应用；
 * - governed_auto：无 A3 grant → a3_not_granted 且不应用；授予 A3 → 自动应用并留痕；
 * - 链 2（缺口 → 候选）：复用真实 detect/gate 产物，accept 走回归门；
 * - outcome（insufficient_data / rolled_back 真回滚）与 rollback 后的账本 verify；
 * - CLI status/verify 与 meta status 的只读输出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, readEvents, readJson, workPaths, writeJson } from '../src/lib/state.mjs';
import { readBatches } from '../src/lib/pageops.mjs';
import { head as gitHead } from '../src/lib/git.mjs';
import {
  decideEvolution,
  evolutionStatusReport,
  recordOutcome,
  rollbackEvolution,
  runEvolutionTick,
  setEvolutionMode,
} from '../src/lib/evolution.mjs';
import { grantA3, readEvolutionConfig, verifyLedger } from '../src/lib/evolution-ledger.mjs';
import { createScheduler } from '../src/lib/scheduler.mjs';

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-evolution-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withDemoWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-evolution-demo-'));
  try {
    ensureWork(dir, { reset: true });
    const demo = spawnSync(process.execPath, ['src/commands/demo.mjs', '--work', dir], {
      cwd: path.resolve('.'),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(demo.status, 0, demo.stderr || demo.stdout);
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runNode(args) {
  return spawnSync(process.execPath, args, {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    windowsHide: true,
  });
}

function metaRules(dir) {
  return readJson(workPaths(dir).metaRules, null);
}

function readRecord(dir, evolutionId) {
  return readJson(path.join(workPaths(dir).evolutionRecords, `${evolutionId}.json`), null);
}

function ledgerEventsOf(dir, evolutionId) {
  const file = workPaths(dir).evolutionLedger;
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((event) => event.evolution_id === evolutionId);
}

test('evolution.mode=off：tick 不写任何账本/记录/配置，返回 disabled', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const stateBefore = fs.readdirSync(path.join(dir, 'state')).sort();
    assert.equal(fs.existsSync(p.evolutionLedger), false);
    assert.equal(fs.existsSync(p.evolutionDir), false);
    assert.equal(fs.existsSync(p.evolutionConfig), false);

    const result = await runEvolutionTick(dir, { chain: 'feedback' });
    assert.equal(result.status, 'disabled');
    assert.equal(result.mode, 'off');
    assert.deepEqual(result.wrote, []);
    assert.equal(fs.existsSync(p.evolutionLedger), false);
    assert.equal(fs.existsSync(p.evolutionDir), false);
    assert.equal(fs.existsSync(p.evolutionConfig), false);
    assert.equal(metaRules(dir), null);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'state')).sort(), stateBefore);
  });
});

test('链 1：挖掘 → 留出集验证 → 人工 accept 应用元规则并提交 Git', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'assist');
    const tick = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T02:00:00+08:00') });
    assert.equal(tick.status, 'proposed');
    assert.equal(tick.candidate.rule_id, 'meta-alias-max-len');
    assert.equal(tick.candidate.from_value, 48);
    assert.equal(tick.candidate.value, 64);
    assert.equal(tick.validation.metrics.length, 3);
    for (const metric of tick.validation.metrics) assert.equal(metric.passed, true, `${metric.name} 应通过`);
    assert.ok(tick.validation.sample_size >= 8);
    assert.match(tick.validation.holdout_checksum, /^sha256:/);
    assert.equal(readRecord(dir, tick.evolution_id).state, 'proposed');

    const beforeHead = gitHead(dir);
    await assert.rejects(
      decideEvolution(dir, { evolutionId: tick.evolution_id, action: 'accept', actor: 'owner' }),
      (error) => {
        assert.equal(error.code, 'FORBIDDEN_ROLE');
        return true;
      },
    );
    const applied = await decideEvolution(dir, {
      evolutionId: tick.evolution_id,
      action: 'accept',
      actor: 'maintainer',
      now: new Date('2026-12-23T02:01:00+08:00'),
    });
    assert.equal(applied.status, 'applied');
    assert.ok(applied.commit);

    const rules = metaRules(dir);
    assert.equal(rules.version, 2);
    assert.equal(rules.rules[0].value, 64);
    assert.equal(rules.rules[0].version, 2);
    assert.equal(rules.rules[0].status, 'active');

    const metaBatch = readBatches(dir).find((batch) => batch.batch_id === applied.batch_id);
    assert.ok(metaBatch);
    assert.equal(metaBatch.kind, 'meta');
    assert.deepEqual(metaBatch.candidate_ids, []);
    assert.equal(metaBatch.commit, applied.commit);
    assert.notEqual(gitHead(dir), beforeHead);

    const record = readRecord(dir, tick.evolution_id);
    assert.equal(record.state, 'applied');
    assert.equal(record.apply.commit, applied.commit);
    assert.equal(verifyLedger(dir).ok, true);
    assert.ok(readEvents(dir).some((event) => event.type === 'meta_apply'));
    assert.equal(evolutionStatusReport(dir).verify_ok, true);
  });
});

test('outcome：insufficient_data 只记录；retained 后禁止回滚；重复记录被拒', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'assist');
    const tick = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T03:00:00+08:00') });
    await decideEvolution(dir, {
      evolutionId: tick.evolution_id,
      action: 'accept',
      actor: 'maintainer',
      now: new Date('2026-12-23T03:01:00+08:00'),
    });
    // outcome_window_ms 默认 0，应用后立即可判定。
    const outcome = await recordOutcome(dir, {
      evolutionId: tick.evolution_id,
      status: 'insufficient_data',
      now: new Date('2026-12-23T03:02:00+08:00'),
    });
    assert.equal(outcome.status, 'insufficient_data');
    const record = readRecord(dir, tick.evolution_id);
    assert.equal(record.outcome.status, 'insufficient_data');
    assert.equal(record.state, 'applied');
    assert.equal(ledgerEventsOf(dir, tick.evolution_id).filter((event) => event.event === 'outcome_recorded').length, 1);
    await assert.rejects(
      recordOutcome(dir, { evolutionId: tick.evolution_id, status: 'retained' }),
      (error) => {
        assert.equal(error.code, 'OUTCOME_RECORDED');
        return true;
      },
    );
    assert.equal(verifyLedger(dir).ok, true);
  });
});

test('链 1 回滚：rolled_back 真回滚并留下 apply.reason，之后 verify 通过', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'assist');
    const tick = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T04:00:00+08:00') });
    const applied = await decideEvolution(dir, {
      evolutionId: tick.evolution_id,
      action: 'accept',
      actor: 'maintainer',
      now: new Date('2026-12-23T04:01:00+08:00'),
    });
    const beforeRollback = gitHead(dir);
    const rolled = await rollbackEvolution(dir, {
      evolutionId: tick.evolution_id,
      actor: 'maintainer',
      reason: '观察窗指标回落',
      now: new Date('2026-12-23T04:02:00+08:00'),
    });
    assert.equal(rolled.status, 'rolled_back');
    assert.notEqual(gitHead(dir), beforeRollback);
    // 元规则文件是本次应用提交新建的，git revert 会把它删掉，等价于回到“无显式元规则（默认 48）”状态。
    assert.equal(metaRules(dir), null);
    assert.equal(readRecord(dir, tick.evolution_id).state, 'rolled_back');
    const rolledEvents = ledgerEventsOf(dir, tick.evolution_id).filter((event) => event.event === 'rolled_back');
    assert.equal(rolledEvents.length, 1);
    assert.equal(rolledEvents[0].apply.reason, '观察窗指标回落');
    assert.equal(verifyLedger(dir).ok, true);
    assert.equal(applied.batch_id, rolled.batch_id);
    await assert.rejects(
      rollbackEvolution(dir, { evolutionId: tick.evolution_id, actor: 'maintainer', reason: 'again' }),
      (error) => {
        assert.equal(error.code, 'ALREADY_ROLLED_BACK');
        return true;
      },
    );
  });
});

test('governed_auto：无 A3 → a3_not_granted 零应用；授予 A3 → 自动应用 mode=auto', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'governed_auto');
    const denied = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T05:00:00+08:00') });
    assert.equal(denied.status, 'proposed');
    assert.equal(denied.auto_apply.status, 'a3_not_granted');
    assert.equal(denied.auto_apply.reason, 'a3_not_granted');
    assert.equal(denied.auto_apply.attempted, true);
    assert.equal(metaRules(dir), null, '没有 A3 授权时禁止自动应用');
    assert.equal(readRecord(dir, denied.evolution_id).state, 'proposed');

    grantA3(dir, { objectKind: 'meta_l1_rule', objectId: null, spaceId: 'root', level: 'A3', by: 'maintainer' });
    const granted = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T06:00:00+08:00') });
    assert.equal(granted.status, 'proposed');
    assert.equal(granted.auto_apply.status, 'applied');
    assert.equal(granted.auto_apply.granted, true);
    assert.equal(granted.auto_apply.applied.length, 1);
    assert.equal(metaRules(dir).rules[0].value, 64);
    const record = readRecord(dir, granted.evolution_id);
    assert.equal(record.state, 'applied');
    assert.equal(record.decision.mode, 'auto');
    assert.ok(ledgerEventsOf(dir, granted.evolution_id).some((event) => event.event === 'decision_recorded' && event.decision?.mode === 'auto'));
    assert.equal(verifyLedger(dir).ok, true);
  });
});

test('paused 杀开关：tick 返回 paused 且不应用；恢复后按 A3 自动应用', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'governed_auto');
    grantA3(dir, { objectKind: 'meta_l1_rule', objectId: null, spaceId: 'root', level: 'A3', by: 'maintainer' });
    setEvolutionMode(dir, 'governed_auto', { paused: true });
    const tick = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T07:00:00+08:00') });
    assert.equal(tick.status, 'paused');
    assert.equal(metaRules(dir), null);
    assert.equal(readEvolutionConfig(dir).paused, true);
    setEvolutionMode(dir, 'governed_auto', { paused: false });
    const resumed = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T08:00:00+08:00') });
    assert.equal(resumed.status, 'proposed');
    assert.equal(resumed.auto_apply.status, 'applied');
  });
});

test('reject：只记录 rejected，不写元规则；business 角色裁决被拒', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'assist');
    const tick = await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T09:00:00+08:00') });
    await assert.rejects(
      decideEvolution(dir, { evolutionId: tick.evolution_id, action: 'reject', actor: 'owner', reason: '证据方向不对' }),
      (error) => {
        assert.equal(error.code, 'FORBIDDEN_ROLE');
        return true;
      },
    );
    const rejected = await decideEvolution(dir, {
      evolutionId: tick.evolution_id,
      action: 'reject',
      actor: 'maintainer',
      reason: '证据方向不对',
    });
    assert.equal(rejected.status, 'rejected');
    assert.equal(metaRules(dir), null);
    const record = readRecord(dir, tick.evolution_id);
    assert.equal(record.state, 'rejected');
    assert.equal(record.decision.result, 'reject');
    assert.equal(record.decision.reason, '证据方向不对');
    assert.equal(verifyLedger(dir).ok, true);
  });
});

test('链 2：真实缺口候选 → 提案 → accept 走回归门应用 → 回滚', { timeout: 240000 }, async () => {
  await withDemoWork(async (dir) => {
    const { runScan } = await import('../src/lib/scanner.mjs');
    // 链 2 的回归门按工作区 policy 判定；这里显式只看 pending_count（越低越好），
    // 使“应用候选 → 待决数下降”成为唯一回归指标（repair_rate 属于语料完备度指标，
    // 修好缺口后必然下降，不能作为单候选应用的回归依据）。
    const policyFile = workPaths(dir).policy;
    const policy = readJson(policyFile, {}) ?? {};
    writeJson(policyFile, {
      ...policy,
      regression: { enabled: true, metrics: ['pending_count'], directions: { pending_count: 'lower' }, tolerance: 0, require_baseline: true },
    });
    runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date('2026-12-23T10:30:00+08:00') });
    setEvolutionMode(dir, 'assist');
    const tick = await runEvolutionTick(dir, { chain: 'gap', now: new Date('2026-12-23T10:30:00+08:00') });
    assert.equal(tick.status, 'proposed');
    assert.ok(Array.isArray(tick.proposals));
    assert.ok(tick.proposals.length >= 1);
    assert.ok(tick.proposals.length <= 3, 'max_candidates 默认 3');
    const first = tick.proposals[0];
    assert.ok(first.candidate_id);
    assert.equal(readRecord(dir, first.evolution_id).chain, 'gap');

    const applied = await decideEvolution(dir, {
      evolutionId: first.evolution_id,
      action: 'accept',
      actor: 'maintainer',
      now: new Date('2026-12-23T10:31:00+08:00'),
    });
    assert.equal(applied.status, 'applied');
    assert.ok(applied.commit);
    assert.ok(applied.regression?.passed, '回归门必须通过');
    assert.equal(readRecord(dir, first.evolution_id).state, 'applied');
    assert.equal(verifyLedger(dir).ok, true);

    const rolled = await rollbackEvolution(dir, {
      evolutionId: first.evolution_id,
      actor: 'maintainer',
      reason: '链 2 回滚验证',
      now: new Date('2026-12-23T10:32:00+08:00'),
    });
    assert.equal(rolled.status, 'rolled_back');
    assert.equal(verifyLedger(dir).ok, true);
    assert.equal(evolutionStatusReport(dir).verify_ok, true);
  });
});

test('CLI：evolution status/verify/tick 与 meta status 只读输出可解析', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'assist');
    await runEvolutionTick(dir, { chain: 'feedback', now: new Date('2026-12-23T11:00:00+08:00') });

    const statusCli = runNode(['src/commands/evolution.mjs', 'status', '--json', '--work', dir]);
    assert.equal(statusCli.status, 0, statusCli.stderr);
    const status = JSON.parse(statusCli.stdout);
    assert.equal(status.mode, 'assist');
    assert.ok(status.events >= 3);

    const verifyCli = runNode(['src/commands/evolution.mjs', 'verify', '--json', '--work', dir]);
    assert.equal(verifyCli.status, 0, verifyCli.stderr);
    assert.equal(JSON.parse(verifyCli.stdout).ok, true);

    const metaCli = runNode(['src/commands/meta.mjs', 'status', '--json', '--work', dir]);
    assert.equal(metaCli.status, 0, metaCli.stderr);
    const meta = JSON.parse(metaCli.stdout);
    assert.equal(meta.meta_rules_version, 0);
    assert.deepEqual(meta.active_rules, []);
    assert.deepEqual(meta.recent_batches, []);

    const tickCli = runNode(['src/commands/evolution.mjs', 'tick', '--chain', 'feedback', '--json', '--work', dir]);
    assert.equal(tickCli.status, 0, tickCli.stderr);
    const tickResult = JSON.parse(tickCli.stdout);
    assert.ok(['proposed', 'no_proposal', 'validation_failed'].includes(tickResult.status));
  });
});

test('调度器：evolution_tick.enabled 且 mode!=off 时触发引擎；mode=off 时不动', async () => {
  await withWork(async (dir) => {
    setEvolutionMode(dir, 'assist');
    const scheduleFile = workPaths(dir).schedule;
    const schedule = readJson(scheduleFile, null);
    assert.ok(schedule, 'ensureWork 应写入默认 schedule.json');
    writeJson(scheduleFile, {
      ...schedule,
      schedule: {
        ...schedule.schedule,
        mode: 'active',
        evolution_tick: { enabled: true, interval_minutes: 60, chain: 'feedback' },
      },
    });

    const scheduler = createScheduler({
      workDir: dir,
      runEvolutionTick: (workDir, options) => runEvolutionTick(workDir, options),
      intervalMs: 60_000,
      watch: false,
    });
    scheduler.start();
    scheduler.tick(new Date('2026-12-23T12:00:00+08:00'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const status = scheduler.status();
    assert.equal(status.evolution.enabled, true);
    assert.equal(status.evolution.last_run.status, 'ran');
    assert.equal(fs.existsSync(workPaths(dir).evolutionLock), false, '触发后必须释放 evolution.lock');
    const recordCount = fs.readdirSync(workPaths(dir).evolutionRecords).filter((file) => file.endsWith('.json')).length;
    assert.equal(recordCount, 1);

    // mode=off 时即便 evolution_tick 开启也不执行。
    setEvolutionMode(dir, 'off');
    const before = JSON.stringify(scheduler.status().evolution.last_run);
    scheduler.tick(new Date('2026-12-23T14:00:00+08:00'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(JSON.stringify(scheduler.status().evolution.last_run), before);
    scheduler.stop();
  });
});
