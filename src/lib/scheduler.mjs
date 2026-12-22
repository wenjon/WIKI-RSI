import fs from 'node:fs';
import path from 'node:path';
import { readJson, workPaths } from './state.mjs';
import { evolutionTickConfig, fullScanConfig, latestRunAtOrBefore, loadSchedule, planSchedule } from './schedule.mjs';
import { readScanRuns, runFullScan as defaultRunFullScan, runScan as defaultRunScan } from './scanner.mjs';

function latestSuccessfulRun(workDir, tier) {
  const runs = readScanRuns(workDir).filter((run) => run.status === 'success' && run.tier === tier);
  return runs.at(-1) ?? null;
}

export function createScheduler({
  workDir,
  runScan = null,
  runFullScan = null,
  // v0.9：全量扫描调度默认关闭以保持 v0.1–v0.8 调度语义不变，
  // 生产入口（serve.mjs）显式打开；新测试也显式打开。
  enableFullScan = false,
  runEvolutionTick = null,
  now = () => new Date(),
  intervalMs = 15_000,
  watch = true,
} = {}) {
  let config = null;
  let timer = null;
  let watcher = null;
  let debounceTimer = null;
  let lastError = null;
  const fired = new Map();
  const inFlight = new Set();
  let lastEvolutionTickAt = null;
  let lastEvolutionTickResult = null;
  let evolutionSkippedLocked = 0;

  function evolutionEnabled() {
    const mode = readJson(workPaths(workDir).evolutionConfig, null)?.mode ?? 'off';
    return mode !== 'off';
  }

  /**
   * v1.0 A1：evolution_tick 是独立于 jobs[] 的顶层任务。
   * 仅在 schedule.evolution_tick.enabled=true 且 evolution.mode != off 时执行；
   * 先用 O_EXCL 抢 state/evolution.lock，抢不到记 skipped_locked 并跳过本轮。
   */
  function maybeRunEvolutionTick(atDate) {
    const tick = config ? evolutionTickConfig(config) : null;
    if (!tick?.enabled) return;
    if (!evolutionEnabled()) return;
    if (inFlight.has('evolution_tick')) return;
    const intervalMs = tick.interval_minutes * 60_000;
    if (lastEvolutionTickAt && atDate.getTime() - lastEvolutionTickAt.getTime() < intervalMs) return;
    const lockFile = workPaths(workDir).evolutionLock;
    let fd = null;
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ owner: 'scheduler', acquired_at: atDate.toISOString(), ttl_ms: intervalMs }));
      fs.closeSync(fd);
      fd = null;
    } catch {
      evolutionSkippedLocked += 1;
      lastEvolutionTickAt = atDate;
      lastEvolutionTickResult = { status: 'skipped_locked', at: atDate.toISOString() };
      return;
    }
    inFlight.add('evolution_tick');
    lastEvolutionTickAt = atDate;
    const finish = (status, payload = {}) => {
      lastEvolutionTickResult = { status, at: atDate.toISOString(), chain: tick.chain, ...payload };
      if (payload.error) lastError = payload.error;
      inFlight.delete('evolution_tick');
      try {
        fs.rmSync(lockFile, { force: true });
      } catch {
        /* 锁清理失败不阻塞调度 */
      }
    };
    try {
      const result = runEvolutionTick
        ? runEvolutionTick(workDir, { chain: tick.chain, now: atDate, trigger: 'schedule' })
        : { status: 'unsupported', reason: '未注入 runEvolutionTick' };
      // 进化 tick 是异步链路（含 Git 提交与账本），必须等 Promise 结束再释放锁。
      if (result && typeof result.then === 'function') {
        result.then((value) => finish('ran', { result: value })).catch((error) => {
          finish('error', { error: String(error?.message ?? error) });
        });
      } else {
        finish('ran', { result });
      }
    } catch (error) {
      finish('error', { error: String(error?.message ?? error) });
    }
  }

  function rememberLastRuns() {
    for (const job of config?.jobs ?? []) {
      const last = latestSuccessfulRun(workDir, job.tier);
      if (last?.ended_at) fired.set(job.id, new Date(last.ended_at));
    }
    const full = config && enableFullScan ? fullScanConfig(config) : null;
    if (full) {
      const last = latestSuccessfulRun(workDir, 'full');
      if (last?.ended_at) fired.set('full_scan', new Date(last.ended_at));
    }
  }

  function timedJobs() {
    const jobs = (config?.jobs ?? []).filter((job) => job.enabled && ['daily', 'weekly'].includes(job.trigger));
    const full = config && enableFullScan ? fullScanConfig(config) : null;
    if (full && full.enabled && ['daily', 'weekly'].includes(full.trigger)) {
      jobs.push({ ...full, id: 'full_scan', tier: 'full' });
    }
    return jobs;
  }

  function syncTimer() {
    const shouldRun = Boolean(config) && config.mode === 'active' && timedJobs().length > 0;
    if (shouldRun && !timer) {
      timer = setInterval(() => tick(), intervalMs);
      timer.unref?.();
    } else if (!shouldRun && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function tick(at = now()) {
    if (!config || config.mode !== 'active') return;
    const atDate = new Date(at);
    maybeRunEvolutionTick(atDate);
    for (const job of timedJobs()) {
      const due = latestRunAtOrBefore(job, atDate, config.timezone);
      if (!due) continue;
      const firedAt = fired.get(job.id);
      if (firedAt && due.getTime() <= firedAt.getTime()) continue;
      if (inFlight.has(job.id)) continue;
      fired.set(job.id, due);
      inFlight.add(job.id);
      try {
        // v0.9：full_scan 走分片+检查点的全量扫描，其余层级仍走增量扫描。
        const isFull = job.id === 'full_scan' || job.tier === 'full';
        const baseOptions = { workDir, tier: job.tier, trigger: job.trigger, now: atDate, schedule: config };
        let result;
        if (isFull) {
          const fullOptions = { trigger: job.trigger, now: atDate, schedule: config };
          result = runFullScan ? runFullScan(workDir, fullOptions) : defaultRunFullScan(workDir, fullOptions);
        } else {
          result = runScan ? runScan(baseOptions) : defaultRunScan(workDir, baseOptions);
        }
        if (result && typeof result.then === 'function') {
          result.catch((error) => {
            lastError = String(error.message ?? error);
          }).finally(() => inFlight.delete(job.id));
        } else {
          inFlight.delete(job.id);
        }
      } catch (error) {
        lastError = String(error.message ?? error);
        inFlight.delete(job.id);
      }
    }
  }

  function reload() {
    try {
      const next = loadSchedule(workDir);
      config = next;
      lastError = null;
      rememberLastRuns();
      syncTimer();
      if (config.mode === 'active') tick();
    } catch (error) {
      lastError = String(error.message ?? error);
    }
    return status();
  }

  function setupWatcher() {
    if (!watch || watcher) return;
    const file = workPaths(workDir).schedule;
    const stateDir = workPaths(workDir).state;
    try {
      watcher = fs.watch(stateDir, { persistent: false }, (_event, filename) => {
        if (filename && path.basename(String(filename)) !== path.basename(file)) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          reload();
        }, 150);
        debounceTimer.unref?.();
      });
      watcher.on('error', (error) => {
        lastError = String(error.message ?? error);
      });
    } catch (error) {
      lastError = String(error.message ?? error);
    }
  }

  function start() {
    config = loadSchedule(workDir);
    rememberLastRuns();
    setupWatcher();
    syncTimer();
    if (config.mode === 'active') tick();
    return status();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    if (watcher) watcher.close();
    watcher = null;
    inFlight.clear();
  }

  function status() {
    return {
      mode: config?.mode ?? null,
      timerRunning: Boolean(timer),
      watcherRunning: Boolean(watcher),
      last_error: lastError,
      evolution: {
        enabled: Boolean(config && evolutionTickConfig(config).enabled),
        mode: readJson(workPaths(workDir).evolutionConfig, null)?.mode ?? 'off',
        last_run: lastEvolutionTickResult,
        skipped_locked: evolutionSkippedLocked,
      },
      next: config ? planSchedule(config, now(), config.preview_count) : null,
      config: config ? JSON.parse(JSON.stringify(config)) : null,
    };
  }

  return {
    start,
    stop,
    reload,
    tick,
    status,
    getConfig: () => config,
    isRunning: () => Boolean(timer),
  };
}
