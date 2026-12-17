import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureWork, DEFAULT_WORK, readJson, readEvents, workPaths, appendEvent } from '../lib/state.mjs';
import { loadStore, serializePageObject } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, query } from '../lib/query.mjs';
import { readCandidates } from '../lib/candidates.mjs';
import { recordReview, readReviews } from '../lib/review.mjs';
import { applyOperations, rollbackBatch, readBatches } from '../lib/pageops.mjs';
import { applyWithRegressionGate } from '../lib/regression.mjs';
import { loadTruth, matchTruthToGaps, loadReports } from '../lib/metrics.mjs';
import { gateCandidates } from '../lib/gates.mjs';
import { recomputeFinalReport } from '../lib/evaluate.mjs';
import { fileAt, head, log as gitLog } from '../lib/git.mjs';
import { parseArgs } from '../lib/cli.mjs';
import { createScheduler } from '../lib/scheduler.mjs';
import { loadSchedule, planSchedule } from '../lib/schedule.mjs';
import { readScanRuns, runScan } from '../lib/scanner.mjs';
import { buildGapReport, readInteractions, readLiveGaps, recordInteraction } from '../lib/interactions.mjs';
import { syncExternalSources } from '../lib/connectors.mjs';
import { applyOnlineGuideline, loadEffectiveEnterprisePolicy } from '../lib/guideline-policy.mjs';
import { agentQuery } from '../lib/agent-query.mjs';
import { runEnterpriseAgentLoop, readAgentRuns } from '../lib/agent-loop.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(HERE, '..', 'ui');
const { flags } = parseArgs();
const workDir = path.resolve(flags.work ?? DEFAULT_WORK);
const port = Number(flags.port ?? 8787);
const host = '127.0.0.1';

ensureWork(workDir, { reset: false });
const p = workPaths(workDir);
const scheduler = createScheduler({ workDir });
try {
  scheduler.start();
} catch (error) {
  console.error(`扫描调度启动失败：${error.message}`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function parseBody(req, res) {
  try {
    const body = await readBody(req);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('请求体必须是 JSON 对象');
    }
    return body;
  } catch (error) {
    sendJson(res, 400, { error: error.message });
    return null;
  }
}

function buildState() {
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const index = buildSearchIndex(store);
  const candidates = readCandidates(workDir);
  const gapsFile = readJson(path.join(p.state, 'gaps.json'), { gaps: [] });
  const gaps = gapsFile.gaps ?? [];
  let truthGapMap = {};
  try {
    const truth = loadTruth(workDir);
    const matched = matchTruthToGaps(truth, gaps).matched;
    truthGapMap = Object.fromEntries(matched.map(({ defect, gap }) => [gap.gap_id, defect]));
  } catch {
    truthGapMap = {};
  }
  const summary = readJson(p.summary, null);
  const reports = loadReports(workDir);
  const batches = readBatches(workDir);
  const reviews = readReviews(workDir);
  const gapsFinal = readJson(path.join(p.state, 'gaps-final.json'), { gaps: [] }).gaps ?? [];
  const eventList = readEvents(workDir).slice(-120).reverse();
  const interactions = readInteractions(workDir);
  const liveGaps = readLiveGaps(workDir);
  const gapReport = buildGapReport(workDir);
  return {
    generated_at: new Date().toISOString(),
    work_dir: workDir,
    git: { head: head(workDir), log: gitLog(workDir, 30) },
    summary,
    reports,
    counts: {
      pages: store.contentPages.length,
      gaps: gaps.length,
      gaps_final: gapsFinal.length,
      candidates: candidates.length,
      pending: candidates.filter((c) => c.status === 'pending').length,
      approved: candidates.filter((c) => c.status === 'approved').length,
      applied: candidates.filter((c) => c.status === 'applied').length,
      rejected: candidates.filter((c) => c.status === 'rejected').length,
      batches: batches.length,
      interactions: interactions.length,
      live_gaps: liveGaps.length,
    },
    pages: [...store.pages.values()].map((page) => ({
      id: page.id,
      title: page.title,
      type: page.type,
      status: page.status,
      aliases: page.aliases,
      tags: page.tags,
      confidence: page.confidence,
      doc_version: page.doc_version,
      updated_at: page.updated_at,
      protected: page.protected,
      sources: page.sources,
      attributes: page.attributes,
      conflicts: page.conflicts,
      body: page.body,
      unresolved: page.links.filter((l) => !l.page_id).map((l) => l.target),
    })),
    gaps: gaps.map((gap) => ({
      ...gap,
      truth: truthGapMap[gap.gap_id]
        ? { defect_id: truthGapMap[gap.gap_id].defect_id, note: truthGapMap[gap.gap_id].note }
        : null,
    })),
    gaps_final: gapsFinal,
    candidates,
    reviews,
    batches,
    events: eventList,
    interactions: interactions.slice(-60).reverse(),
    live_gaps: liveGaps,
    gap_report: gapReport,
    eval_latest: readJson(path.join(p.state, 'eval-latest.json'), null),
    enterprise_policy: loadEffectiveEnterprisePolicy(workDir),
    agent_runs: readAgentRuns(workDir).slice(-10).reverse(),
  };
}

function candidateFile(candidate) {
  const pageId = candidate.operation === 'CREATE_PAGE'
    ? candidate.proposed_value?.page?.id
    : candidate.page_id;
  return pageId ? `wiki/${pageId}.md` : null;
}

function buildCandidateDiff(workDir, candidate) {
  const file = candidateFile(candidate);
  if (!file) return { candidate_id: candidate.candidate_id, file: null, before: null, after: null };

  if (candidate.status === 'applied' && candidate.applied_commit) {
    return {
      candidate_id: candidate.candidate_id,
      file,
      before: fileAt(workDir, `${candidate.applied_commit}^`, file),
      after: fileAt(workDir, candidate.applied_commit, file),
      status: candidate.status,
      commit: candidate.applied_commit,
    };
  }

  if (candidate.status === 'rejected') {
    return {
      candidate_id: candidate.candidate_id,
      file,
      before: null,
      after: null,
      status: candidate.status,
      note: '候选已驳回，未生成待审核变更。',
    };
  }

  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const before = fs.existsSync(path.join(workDir, file)) ? fs.readFileSync(path.join(workDir, file), 'utf8') : null;
  const result = applyOperations(store, [candidate], glossary, workDir);
  const page = result.pages.get(candidate.operation === 'CREATE_PAGE'
    ? candidate.proposed_value.page.id
    : candidate.page_id);
  return {
    candidate_id: candidate.candidate_id,
    file,
    before,
    after: page ? serializePageObject(page) : null,
    status: candidate.status,
  };
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  if (req.method === 'GET' && route === '/api/health') {
    return sendJson(res, 200, { ok: true, version: '0.8.0', head: head(workDir), work_dir: workDir, port });
  }
  if (req.method === 'GET' && route === '/api/state') {
    return sendJson(res, 200, buildState());
  }
  if (req.method === 'GET' && route === '/api/agent/status') {
    return sendJson(res, 200, {
      policy: loadEffectiveEnterprisePolicy(workDir),
      runs: readAgentRuns(workDir).slice(-20).reverse(),
    });
  }
  if (req.method === 'POST' && route === '/api/agent/run') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const record = await runEnterpriseAgentLoop(workDir, {
        cycles: body.cycles ?? null,
        sources: Array.isArray(body.sources) ? body.sources : null,
        guideline: body.guideline ?? null,
        extractor: body.extractor ?? 'rule',
        useLlm: body.use_llm === true,
        dryRun: body.dry_run === true,
      });
      return sendJson(res, 200, { ok: true, record });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && route === '/api/sync') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const result = await syncExternalSources(workDir, {
        sources: Array.isArray(body.sources) ? body.sources : null,
        dryRun: body.dry_run === true,
      });
      return sendJson(res, 200, { ok: true, result });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && route === '/api/guideline/apply') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const result = await applyOnlineGuideline(workDir, {
        url: body.url ?? null,
        file: body.file ?? null,
        text: body.text ?? null,
        useLlm: body.use_llm === true,
        dryRun: body.dry_run === true,
        author: body.author ?? 'ui:guideline',
      });
      return sendJson(res, 200, { ok: true, result });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'GET' && route === '/api/query/agent') {
    const question = (url.searchParams.get('q') ?? '').trim();
    if (!question) return sendJson(res, 400, { error: '缺少查询参数 q' });
    const useLlm = url.searchParams.get('llm') !== '0';
    const result = await agentQuery(workDir, question, { useLlm });
    return sendJson(res, 200, result);
  }
  if (req.method === 'GET' && route === '/api/candidate-diff') {
    const id = (url.searchParams.get('id') ?? '').trim();
    if (!id) return sendJson(res, 400, { error: '缺少候选 id' });
    const candidate = readCandidates(workDir).find((c) => c.candidate_id === id);
    if (!candidate) return sendJson(res, 404, { error: '候选不存在' });
    try {
      return sendJson(res, 200, buildCandidateDiff(workDir, candidate));
    } catch (error) {
      return sendJson(res, 400, { error: `生成候选预览失败：${error.message}` });
    }
  }
  if (req.method === 'GET' && route === '/api/schedule') {
    const schedule = loadSchedule(workDir);
    const plan = planSchedule(schedule, new Date(), schedule.preview_count);
    return sendJson(res, 200, {
      schedule,
      plan,
      runtime: scheduler.status(),
      runs: readScanRuns(workDir).slice(-20).reverse(),
    });
  }
  if (req.method === 'POST' && route === '/api/scan') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const record = runScan(workDir, {
        tier: body.tier ?? 'nightly',
        trigger: body.trigger ?? 'manual',
        now: new Date(),
      });
      return sendJson(res, 200, { ok: record.status === 'success', record });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'GET' && route === '/api/query') {
    const question = (url.searchParams.get('q') ?? '').trim();
    if (!question) return sendJson(res, 400, { error: '缺少查询参数 q' });
    const store = loadStore(workDir);
    const glossary = loadGlossary(workDir);
    const index = buildSearchIndex(store);
    return sendJson(res, 200, query(store, glossary, index, question));
  }
  if (req.method === 'GET' && route === '/api/interactions') {
    return sendJson(res, 200, {
      interactions: readInteractions(workDir).slice(-60).reverse(),
      live_gaps: readLiveGaps(workDir),
    });
  }
  if (req.method === 'POST' && route === '/api/interactions') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const result = recordInteraction(workDir, {
        type: body.type ?? 'query',
        text: body.text ?? body.q,
        title: body.title ?? null,
        page_id: body.page_id ?? null,
        parent_id: body.parent_id ?? null,
        actor: body.actor ?? '工程师',
      });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'GET' && route === '/api/gap-report') {
    return sendJson(res, 200, { gaps: buildGapReport(workDir) });
  }
  if (req.method === 'POST' && route === '/api/review') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const decision = recordReview(workDir, body.candidate_id, {
        verdict: body.verdict,
        reason: body.reason ?? null,
        reviewer: body.reviewer ?? 'ui:local',
        modified_value: body.modified_value ?? null,
      });
      appendEvent(workDir, { type: 'review', candidate_id: body.candidate_id, verdict: body.verdict, reason: body.reason ?? null });
      const gates = readCandidates(workDir).filter((c) => c.status === 'pending').map((c) => c.candidate_id);
      return sendJson(res, 200, { ok: true, decision, pending: gates.length });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && route === '/api/apply') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const batch = applyWithRegressionGate(workDir, { reviewer: body.reviewer ?? 'ui:local' });
      recomputeFinalReport(workDir);
      return sendJson(res, 200, { ok: true, batch });
    } catch (error) {
      const status = error.code?.startsWith('REGRESSION_') ? 409 : 400;
      return sendJson(res, status, { error: error.message, code: error.code ?? null, regression: error.regression ?? null });
    }
  }
  if (req.method === 'POST' && route === '/api/rollback') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const record = rollbackBatch(workDir, body.batch_id, {
        reviewer: body.reviewer ?? 'ui:local',
        reason: body.reason ?? 'UI 回滚',
      });
      recomputeFinalReport(workDir);
      return sendJson(res, 200, { ok: true, batch: record });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && route === '/api/gate') {
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const store = loadStore(workDir);
      const glossary = loadGlossary(workDir);
      const candidate = readCandidates(workDir).find((c) => c.candidate_id === body.candidate_id);
      if (!candidate) return sendJson(res, 404, { error: '候选不存在' });
      const gates = gateCandidates([candidate], { store, glossary });
      return sendJson(res, 200, { ok: true, gate: gates[0] });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  return sendJson(res, 404, { error: '未知 API 路由' });
}

function serveStatic(req, res, url) {
  const pathname = decodeURIComponent(url.pathname);
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(UI_DIR, relative);
  if (!file.startsWith(UI_DIR + path.sep) && file !== path.join(UI_DIR, 'index.html')) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('禁止访问');
    return;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('页面不存在');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${host}:${port}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET') {
      serveStatic(req, res, url);
    } else {
      sendJson(res, 405, { error: '方法不允许' });
    }
  } catch (error) {
    if (!res.headersSent) sendJson(res, 500, { error: error.message });
    else res.end();
  }
});

server.listen(port, host, () => {
  console.log(`Wiki RSI v0.8 治理控制台已启动：http://${host}:${port}`);
  console.log(`工作区：${workDir}（HEAD ${head(workDir) ?? '无'}）`);
  console.log(`扫描调度：${scheduler.status().mode === 'active' ? '已激活（持续调度）' : '手动模式（不自动运行）'}`);
  console.log('仅监听本机回环地址，不对外网开放。按 Ctrl+C 停止。');
});

function shutdown() {
  scheduler.stop();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
