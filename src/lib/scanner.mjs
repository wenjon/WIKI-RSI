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
