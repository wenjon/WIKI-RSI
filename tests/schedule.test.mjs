import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ensureWork, readJson, writeJson } from '../src/lib/state.mjs';
import { commitAll, head } from '../src/lib/git.mjs';
import { loadSchedule, planSchedule, validateSchedule } from '../src/lib/schedule.mjs';
import { runScan, readScanRuns } from '../src/lib/scanner.mjs';
import { createScheduler } from '../src/lib/scheduler.mjs';
import { readCandidates } from '../src/lib/candidates.mjs';

const TZ = 'Asia/Shanghai';
const SCHEDULE = (dir) => path.join(dir, 'state', 'schedule.json');

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-schedule-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readConfig(dir) {
  return readJson(SCHEDULE(dir))?.schedule;
}

function patchConfig(dir, patch) {
  const raw = readJson(SCHEDULE(dir));
  writeJson(SCHEDULE(dir), { schedule: { ...raw.schedule, ...patch } });
}

function patchJob(dir, tier, patch) {
  const raw = readJson(SCHEDULE(dir));
  raw.schedule.jobs = raw.schedule.jobs.map((job) => (job.tier === tier ? { ...job, ...patch } : job));
  writeJson(SCHEDULE(dir), { schedule: raw.schedule });
}

function localIso(date) {
  return new Date(date).toISOString();
}

test('默认计划为手动模式，包含三层任务且周任务关闭', () => withWork((dir) => {
  const config = loadSchedule(dir);
  assert.equal(config.mode, 'manual');
  assert.equal(config.timezone, TZ);
  assert.deepEqual(config.jobs.map((j) => j.tier), ['quick', 'nightly', 'deep']);
  assert.equal(config.jobs.find((j) => j.tier === 'deep').enabled, false);
}));

test('计划器计算每日和每周下一次运行', () => withWork((dir) => {
  const config = readConfig(dir);
  const daily = planSchedule(config, new Date('2026-12-14T01:00:00+08:00'), 2);
  const night = daily.jobs.find((j) => j.id === 'nightly');
  assert.equal(night.next_run, localIso('2026-12-14T02:30:00+08:00'));
  const after = planSchedule(config, new Date('2026-12-14T03:00:00+08:00'), 1);
  assert.equal(after.jobs.find((j) => j.id === 'nightly').next_run, localIso('2026-12-15T02:30:00+08:00'));

  patchJob(dir, 'deep', { enabled: true });
  const weekly = planSchedule(readConfig(dir), new Date('2026-12-18T12:00:00+08:00'), 2).jobs.find((j) => j.id === 'weekly');
  assert.equal(weekly.next_run, localIso('2026-12-20T03:30:00+08:00'));
}));

test('事件驱动任务不伪造时间，关闭任务不出现', () => withWork((dir) => {
  const config = readConfig(dir);
  for (const job of config.jobs) {
    if (job.tier === 'deep') job.enabled = false;
  }
  const plan = planSchedule(config, new Date('2026-12-14T01:00:00+08:00'), 3);
  const incremental = plan.jobs.find((j) => j.id === 'incremental');
  assert.equal(incremental.next_run, null);
  assert.equal(plan.jobs.some((j) => j.id === 'weekly'), false);
}));

test('计划预览是只读的，不写文件或改 Git', () => withWork((dir) => {
  const beforeHead = head(dir);
  const before = fs.readFileSync(SCHEDULE(dir), 'utf8');
  const runsFile = path.join(dir, 'state', 'scan-runs.jsonl');
  const beforeRuns = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8') : '';
  planSchedule(readConfig(dir), new Date('2026-12-14T01:00:00+08:00'), 3);
  assert.equal(fs.readFileSync(SCHEDULE(dir), 'utf8'), before);
  assert.equal(fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8') : '', beforeRuns);
  assert.equal(head(dir), beforeHead);
}));

test('配置校验拒绝非法模式和非法任务', () => {
  const base = {
    mode: 'manual', timezone: TZ, preview_count: 3,
    jobs: [{ id: 'nightly', tier: 'nightly', trigger: 'daily', local_time: '02:30', enabled: true, scope: 'deterministic-full', requires_llm: false, budget: { max_pages: 10, max_minutes: 1, max_llm_calls: 0 } }],
  };
  assert.equal(validateSchedule(base).valid, true);
  const badMode = validateSchedule({ ...base, mode: 'auto' });
  assert.equal(badMode.valid, false);
  assert.ok(badMode.errors.some((e) => /mode/i.test(e)));
  const badTier = validateSchedule({ ...base, jobs: [{ ...base.jobs[0], tier: 'unknown' }] });
  assert.equal(badTier.valid, false);
  const badTimezone = validateSchedule({ ...base, timezone: 'Mars/Base' });
  assert.equal(badTimezone.valid, false);
  const negativeBudget = validateSchedule({ ...base, jobs: [{ ...base.jobs[0], budget: { max_pages: -1, max_minutes: 1, max_llm_calls: 0 } }] });
  assert.equal(negativeBudget.valid, false);
  const missingTime = validateSchedule({ ...base, jobs: [{ ...base.jobs[0], local_time: undefined }] });
  assert.equal(missingTime.valid, false);
});

test('夜间扫描生成候选与运行记录，不自动应用', () => withWork((dir) => {
  const beforeHead = head(dir);
  const beforePages = fs.readdirSync(path.join(dir, 'wiki')).filter((f) => f.endsWith('.md')).length;
  const record = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date('2026-12-14T02:30:00+08:00') });
  assert.equal(record.status, 'success');
  assert.equal(record.tier, 'nightly');
  assert.equal(head(dir), beforeHead);
  const afterPages = fs.readdirSync(path.join(dir, 'wiki')).filter((f) => f.endsWith('.md')).length;
  assert.equal(afterPages, beforePages);
  const runs = readScanRuns(dir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].run_id, record.run_id);
  const candidates = readCandidates(dir);
  assert.ok(candidates.length >= 15);
  assert.ok(candidates.every((c) => c.status === 'pending'));
}));

test('扫描锁冲突时跳过并记录，不执行检测', () => withWork((dir) => {
  const lock = path.join(dir, 'state', 'scan.lock');
  writeJson(lock, { run_id: 'other', tier: 'nightly', pid: 1, expires_at: new Date(Date.now() + 60_000).toISOString() });
  const beforeGaps = fs.existsSync(path.join(dir, 'state', 'gaps.json'))
    ? fs.readFileSync(path.join(dir, 'state', 'gaps.json'), 'utf8') : null;
  const record = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date() });
  assert.equal(record.status, 'skipped');
  assert.equal(record.reason, 'locked');
  const afterGaps = fs.existsSync(path.join(dir, 'state', 'gaps.json'))
    ? fs.readFileSync(path.join(dir, 'state', 'gaps.json'), 'utf8') : null;
  assert.equal(afterGaps, beforeGaps);
  assert.equal(readScanRuns(dir).length, 1);
}));

test('扫描失败仍写运行记录并释放锁', () => withWork((dir) => {
  fs.rmSync(path.join(dir, 'wiki'), { recursive: true, force: true });
  const record = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date() });
  assert.equal(record.status, 'failed');
  assert.ok(record.error);
  assert.equal(fs.existsSync(path.join(dir, 'state', 'scan.lock')), false);
  assert.equal(readScanRuns(dir).length, 1);
}));

test('未配置 LLM 的深度任务明确跳过', () => withWork((dir) => {
  patchJob(dir, 'deep', { enabled: true });
  const record = runScan(dir, { tier: 'deep', trigger: 'manual', now: new Date() });
  assert.equal(record.status, 'skipped');
  assert.equal(record.reason, 'llm_not_configured');
  assert.equal(fs.existsSync(path.join(dir, 'state', 'scan.lock')), false);
}));

test('页数预算触发截断并记录', () => withWork((dir) => {
  patchJob(dir, 'nightly', { budget: { max_pages: 3, max_minutes: 10, max_llm_calls: 0 } });
  const record = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date() });
  assert.equal(record.status, 'success');
  assert.equal(record.truncated, true);
  assert.ok(record.pages_scanned <= 3);
}));

test('重复扫描把未变化页面计入跳过', () => withWork((dir) => {
  const first = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date() });
  assert.equal(first.status, 'success');
  const second = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date() });
  assert.equal(second.status, 'success');
  assert.ok(second.pages_skipped > 0);
  assert.equal(second.truncated, false);
}));

test('增量扫描按上次成功运行的变更页收窄范围', () => withWork((dir) => {
  const first = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date() });
  assert.equal(first.status, 'success');
  const pageFile = path.join(dir, 'wiki', 'coolant-spec.md');
  fs.appendFileSync(pageFile, '\n\n补充：冷却液检查记录。\n', 'utf8');
  commitAll(dir, 'test: update coolant page');
  const quick = runScan(dir, { tier: 'quick', trigger: 'manual', now: new Date() });
  assert.equal(quick.status, 'success');
  assert.ok(quick.dirty_pages.includes('coolant-spec'));
  assert.ok(quick.pages_scanned < quick.pages_total);
}));

test('manual 模式调度器不创建执行计时器', () => withWork((dir) => {
  const scheduler = createScheduler({ workDir: dir, watch: false, runScan: () => ({ status: 'success' }) });
  scheduler.start();
  assert.equal(scheduler.status().mode, 'manual');
  assert.equal(scheduler.status().timerRunning, false);
  assert.equal(scheduler.isRunning(), false);
  scheduler.stop();
}));

test('active 模式在到期任务上执行一次，重复 tick 不重复', () => withWork((dir) => {
  patchConfig(dir, { mode: 'active' });
  const calls = [];
  const scheduler = createScheduler({
    workDir: dir,
    watch: false,
    now: () => new Date('2026-12-14T02:31:00+08:00'),
    runScan: (options) => { calls.push(options); return { status: 'success', run_id: 'test-run' }; },
  });
  scheduler.start();
  scheduler.tick(new Date('2026-12-14T02:31:00+08:00'));
  assert.equal(calls.length, 1);
  scheduler.tick(new Date('2026-12-14T02:32:00+08:00'));
  assert.equal(calls.length, 1);
  assert.equal(scheduler.status().timerRunning, true);
  scheduler.stop();
  assert.equal(scheduler.status().timerRunning, false);
}));

test('active 调度执行真实扫描且只留一条运行记录', () => withWork((dir) => {
  patchConfig(dir, { mode: 'active' });
  const scheduler = createScheduler({
    workDir: dir,
    watch: false,
    now: () => new Date('2026-12-14T02:31:00+08:00'),
  });
  try {
    scheduler.start();
    assert.equal(readScanRuns(dir).length, 1);
    assert.equal(readScanRuns(dir)[0].status, 'success');
    scheduler.tick(new Date('2026-12-14T02:32:00+08:00'));
    assert.equal(readScanRuns(dir).length, 1);
  } finally {
    scheduler.stop();
  }
}));

test('reload 从 manual 切到 active 后启动，切回 manual 停止', () => withWork((dir) => {
  const scheduler = createScheduler({ workDir: dir, watch: false, runScan: () => ({ status: 'success' }) });
  scheduler.start();
  patchConfig(dir, { mode: 'active' });
  scheduler.reload();
  assert.equal(scheduler.status().mode, 'active');
  assert.equal(scheduler.status().timerRunning, true);
  patchConfig(dir, { mode: 'manual' });
  scheduler.reload();
  assert.equal(scheduler.status().mode, 'manual');
  assert.equal(scheduler.status().timerRunning, false);
  scheduler.stop();
}));

test('reload 遇到无效配置保留上一份有效配置', () => withWork((dir) => {
  const scheduler = createScheduler({ workDir: dir, watch: false, runScan: () => ({ status: 'success' }) });
  scheduler.start();
  patchConfig(dir, { mode: 'active' });
  scheduler.reload();
  assert.equal(scheduler.status().mode, 'active');
  fs.writeFileSync(SCHEDULE(dir), '{ 这不是 JSON', 'utf8');
  scheduler.reload();
  assert.equal(scheduler.status().mode, 'active');
  assert.equal(scheduler.status().timerRunning, true);
  assert.ok(scheduler.status().last_error);
  scheduler.stop();
}));

test('文件变化可触发热加载并启动调度', async () => withWork(async (dir) => {
  const calls = [];
  const scheduler = createScheduler({
    workDir: dir,
    watch: true,
    now: () => new Date('2026-12-14T02:31:00+08:00'),
    runScan: (options) => { calls.push(options); return { status: 'success' }; },
  });
  try {
    scheduler.start();
    assert.equal(scheduler.status().timerRunning, false);
    assert.equal(calls.length, 0);
    patchConfig(dir, { mode: 'active' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(scheduler.status().mode, 'active');
    assert.equal(scheduler.status().timerRunning, true);
    assert.equal(calls.length, 1);
  } finally {
    scheduler.stop();
  }
}));

test('schedule:plan CLI 只读输出计划', () => withWork((dir) => {
  const result = spawnSync(process.execPath, ['src/commands/schedule-plan.mjs', '--work', dir, '--json'], {
    cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.mode, 'manual');
  assert.ok(plan.jobs.some((j) => j.id === 'nightly'));
  assert.equal(readScanRuns(dir).length, 0);
}));

test('scan CLI 显式执行一次并返回记录', () => withWork((dir) => {
  const result = spawnSync(process.execPath, ['src/commands/scan.mjs', '--work', dir, '--tier', 'nightly', '--trigger', 'manual', '--json'], {
    cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const record = JSON.parse(result.stdout);
  assert.equal(record.status, 'success');
  assert.equal(readScanRuns(dir).length, 1);
}));

async function waitForServer(url, child) {
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`serve 提前退出: ${child.exitCode}`);
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {
      // 控制台还没开始监听。
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('serve 启动超时');
}

test('serve 暴露只读计划接口，默认不启动执行计时器', async () => withWork(async (dir) => {
  const port = 8897;
  const child = spawn(process.execPath, ['src/commands/serve.mjs', '--work', dir, '--port', String(port)], {
    cwd: path.resolve('.'), stdio: 'ignore', windowsHide: true,
  });
  try {
    await waitForServer(`http://127.0.0.1:${port}/api/health`, child);
    const response = await fetch(`http://127.0.0.1:${port}/api/schedule`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.runtime.mode, 'manual');
    assert.equal(body.runtime.timerRunning, false);
    assert.ok(body.plan.jobs.some((job) => job.id === 'nightly'));
    assert.equal(readScanRuns(dir).length, 0);

    const pageCount = fs.readdirSync(path.join(dir, 'wiki')).filter((file) => file.endsWith('.md')).length;
    const scan = await fetch(`http://127.0.0.1:${port}/api/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'nightly', trigger: 'manual' }),
    });
    assert.equal(scan.status, 200);
    const scanBody = await scan.json();
    assert.equal(scanBody.record.status, 'success');
    assert.equal(readScanRuns(dir).length, 1);
    assert.equal(fs.readdirSync(path.join(dir, 'wiki')).filter((file) => file.endsWith('.md')).length, pageCount);

    const index = await fetch(`http://127.0.0.1:${port}/`).then((response) => response.text());
    assert.match(index, /扫描计划/);
    assert.match(index, /v0.4/);
  } finally {
    child.kill();
  }
}));
