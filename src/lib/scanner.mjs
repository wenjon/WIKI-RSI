import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, readJson, workPaths, writeJson } from './state.mjs';
import { changedFiles, head } from './git.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, evaluateQueries } from './query.mjs';
import { detectAll } from './detectors.mjs';
import { buildCandidates, readCandidates } from './candidates.mjs';
import { gateCandidates } from './gates.mjs';
import { loadSchedule } from './schedule.mjs';

function readGaps(workDir) {
  return readJson(path.join(workPaths(workDir).state, 'gaps.json'), { gaps: [] }).gaps ?? [];
}

function readRunsFile(workDir) {
  const file = workPaths(workDir).scanRuns;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function readScanRuns(workDir) {
  return readRunsFile(workDir);
}

function appendRun(workDir, record) {
  const p = workPaths(workDir);
  fs.mkdirSync(p.state, { recursive: true });
  fs.appendFileSync(p.scanRuns, `${JSON.stringify(record)}\n`, 'utf8');
}

function makeRunId(tier, now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  return `scan-${tier}-${stamp}`;
}

function acquireLock(workDir, { runId, tier, now, maxMinutes }) {
  const lockFile = workPaths(workDir).scanLock;
  const expiresAt = new Date(new Date(now).getTime() + Math.max(1, maxMinutes) * 60_000).toISOString();
  const payload = { run_id: runId, tier, pid: process.pid, started_at: new Date(now).toISOString(), expires_at: expiresAt };
  try {
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.closeSync(fd);
    return { acquired: true, payload };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = readJson(lockFile);
    if (existing && new Date(existing.expires_at).getTime() > new Date(now).getTime()) {
      return { acquired: false, existing };
    }
    try {
      fs.rmSync(lockFile, { force: true });
    } catch {
      // 释放陈旧锁失败时仍返回冲突，避免并发扫描。
      return { acquired: false, existing };
    }
    return acquireLock(workDir, { runId, tier, now, maxMinutes });
  }
}

function releaseLock(workDir, runId) {
  const lockFile = workPaths(workDir).scanLock;
  const existing = readJson(lockFile);
  if (!existing || existing.run_id === runId) {
    fs.rmSync(lockFile, { force: true });
  }
}

function pageHashes(store) {
  const hashes = {};
  for (const page of store.contentPages) {
    if (!fs.existsSync(page.filePath)) continue;
    hashes[page.id] = crypto.createHash('sha256').update(fs.readFileSync(page.filePath)).digest('hex');
  }
  return hashes;
}

function latestSuccessfulRun(workDir, tier = null) {
  const runs = readRunsFile(workDir).filter((run) => run.status === 'success' && run.head_after && (!tier || run.tier === tier));
  return runs.at(-1) ?? null;
}

function dirtyPageIds(workDir, store, glossary, lastRun) {
  if (!lastRun) return null;
  const files = changedFiles(workDir, lastRun.head_after);
  if (files.length === 0) return [];
  const ids = new Set();
  for (const file of files) {
    if (file.startsWith('wiki/') && file.endsWith('.md') && !file.endsWith('/log.md') && !file.endsWith('/index.md')) {
      const id = path.basename(file, '.md');
      if (store.get(id)) ids.add(id);
      for (const source of store.backlinks.get(id) ?? []) ids.add(source);
    }
    if (file.startsWith('raw/')) {
      const doc = [...glossary.index.docs].find((item) => item.path === file);
      if (doc) {
        for (const mention of doc.mentions ?? []) {
          if (store.get(mention)) ids.add(mention);
        }
      }
    }
  }
  for (const page of store.contentPages) {
    for (const source of page.sources) {
      const doc = glossary.index.docs.find((item) => item.doc_id === source.doc_id);
      if (doc && files.includes(doc.path)) ids.add(page.id);
    }
  }
  return [...ids];
}

function gapTouches(gap, allowed) {
  const ids = [gap.page_id, ...(gap.context?.pages ?? [])].filter(Boolean).map(String);
  return ids.some((id) => allowed.has(id));
}

function nextCandidateNumber(candidates) {
  let max = 0;
  for (const candidate of candidates) {
    const match = String(candidate.candidate_id ?? '').match(/cand-(\d+)/);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function mergeGaps(workDir, gaps, full) {
  if (full) {
    writeJson(path.join(workPaths(workDir).state, 'gaps.json'), { generated_at: new Date().toISOString(), gaps });
    return gaps;
  }
  const existing = readGaps(workDir);
  const byId = new Map(existing.map((gap) => [gap.gap_id, gap]));
  for (const gap of gaps) byId.set(gap.gap_id, gap);
  const merged = [...byId.values()];
  writeJson(path.join(workPaths(workDir).state, 'gaps.json'), { generated_at: new Date().toISOString(), gaps: merged });
  return merged;
}

function appendCandidates(workDir, candidates) {
  if (candidates.length === 0) return;
  const p = workPaths(workDir);
  for (const candidate of candidates) {
    writeJson(path.join(p.staging, `${candidate.candidate_id}.json`), candidate);
  }
  const all = [...readCandidates(workDir)];
  // readCandidates 已包含刚写入的文件；按 id 去重后再写汇总。
  const byId = new Map(all.map((candidate) => [candidate.candidate_id, candidate]));
  writeJson(path.join(p.state, 'candidates.json'), { generated_at: new Date().toISOString(), candidates: [...byId.values()] });
}

function skippedRecord({ runId, tier, trigger, now, startedAt, reason }) {
  return {
    run_id: runId,
    tier,
    trigger,
    planned_at: new Date(now).toISOString(),
    started_at: startedAt.toISOString(),
    ended_at: new Date().toISOString(),
    status: 'skipped',
    reason,
    pages_total: 0,
    pages_scanned: 0,
    pages_skipped: 0,
    gaps_detected: 0,
    candidates_created: 0,
    llm_calls: 0,
    truncated: false,
  };
}

export function runScan(workDir, { tier = 'nightly', trigger = 'manual', now = new Date(), schedule = null } = {}) {
  const config = schedule ?? loadSchedule(workDir);
  const job = config.jobs.find((item) => item.tier === tier);
  if (!job) throw new Error(`扫描计划没有层级: ${tier}`);
  const runNow = new Date(now);
  const startedAt = new Date();
  const runId = makeRunId(tier, runNow);
  const base = { runId, tier, trigger, now: runNow, startedAt };

  if (job.requires_llm) {
    const record = skippedRecord({ ...base, reason: 'llm_not_configured' });
    appendRun(workDir, record);
    appendEvent(workDir, { type: 'scan', run_id: runId, tier, trigger, status: 'skipped', reason: 'llm_not_configured' });
    return record;
  }

  const lock = acquireLock(workDir, { runId, tier, now: runNow, maxMinutes: job.budget.max_minutes });
  if (!lock.acquired) {
    const record = skippedRecord({ ...base, reason: 'locked' });
    appendRun(workDir, record);
    appendEvent(workDir, { type: 'scan', run_id: runId, tier, trigger, status: 'skipped', reason: 'locked' });
    return record;
  }

  try {
    const headBefore = head(workDir);
    const store = loadStore(workDir);
    const glossary = loadGlossary(workDir);
    const search = buildSearchIndex(store);
    const queries = readJson(workPaths(workDir).queries, { queries: [] }).queries ?? [];
    const queryEval = evaluateQueries(store, glossary, search, queries);
    const allGaps = detectAll(store, glossary, queryEval);

    const lastRun = latestSuccessfulRun(workDir);
    const dirty = tier === 'quick' ? dirtyPageIds(workDir, store, glossary, lastRun) : null;
    const totalPages = store.contentPages.map((page) => page.id);
    const requested = dirty === null ? totalPages : dirty;
    const allowedIds = requested.slice(0, job.budget.max_pages);
    const allowed = new Set(allowedIds);
    const truncated = requested.length > job.budget.max_pages;
    const scopedGaps = (tier !== 'quick' && !truncated)
      ? allGaps
      : allGaps.filter((gap) => gapTouches(gap, allowed));

    const existingCandidates = readCandidates(workDir);
    const existingGapIds = new Set(existingCandidates.map((candidate) => candidate.gap_id));
    const newCandidates = buildCandidates(scopedGaps.filter((gap) => !existingGapIds.has(gap.gap_id)), store, glossary);
    let number = nextCandidateNumber(existingCandidates);
    for (const candidate of newCandidates) {
      candidate.candidate_id = `cand-${String(number++).padStart(2, '0')}`;
    }
    const gates = gateCandidates(newCandidates, { store, glossary });
    for (let i = 0; i < newCandidates.length; i++) {
      newCandidates[i].gate = gates[i];
      newCandidates[i].status = 'pending';
    }

    const hashes = pageHashes(store);
    const previousHashes = lastRun?.page_hashes ?? {};
    const pagesSkipped = allowedIds.filter((id) => previousHashes[id] && previousHashes[id] === hashes[id]).length;
    mergeGaps(workDir, scopedGaps, tier !== 'quick');
    appendCandidates(workDir, newCandidates);

    const record = {
      run_id: runId,
      tier,
      trigger,
      planned_at: runNow.toISOString(),
      started_at: startedAt.toISOString(),
      ended_at: new Date().toISOString(),
      status: 'success',
      head_before: headBefore,
      head_after: head(workDir),
      pages_total: totalPages.length,
      pages_scanned: allowedIds.length,
      pages_skipped: pagesSkipped,
      dirty_pages: dirty ?? [],
      gaps_detected: scopedGaps.length,
      candidates_created: newCandidates.length,
      llm_calls: 0,
      truncated,
      budget: job.budget,
      page_hashes: hashes,
    };
    appendRun(workDir, record);
    appendEvent(workDir, { type: 'scan', run_id: runId, tier, trigger, status: 'success', gaps: scopedGaps.length, candidates: newCandidates.length, truncated });
    return record;
  } catch (error) {
    const record = {
      ...skippedRecord({ ...base, reason: 'failed' }),
      status: 'failed',
      error: String(error.message ?? error),
      head_before: head(workDir),
    };
    appendRun(workDir, record);
    appendEvent(workDir, { type: 'scan', run_id: runId, tier, trigger, status: 'failed', error: record.error });
    return record;
  } finally {
    releaseLock(workDir, runId);
  }
}

// ---------------------------------------------------------------------------
// v0.9 全量扫描（full-scan）
// 机制：定时每天一次 + 手动触发；轻量级（几十个文档）采用串行分片 + 检查点续扫。
// 分片串行（并发固定 1）、窗口与页面预算可配、单实例锁（过期可接管）、
// 结果产出全量缺口报告与相对上轮的差异（新增/持续/已消除）。
// ---------------------------------------------------------------------------

export const FULL_SCAN_DEFAULTS = {
  shard_size: 20,
  concurrency: 1,
  max_minutes: 10,
  max_pages: 200,
  lock_minutes: 30,
};

function chunk(list, size) {
  const result = [];
  for (let i = 0; i < list.length; i += size) result.push(list.slice(i, i + size));
  return result;
}

function readCheckpoint(workDir) {
  return readJson(workPaths(workDir).scanCheckpoints, null);
}

export function readFullScanCheckpoint(workDir) {
  return readCheckpoint(workDir);
}

/**
 * 4.5 结果分发：最近一次成功全量扫描的缺口差异（新增 / 持续 / 已消除）。
 * 数据只在扫描运行记录里有一份，这里只读投影，不额外落盘第二套状态。
 */
export function readLatestGapDiff(workDir) {
  const runs = readScanRuns(workDir)
    .filter((run) => run && run.tier === 'full' && run.status === 'success' && run.gap_diff && typeof run.gap_diff === 'object');
  const latest = runs.at(-1) ?? null;
  if (!latest) return null;
  return {
    ...latest.gap_diff,
    run_id: latest.run_id ?? null,
    generated_at: latest.finished_at ?? latest.started_at ?? null,
    truncated: latest.truncated === true,
    stop_reason: latest.stop_reason ?? null,
    pages_scanned: latest.pages_scanned ?? null,
  };
}

function writeCheckpoint(workDir, value) {
  writeJson(workPaths(workDir).scanCheckpoints, value);
}

/**
 * 单实例锁 + 过期接管留痕（4.3）。
 * 复用既有 acquireLock，额外记录是否清理了过期锁及原因。
 */
function acquireLockWithTakeover(workDir, { runId, tier, now, lockMinutes }) {
  const lockFile = workPaths(workDir).scanLock;
  let stale = null;
  if (fs.existsSync(lockFile)) {
    const existing = readJson(lockFile);
    if (!existing) {
      stale = { reason: 'unreadable' };
      fs.rmSync(lockFile, { force: true });
    } else if (new Date(existing.expires_at).getTime() <= new Date(now).getTime()) {
      stale = { reason: 'expired', run_id: existing.run_id ?? null, expires_at: existing.expires_at ?? null };
      fs.rmSync(lockFile, { force: true });
    }
  }
  const result = acquireLock(workDir, { runId, tier, now, maxMinutes: lockMinutes });
  return { ...result, stale };
}

function fullRecord({ runId, trigger, now, startedAt, extra = {} }) {
  return {
    run_id: runId,
    tier: 'full',
    trigger,
    planned_at: new Date(now).toISOString(),
    started_at: startedAt.toISOString(),
    ended_at: new Date().toISOString(),
    status: 'success',
    pages_total: 0,
    pages_scanned: 0,
    pages_skipped: 0,
    shards_total: 0,
    shards_done: 0,
    shards_skipped: 0,
    gaps_detected: 0,
    candidates_created: 0,
    llm_calls: 0,
    truncated: false,
    stop_reason: 'completed',
    ...extra,
  };
}

export function runFullScan(workDir, {
  trigger = 'manual',
  now = new Date(),
  resume = false,
  shardSize = null,
  maxMinutes = null,
  maxPages = null,
  lockMinutes = null,
  schedule = null,
  dryRun = false,
} = {}) {
  const config = schedule ?? loadSchedule(workDir);
  const job = config.jobs.find((item) => item.tier === 'full') ?? null;
  const size = shardSize ?? job?.shard_size ?? FULL_SCAN_DEFAULTS.shard_size;
  const windowMinutes = maxMinutes ?? job?.budget?.max_minutes ?? FULL_SCAN_DEFAULTS.max_minutes;
  const pageBudget = maxPages ?? job?.budget?.max_pages ?? FULL_SCAN_DEFAULTS.max_pages;
  const lockWindow = lockMinutes ?? job?.lock_minutes ?? FULL_SCAN_DEFAULTS.lock_minutes;

  if (!Number.isFinite(size) || size < 1) throw new Error('shard_size 必须是正整数');
  if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) throw new Error('max_minutes 必须是正数');
  if (!Number.isFinite(pageBudget) || pageBudget <= 0) throw new Error('max_pages 必须是正数');

  const runNow = new Date(now);
  const startedAt = new Date();
  const startedMs = startedAt.getTime();
  const runId = makeRunId('full', runNow);

  // dry-run 只读：不抢锁、不落盘、不建候选（供 CLI/API 预演）。
  if (dryRun) {
    const store = loadStore(workDir);
    const shards = chunk(store.contentPages.map((page) => page.id), size);
    return fullRecord({
      runId,
      trigger,
      now: runNow,
      startedAt,
      extra: {
        status: 'preview',
        dry_run: true,
        pages_total: store.contentPages.length,
        shards_total: shards.length,
        budget: { shard_size: size, concurrency: FULL_SCAN_DEFAULTS.concurrency, max_minutes: windowMinutes, max_pages: pageBudget },
      },
    });
  }

  const lock = acquireLockWithTakeover(workDir, { runId, tier: 'full', now: runNow, lockMinutes: lockWindow });
  if (!lock.acquired) {
    const record = fullRecord({
      runId,
      trigger,
      now: runNow,
      startedAt,
      extra: { status: 'skipped', reason: 'locked', lock_holder: lock.existing ?? null },
    });
    appendRun(workDir, record);
    appendEvent(workDir, { type: 'scan', run_id: runId, tier: 'full', trigger, status: 'skipped', reason: 'locked' });
    return record;
  }

  try {
    const headBefore = head(workDir);
    const store = loadStore(workDir);
    const glossary = loadGlossary(workDir);
    const search = buildSearchIndex(store);
    const queries = readJson(workPaths(workDir).queries, { queries: [] }).queries ?? [];
    const queryEval = evaluateQueries(store, glossary, search, queries);
    const allGaps = detectAll(store, glossary, queryEval);
    const hashes = pageHashes(store);

    const pageIds = store.contentPages.map((page) => page.id);
    const shards = chunk(pageIds, size);
    const previousCheckpoint = resume ? readCheckpoint(workDir) : null;
    const previousShards = new Map((previousCheckpoint?.shards ?? []).map((item) => [item.index, item]));

    const checkpoint = {
      version: 1,
      run_id: runId,
      created_at: previousCheckpoint?.created_at ?? startedAt.toISOString(),
      updated_at: startedAt.toISOString(),
      shard_size: size,
      resume_of: resume ? previousCheckpoint?.run_id ?? null : null,
      shards: resume && previousCheckpoint ? previousCheckpoint.shards.slice() : [],
    };

    const existingCandidates = readCandidates(workDir);
    const existingGapIds = new Set(existingCandidates.map((candidate) => candidate.gap_id));
    let number = nextCandidateNumber(existingCandidates);

    const processedGaps = [];
    let pagesScanned = 0;
    let pagesSkipped = 0;
    let shardsDone = 0;
    let shardsSkipped = 0;
    let candidatesCreated = 0;
    let stopReason = 'completed';
    let truncated = false;

    for (const [index, shardPageIds] of shards.entries()) {
      const shardSet = new Set(shardPageIds);
      const previous = previousShards.get(index);
      const shardHashes = {};
      for (const id of shardPageIds) shardHashes[id] = hashes[id] ?? null;
      const unchanged = previous
        && previous.status === 'done'
        && previous.page_ids.length === shardPageIds.length
        && previous.page_ids.every((id) => previous.page_hashes?.[id] === shardHashes[id]);

      if (unchanged) {
        // 已完成且未变更的分片：续扫时跳过，不重复建候选（4.2）。
        pagesSkipped += shardPageIds.length;
        shardsSkipped += 1;
        for (const gap of allGaps) {
          if (gapTouches(gap, shardSet)) processedGaps.push(gap);
        }
        continue;
      }

      const elapsedMinutes = (Date.now() - startedMs) / 60_000;
      if (elapsedMinutes >= windowMinutes) {
        stopReason = 'window_timeout';
        truncated = true;
        break;
      }
      if (pagesScanned >= pageBudget) {
        stopReason = 'page_budget';
        truncated = true;
        break;
      }

      const shardGaps = allGaps.filter((gap) => gapTouches(gap, shardSet));
      processedGaps.push(...shardGaps);
      const freshGaps = shardGaps.filter((gap) => !existingGapIds.has(gap.gap_id));
      const shardCandidates = buildCandidates(freshGaps, store, glossary);
      for (const candidate of shardCandidates) {
        candidate.candidate_id = `cand-${String(number++).padStart(2, '0')}`;
      }
      const gates = gateCandidates(shardCandidates, { store, glossary });
      for (let i = 0; i < shardCandidates.length; i++) {
        shardCandidates[i].gate = gates[i];
        shardCandidates[i].status = 'pending';
        existingGapIds.add(shardCandidates[i].gap_id);
      }
      appendCandidates(workDir, shardCandidates);
      candidatesCreated += shardCandidates.length;
      pagesScanned += shardPageIds.length;
      shardsDone += 1;

      checkpoint.shards.push({
        index,
        page_ids: shardPageIds,
        status: 'done',
        page_hashes: shardHashes,
        gaps: shardGaps.length,
        candidates: shardCandidates.length,
        at: new Date().toISOString(),
      });
      checkpoint.updated_at = new Date().toISOString();
      writeCheckpoint(workDir, checkpoint);
    }

    // 分片全部处理完（含续扫跳过）才算完整，否则是部分结果。
    const complete = !truncated && checkpoint.shards.filter((item) => item.status === 'done').length === shards.length;
    if (!complete && !truncated) {
      stopReason = 'incomplete';
      truncated = true;
    }

    const deduped = new Map(processedGaps.map((gap) => [gap.gap_id, gap]));
    const scopedGaps = [...deduped.values()];
    // 完整全量替换 gaps.json；部分结果用合并，避免丢失未扫描分片的既有缺口。
    mergeGaps(workDir, complete ? allGaps : scopedGaps, complete);

    const previousFull = readRunsFile(workDir)
      .filter((run) => run.tier === 'full' && run.status === 'success' && Array.isArray(run.gap_ids))
      .at(-1) ?? null;
    const previousIds = new Set(previousFull?.gap_ids ?? []);
    const currentIds = new Set((complete ? allGaps : scopedGaps).map((gap) => gap.gap_id));
    const gapDiff = {
      base_run_id: previousFull?.run_id ?? null,
      partial: !complete,
      new: [...currentIds].filter((id) => !previousIds.has(id)).length,
      persistent: [...currentIds].filter((id) => previousIds.has(id)).length,
      resolved: [...previousIds].filter((id) => !currentIds.has(id)).length,
    };

    const rss = process.memoryUsage?.().rss ?? 0;
    const record = fullRecord({
      runId,
      trigger,
      now: runNow,
      startedAt,
      extra: {
        status: 'success',
        head_before: headBefore,
        head_after: head(workDir),
        pages_total: pageIds.length,
        pages_scanned: pagesScanned,
        pages_skipped: pagesSkipped,
        shards_total: shards.length,
        shards_done: shardsDone,
        shards_skipped: shardsSkipped,
        gaps_detected: (complete ? allGaps : scopedGaps).length,
        candidates_created: candidatesCreated,
        truncated,
        stop_reason: stopReason,
        resumed_from: checkpoint.resume_of,
        elapsed_ms: Date.now() - startedMs,
        resource: { rss_mb: Math.round(rss / (1024 * 1024) * 10) / 10 },
        budget: { shard_size: size, concurrency: FULL_SCAN_DEFAULTS.concurrency, max_minutes: windowMinutes, max_pages: pageBudget, lock_minutes: lockWindow },
        lock_takeover: lock.stale ?? null,
        gap_ids: [...(complete ? currentIds : currentIds)],
        gap_diff: gapDiff,
        checkpoint: { path: workPaths(workDir).scanCheckpoints, shards_done: checkpoint.shards.length },
        page_hashes: hashes,
      },
    });
    appendRun(workDir, record);
    appendEvent(workDir, {
      type: 'scan',
      run_id: runId,
      tier: 'full',
      trigger,
      status: 'success',
      gaps: record.gaps_detected,
      candidates: record.candidates_created,
      truncated,
      stop_reason: stopReason,
    });
    return record;
  } catch (error) {
    const record = fullRecord({
      runId,
      trigger,
      now: runNow,
      startedAt,
      extra: {
        status: 'failed',
        error: String(error.message ?? error),
        head_before: head(workDir),
        elapsed_ms: Date.now() - startedMs,
      },
    });
    appendRun(workDir, record);
    appendEvent(workDir, { type: 'scan', run_id: runId, tier: 'full', trigger, status: 'failed', error: record.error });
    return record;
  } finally {
    releaseLock(workDir, runId);
  }
}
