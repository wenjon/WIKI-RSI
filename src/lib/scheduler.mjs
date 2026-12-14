import fs from 'node:fs';
import path from 'node:path';
import { readJson, workPaths } from './state.mjs';
import { latestRunAtOrBefore, loadSchedule, planSchedule } from './schedule.mjs';
import { readScanRuns, runScan as defaultRunScan } from './scanner.mjs';

function latestSuccessfulRun(workDir, tier) {
  const runs = readScanRuns(workDir).filter((run) => run.status === 'success' && run.tier === tier);
  return runs.at(-1) ?? null;
}

export function createScheduler({
  workDir,
  runScan = null,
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

  function rememberLastRuns() {
    for (const job of config?.jobs ?? []) {
      const last = latestSuccessfulRun(workDir, job.tier);
      if (last?.ended_at) fired.set(job.id, new Date(last.ended_at));
    }
  }

  function timedJobs() {
    return (config?.jobs ?? []).filter((job) => job.enabled && ['daily', 'weekly'].includes(job.trigger));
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
    for (const job of timedJobs()) {
      const due = latestRunAtOrBefore(job, atDate, config.timezone);
      if (!due) continue;
      const firedAt = fired.get(job.id);
      if (firedAt && due.getTime() <= firedAt.getTime()) continue;
      if (inFlight.has(job.id)) continue;
      fired.set(job.id, due);
      inFlight.add(job.id);
      try {
        const options = { workDir, tier: job.tier, trigger: job.trigger, now: atDate, schedule: config };
        const result = runScan ? runScan(options) : defaultRunScan(workDir, options);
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
