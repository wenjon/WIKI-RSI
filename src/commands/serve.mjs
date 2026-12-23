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
import { readFullScanCheckpoint, readLatestGapDiff, readScanRuns, runFullScan, runScan } from '../lib/scanner.mjs';
import { buildGapReport, readInteractions, readLiveGaps, recordInteraction } from '../lib/interactions.mjs';
import { syncExternalSources } from '../lib/connectors.mjs';
import { applyOnlineGuideline, loadEffectiveEnterprisePolicy } from '../lib/guideline-policy.mjs';
import { agentQuery } from '../lib/agent-query.mjs';
import { runEnterpriseAgentLoop, readAgentRuns } from '../lib/agent-loop.mjs';
import { ingestAll } from '../lib/ingest.mjs';
import { auditAction, identityView, readUsers, resolveRole } from '../lib/users.mjs';
import {
  assertAuthConfig,
  authenticate,
  authorize,
  createSessionToken,
  externalMountsFromRegistry,
  readAuthConfig,
  requireAuthorize,
  spacesFromRegistry,
  verifyPassword,
} from '../lib/auth.mjs';
import crypto from 'node:crypto';
import {
  loadRagConfig,
  saveRagConfig,
  manualReplace,
  replaceRemoteContent,
  deprecateRemoteContent,
  readRagDeprecations,
  RAG_CONTENT_CLASSES,
} from '../lib/rag-connector.mjs';
import { jointQuery, readJointQueries } from '../lib/joint-query.mjs';
import { buildDecisionWindow, applyDecisionAction, DECISION_ACTIONS } from '../lib/decision-window.mjs';
import { recordFeedbackUsage, recordQueryUsage, usageEnabled } from '../lib/usage-events.mjs';
import { inspectSpacesStructure, adviseSpacesMode, resolveSpacesModeSafe } from '../lib/spaces-config.mjs';
import { buildSpacesAudit } from '../lib/spaces-audit.mjs';
import { scanAllSpaces, queryWithSpaces } from '../lib/spaces-directory.mjs';
import { readOpsDashboard } from '../lib/ops-metrics.mjs';
import {
  createMaterialRequest,
  getMaterialRequest,
  listMaterialRequests,
  uploadMaterial,
  linkMaterial,
  cancelMaterialRequest,
  ALLOWED_EXTENSIONS,
  MAX_UPLOAD_BYTES,
} from '../lib/material-request.mjs';
import { readNotifications, escalateDueNotifications, notifyAutoUpdated, notificationConfig, saveNotificationConfig } from '../lib/notify.mjs';
import { runEvolutionTick } from '../lib/evolution.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(HERE, '..', 'ui');
const { flags } = parseArgs();
const workDir = path.resolve(flags.work ?? DEFAULT_WORK);
const port = Number(flags.port ?? 8787);
const host = '127.0.0.1';

ensureWork(workDir, { reset: false });
const p = workPaths(workDir);

// v1.0 A1：启动时认证 fail-closed。demo 只允许“单库 + localhost + 无外部挂载”；
// local 模式必须配置 scrypt 口令与 session_secret。`--check-auth` 只检查后退出。
let authConfig = null;
try {
  authConfig = assertAuthConfig(workDir, {
    host,
    spaces: spacesFromRegistry(workDir),
    externalMounts: externalMountsFromRegistry(workDir),
  });
} catch (error) {
  console.error(`认证配置无效（fail-closed，服务不启动）：${error?.message ?? error}`);
  if (Array.isArray(error?.violations) && error.violations.length) {
    for (const violation of error.violations) console.error(`- [${violation.code}] ${violation.detail}`);
  }
  process.exit(1);
}
if (flags['check-auth'] === true) {
  console.log(`认证配置有效（mode=${authConfig.mode}${authConfig.mode === 'demo' ? '，demo 三条件同时成立' : ''}）`);
  process.exit(0);
}

function sessionSecret() {
  const config = readAuthConfig(workDir);
  if (typeof config.session_secret === 'string' && config.session_secret.trim()) return config.session_secret.trim();
  const envSecret = typeof process.env.WIKI_RSI_TOKEN === 'string' ? process.env.WIKI_RSI_TOKEN.trim() : '';
  return envSecret || null;
}

function csrfForToken(token) {
  const secret = sessionSecret();
  if (!secret || !token) return null;
  return crypto.createHmac('sha256', secret).update(`csrf:${token}`).digest('hex');
}

function bearerFromRequest(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

/** 请求级认证：local 无法认证 → 401；demo 保持 v0.9 声明身份语义。 */
function authenticateRequest(req, res, url) {
  try {
    const declared = req.headers['x-wiki-actor'] ?? url.searchParams.get('actor') ?? null;
    const headers = { ...req.headers };
    if (declared) headers['x-wiki-actor'] = String(declared);
    return authenticate(workDir, {
      headers,
      host,
      spaces: spacesFromRegistry(workDir),
      externalMounts: externalMountsFromRegistry(workDir),
      auth: readAuthConfig(workDir),
    });
  } catch (error) {
    sendJson(res, 401, { error: error.message, code: error.code ?? 'UNAUTHENTICATED' });
    return null;
  }
}

const scheduler = createScheduler({
  workDir,
  enableFullScan: true,
  // v1.0 A1：进化 tick 由调度器按 evolution_tick 配置触发，mode=off 时引擎自身零写。
  runEvolutionTick: (dir, options = {}) => runEvolutionTick(dir, { ...options, trigger: options.trigger ?? 'scheduler' }),
});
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

// v0.9：上传资料（base64 JSON）需要比普通请求更大的体积上限，仅上传路由放宽。
const MAX_JSON_BODY_BYTES = 40 * 1024 * 1024;

function readBody(req, { maxBytes = 1_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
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

async function parseBody(req, res, options = {}) {
  try {
    const body = await readBody(req, options);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('请求体必须是 JSON 对象');
    }
    return body;
  } catch (error) {
    sendJson(res, 400, { error: error.message });
    return null;
  }
}

/**
 * 6.4 内容校验靠扫描：把已上传的资料接进既有 sync → ingest → scan 链路。
 * - 文本类资料（md/txt/markdown）暂存到 state/staging 后走外部源同步，再抽取入账并跑一次夜间扫描；
 * - docx/pptx/pdf/xlsx 等二进制资料先原样留在隔离目录，等外部解析后再入库（不伪造抽取结果）；
 * - 任一步失败都如实记录在 steps 里，不阻断状态回写。
 */
async function ingestUploadedMaterial(targetWorkDir, request) {
  const upload = request?.upload ?? null;
  const stored = upload?.stored_path ?? upload?.relative_path ?? null;
  if (!stored) {
    return {
      sync_result: { ok: false, detail: '上传记录里没有文件路径' },
      ingest_result: null,
      steps: [{ name: 'sync', ok: false, detail: '上传记录里没有文件路径，无法进入知识库' }],
    };
  }
  const absolute = path.isAbsolute(stored) ? stored : path.join(targetWorkDir, stored);
  if (!fs.existsSync(absolute)) {
    return {
      sync_result: { ok: false, detail: '上传文件已不存在，可能已被清理' },
      ingest_result: null,
      steps: [{ name: 'sync', ok: false, detail: `上传文件已不存在：${stored}` }],
    };
  }
  const extension = path.extname(absolute).toLowerCase();
  const textExtensions = new Set(['.md', '.markdown', '.txt']);
  const steps = [];
  if (!textExtensions.has(extension)) {
    return {
      sync_result: { ok: false, skipped: true, reason: 'binary_format_requires_extraction' },
      ingest_result: null,
      steps: [
        { name: 'sync', ok: false, skipped: true, detail: `资料是 ${extension || '未知'} 二进制格式，已原样保存在隔离目录，需先转成可解析文本再入库` },
        { name: 'ingest', ok: false, skipped: true, detail: '未产生可抽取文本，本次未入库' },
      ],
    };
  }

  const stagingRoot = path.join(targetWorkDir, 'state', 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(stagingRoot, 'material-'));
  const stagedName = path.basename(absolute);
  fs.copyFileSync(absolute, path.join(stagingDir, stagedName));

  let syncResult;
  let syncStep;
  try {
    const synced = await syncExternalSources(targetWorkDir, {
      sources: [{ type: 'local', path: stagingDir, title: request.title, authority: 'internal' }],
      today: new Date().toISOString().slice(0, 10),
      now: new Date().toISOString(),
    });
    const syncedDocs = Array.isArray(synced?.synced) ? synced.synced : [];
    const errors = Array.isArray(synced?.errors) ? synced.errors : [];
    const skipped = Array.isArray(synced?.skipped) ? synced.skipped : [];
    syncResult = {
      ok: errors.length === 0,
      synced: syncedDocs.map((doc) => ({ doc_id: doc.doc_id, title: doc.title ?? null, path: doc.path ?? null })),
      skipped,
      errors,
    };
    syncStep = {
      name: 'sync',
      ok: errors.length === 0,
      detail: syncedDocs.length
        ? `已同步入库 ${syncedDocs.map((doc) => doc.doc_id).join('、')}`
        : `同步完成但没有产生新文档${skipped.length ? `（内容未变化：${skipped.map((doc) => doc.doc_id).join('、')}）` : ''}`,
    };
    if (errors.length) syncStep.detail += `；错误：${errors.map((entry) => entry.error).join('、')}`;
  } catch (error) {
    syncResult = { ok: false, error: error.message };
    syncStep = { name: 'sync', ok: false, detail: `同步失败：${error.message}` };
  }
  steps.push(syncStep);

  let ingestResult = null;
  let ingestStep;
  try {
    const ingested = await ingestAll(targetWorkDir);
    ingestResult = { ok: true, summary: ingested?.summary ?? null };
    ingestStep = {
      name: 'ingest',
      ok: true,
      detail: `入库完成：处理 ${ingested?.summary?.total ?? 0} 篇，更新 ${ingested?.summary?.ingested ?? 0} 篇，跳过 ${ingested?.summary?.skipped ?? 0} 篇`,
    };
  } catch (error) {
    ingestStep = { name: 'ingest', ok: false, detail: `入库失败：${error.message}` };
  }
  steps.push(ingestStep);

  let scanStep;
  try {
    const scanned = runScan(targetWorkDir, { tier: 'nightly', trigger: 'manual', now: new Date() });
    scanStep = {
      name: 'scan',
      ok: scanned?.status === 'success',
      detail: `扫描状态 ${scanned?.status ?? 'unknown'}：扫描 ${scanned?.pages_scanned ?? 0} 个页面，发现 ${scanned?.gaps_detected ?? 0} 个缺口，生成 ${scanned?.candidates_created ?? 0} 个候选`,
    };
  } catch (error) {
    scanStep = { name: 'scan', ok: false, detail: `扫描失败：${error.message}` };
  }
  steps.push(scanStep);
  return { sync_result: syncResult, ingest_result: ingestResult, steps };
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

// v1.0 B1：使用事件埋点工具（只读通道判定 + 身份解析；失败一律不影响响应）。
const USAGE_CHANNELS = ['portal', 'api', 'cli', 'agent'];

function usageChannelOf(req, url) {
  const explicit = url.searchParams.get('channel');
  if (typeof explicit === 'string' && USAGE_CHANNELS.includes(explicit)) return explicit;
  const header = req.headers['x-wiki-channel'];
  if (typeof header === 'string' && USAGE_CHANNELS.includes(header)) return header;
  const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
  // 门户页（/portal）发起时浏览器会带 Referer，据此区分业务用户入口与 API 调用。
  if (referer.includes('/portal')) return 'portal';
  return 'api';
}

function usageIdentityOf(actorId) {
  try {
    const user = resolveRole(workDir, actorId);
    return { actor: user.actor ?? actorId ?? 'anonymous', role: user.role ?? null };
  } catch {
    return { actor: actorId ?? 'anonymous', role: null };
  }
}

function recordQueryUsageSafe(req, url, actorId, question, result) {
  try {
    if (!usageEnabled(workDir)) return;
    const who = usageIdentityOf(actorId);
    recordQueryUsage(workDir, {
      question,
      result,
      channel: usageChannelOf(req, url),
      actor: who.actor,
      role: who.role,
    });
  } catch {
    // 埋点失败不影响查询响应。
  }
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  if (req.method === 'GET' && route === '/api/health') {
    const config = readAuthConfig(workDir);
    return sendJson(res, 200, {
      ok: true,
      version: '0.9.0',
      head: head(workDir),
      work_dir: workDir,
      port,
      portal: `http://${host}:${port}/portal`,
      auth_mode: config.mode,
    });
  }

  // v1.0 A1：local 模式登录换取 Bearer 会话 token（不使用 Cookie，故 CSRF 风险面最小）。
  if (req.method === 'POST' && route === '/api/auth/login') {
    const config = readAuthConfig(workDir);
    if (config.mode !== 'local') {
      return sendJson(res, 409, { error: 'demo 模式不接受口令登录（声明身份即可）', code: 'AUTH_MODE_VIOLATION' });
    }
    const body = await parseBody(req, res);
    if (!body) return;
    const actorIdInput = typeof body.actor === 'string' ? body.actor.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!actorIdInput || !password) {
      return sendJson(res, 400, { error: '登录需要 actor 与 password', code: 'AUTH_CONFIG_INVALID' });
    }
    const users = readUsers(workDir);
    const actorRecord = users.actors.find((actor) => actor.id === actorIdInput);
    if (!actorRecord || !actorRecord.scrypt) {
      return sendJson(res, 401, { error: 'actor 或口令不正确', code: 'UNAUTHENTICATED' });
    }
    if (!verifyPassword(password, actorRecord.scrypt)) {
      return sendJson(res, 401, { error: 'actor 或口令不正确', code: 'UNAUTHENTICATED' });
    }
    const session = createSessionToken(workDir, { actorId: actorRecord.id });
    auditAction(workDir, { actor: actorRecord.id, action: 'auth.login', result: 'ok' });
    return sendJson(res, 200, {
      ok: true,
      mode: 'local',
      token: session.token,
      expires_at: session.expires_at,
      csrf_token: csrfForToken(session.token),
      actor: { id: actorRecord.id, role: actorRecord.role, name: actorRecord.name },
    });
  }

  const requestAuth = authenticateRequest(req, res, url);
  if (!requestAuth) return;
  // local 模式下所有变更请求必须携带与 Bearer token 绑定的 CSRF token（无状态 HMAC，不落盘）。
  if (authConfig.mode === 'local' && !['GET', 'HEAD'].includes(req.method)) {
    const providedCsrf = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
    const expectedCsrf = csrfForToken(bearerFromRequest(req) ?? '');
    if (!providedCsrf || !expectedCsrf || providedCsrf !== expectedCsrf) {
      return sendJson(res, 403, { error: 'CSRF 校验失败：local 模式的变更请求必须携带 x-csrf-token', code: 'CSRF_FAILED' });
    }
  }
  // v0.9 双角色：请求方身份（比赛阶段由 query/header 指定，缺省为配置 default_role = system）
  const actorId = requestAuth.actor;
  if (req.method === 'GET' && route === '/api/whoami') {
    return sendJson(res, 200, {
      ...identityView(workDir, actorId),
      identity_strength: requestAuth.identity_strength,
      identity_source: requestAuth.identity_source,
      auth_mode: authConfig.mode,
    });
  }
  // 治理动作守卫：默认 system 角色，故 v0.1–v0.8 既有调用路径行为不变。
  const guardGovernance = (action) => {
    try {
      requireAuthorize(workDir, { actor: actorId, action, space: 'root' });
      return true;
    } catch (error) {
      sendJson(res, 403, { error: error.message, code: error.code ?? 'FORBIDDEN_ROLE' });
      return false;
    }
  };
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
    if (!guardGovernance('agent.run')) return;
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
    if (!guardGovernance('sync.run')) return;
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
    if (!guardGovernance('guideline.apply')) return;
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
    // v0.9：joint=1 时走联合召回，引用带 remote/local 来源标注；默认仍为纯本地行为。
    if (url.searchParams.get('joint') === '1') {
      const joint = await jointQuery(workDir, question, { useLlm });
      recordQueryUsageSafe(req, url, actorId, question, {
        ...joint,
        coverage_gap: (joint.citations ?? []).length === 0,
        fallback_reason: joint.fallback_reason ?? (joint.degraded ? 'remote_unavailable' : null),
        pages: (joint.citations ?? []).filter((item) => item.source === 'local').map((item) => ({ id: item.page_id })),
      });
      return sendJson(res, 200, {
        ...joint,
        sources: {
          remote: joint.citations.filter((c) => c.source === 'remote').length,
          local: joint.citations.filter((c) => c.source === 'local').length,
        },
      });
    }
    const result = await agentQuery(workDir, question, { useLlm });
    recordQueryUsageSafe(req, url, actorId, question, result);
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
    if (!guardGovernance('scan.full')) return;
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
  // v0.9 全量扫描：手动触发（系统用户），支持从检查点续扫。
  if (req.method === 'POST' && route === '/api/scan/full') {
    if (!guardGovernance('scan.full')) return;
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const record = runFullScan(workDir, {
        trigger: body.trigger ?? 'manual',
        resume: Boolean(body.resume),
        shardSize: body.shard_size ?? body.shardSize ?? null,
        maxPages: body.max_pages ?? body.maxPages ?? null,
        maxMinutes: body.max_minutes ?? null,
        now: new Date(),
      });
      auditAction(workDir, {
        actor: actorId,
        action: 'scan.full',
        object: record.run_id,
        result: record.status,
        detail: { stop_reason: record.stop_reason, truncated: record.truncated },
      });
      return sendJson(res, 200, { ok: record.status === 'success', record });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'GET' && route === '/api/scan/full/checkpoint') {
    // 检查点含扫描进度与中断原因，属治理信息：与 scan.full 同权限，避免业务用户读取运维细节。
    if (!guardGovernance('scan.full')) return;
    return sendJson(res, 200, { checkpoint: readFullScanCheckpoint(workDir) });
  }
  if (req.method === 'GET' && route === '/api/query') {
    const question = (url.searchParams.get('q') ?? '').trim();
    if (!question) return sendJson(res, 400, { error: '缺少查询参数 q' });
    // v1.0 B1：directory 模式按需下钻；single 保持旧路径，不改变返回结构。
    const modeInfo = resolveSpacesModeSafe(workDir);
    if (modeInfo.mode === 'directory') {
      try {
        const space = url.searchParams.get('space') || null;
        const result = queryWithSpaces(workDir, question, { space });
        recordQueryUsageSafe(req, url, actorId, question, result);
        return sendJson(res, 200, result);
      } catch (error) {
        return sendJson(res, 400, { error: error.message, code: error.code ?? null });
      }
    }
    const store = loadStore(workDir);
    const glossary = loadGlossary(workDir);
    const index = buildSearchIndex(store);
    const result = query(store, glossary, index, question);
    recordQueryUsageSafe(req, url, actorId, question, result);
    return sendJson(res, 200, result);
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
        verdict: body.verdict ?? null,
        comment: body.comment ?? null,
      });
      // v1.0 B1：负反馈信号埋点（answer_feedback）；原文只落归一化哈希。
      try {
        if (body.type === 'feedback' && usageEnabled(workDir)) {
          const who = usageIdentityOf(actorId);
          recordFeedbackUsage(workDir, {
            text: body.text ?? body.q ?? '',
            helpful: body.verdict === 'helpful',
            reason_code: body.reason_code ?? null,
            page_id: body.page_id ?? null,
            claim_id: body.claim_id ?? null,
            query_id: result.interaction_id,
            channel: usageChannelOf(req, url),
            actor: body.actor ?? who.actor,
            role: who.role,
          });
        }
      } catch {
        // 埋点失败不影响反馈写入。
      }
      return sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'GET' && route === '/api/gap-report') {
    // v0.9（4.5）：缺口报告同时带上最近一次成功全量扫描的差异（新增/持续/已消除）。
    return sendJson(res, 200, { gaps: buildGapReport(workDir), gap_diff: readLatestGapDiff(workDir) });
  }
  if (req.method === 'POST' && route === '/api/review') {
    if (!guardGovernance('candidate.review')) return;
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
    if (!guardGovernance('candidate.apply')) return;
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
    if (!guardGovernance('batch.rollback')) return;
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
  // ---- v0.9 联合知识库：远程 RAG 替换（优先 API，不可用降级人工）----
  if (req.method === 'GET' && route === '/api/rag/config') {
    const config = loadRagConfig(workDir);
    return sendJson(res, 200, { ok: true, config, content_classes: RAG_CONTENT_CLASSES, fallbacks: config.fallbacks ?? [] });
  }
  if (req.method === 'POST' && route === '/api/rag/config') {
    if (!guardGovernance('rag.config')) return;
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const config = saveRagConfig(workDir, body);
      auditAction(workDir, { actor: actorId, action: 'rag.config', object: 'state/rag-sources.json', result: 'ok' });
      return sendJson(res, 200, { ok: true, config });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && route === '/api/rag/replace') {
    if (!guardGovernance('rag.replace')) return;
    const body = await parseBody(req, res, { maxBytes: MAX_JSON_BODY_BYTES });
    if (!body) return;
    try {
      const result = await replaceRemoteContent(workDir, {
        contentClass: body.content_class ?? 'page',
        items: Array.isArray(body.items) ? body.items : [],
        filename: body.filename ?? null,
        content: body.content ?? null,
        title: body.title ?? null,
        authority: body.authority ?? 'internal',
      });
      auditAction(workDir, {
        actor: actorId,
        action: 'rag.replace',
        object: body.content_class ?? 'page',
        result: result.ok ? 'ok' : 'failed',
        detail: { mode: result.mode, fallback_reason: result.fallback_reason ?? null },
      });
      return sendJson(res, 200, {
        ok: result.ok,
        mode: result.mode,
        fallback_reason: result.fallback_reason ?? null,
        steps: result.steps ?? [],
        staged: result.staged ?? [],
      });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && route === '/api/rag/manual-upload') {
    if (!guardGovernance('rag.manual-upload')) return;
    const body = await parseBody(req, res, { maxBytes: MAX_JSON_BODY_BYTES });
    if (!body) return;
    try {
      const result = await manualReplace(workDir, {
        contentClass: body.content_class ?? 'page',
        filename: body.filename ?? null,
        content: body.content ?? null,
        title: body.title ?? null,
        authority: body.authority ?? 'internal',
      });
      auditAction(workDir, {
        actor: actorId,
        action: 'rag.manual-upload',
        object: body.filename ?? 'manual',
        result: result.ok ? 'ok' : 'failed',
      });
      return sendJson(res, 200, { ok: result.ok === true, mode: 'manual', staged: result.staged ?? [], steps: result.steps ?? [] });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  // 7.4 远程来源废止：标记本地过期并给出重编译建议（系统用户）。
  if (req.method === 'GET' && route === '/api/rag/deprecations') {
    return sendJson(res, 200, { ok: true, deprecations: readRagDeprecations(workDir) });
  }
  if (req.method === 'POST' && route === '/api/rag/deprecate') {
    if (!guardGovernance('rag.deprecate')) return;
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const result = deprecateRemoteContent(workDir, {
        docId: body.doc_id ?? body.docId ?? null,
        reason: body.reason ?? null,
        actor: actorId,
      });
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { error: error.message, code: error.code ?? null });
    }
  }
  if (req.method === 'GET' && route === '/api/query/joint') {
    const question = (url.searchParams.get('q') ?? '').trim();
    if (!question) return sendJson(res, 400, { error: '缺少查询参数 q' });
    const useLlm = url.searchParams.get('llm') !== '0';
    try {
      const result = await jointQuery(workDir, question, { useLlm });
      recordQueryUsageSafe(req, url, actorId, question, {
        ...result,
        coverage_gap: (result.citations ?? []).length === 0,
        fallback_reason: result.fallback_reason ?? (result.degraded ? 'remote_unavailable' : null),
        pages: (result.citations ?? []).filter((item) => item.source === 'local').map((item) => ({ id: item.page_id })),
      });
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'GET' && route === '/api/joint-queries') {
    return sendJson(res, 200, { queries: readJointQueries(workDir).slice(-20).reverse() });
  }
  // ---- v0.9 决策窗口 ----
  if (req.method === 'GET' && route === '/api/decision-window') {
    const window = buildDecisionWindow(workDir);
    const user = identityView(workDir, actorId);
    return sendJson(res, 200, {
      ok: true,
      ...window,
      actions: DECISION_ACTIONS,
      viewer: { actor: user.actor, role: user.role },
      can_act: user.role === 'system',
      notifications: readNotifications(workDir).slice(-20).reverse(),
    });
  }
  {
    const decisionActionMatch = route.match(/^\/api\/decision-window\/items\/([^/]+)\/action$/);
    if (req.method === 'POST' && decisionActionMatch) {
      if (!guardGovernance('decision.act')) return;
      const body = await parseBody(req, res);
      if (!body) return;
      const itemId = decodeURIComponent(decisionActionMatch[1]);
      try {
        const result = applyDecisionAction(workDir, {
          itemId,
          action: body.action,
          actor: actorId,
          reason: body.reason ?? null,
          note: body.note ?? null,
        });
        return sendJson(res, 200, { ok: true, ...result });
      } catch (error) {
        return sendJson(res, 400, { error: error.message, code: error.code ?? null });
      }
    }
  }
  // ---- v0.9 资料补充请求 ----
  if (route === '/api/material-requests' && req.method === 'GET') {
    const user = resolveRole(workDir, actorId);
    const requestedView = url.searchParams.get('view');
    const view = requestedView === 'business' || requestedView === 'system'
      ? requestedView
      : (user.role === 'business' ? 'business' : 'system');
    const requests = listMaterialRequests(workDir, { view, actor: user.actor });
    return sendJson(res, 200, {
      ok: true,
      view,
      actor: user.actor,
      requests,
      allowed_extensions: ALLOWED_EXTENSIONS,
      max_upload_bytes: MAX_UPLOAD_BYTES,
    });
  }
  if (route === '/api/material-requests' && req.method === 'POST') {
    const body = await parseBody(req, res);
    if (!body) return;
    const user = resolveRole(workDir, actorId);
    const space = typeof body.space_id === 'string' && body.space_id.trim()
      ? body.space_id.trim()
      : (url.searchParams.get('space') || 'root');
    const authz = authorize(workDir, { actor: actorId, action: 'material-request.create', space, auth: authConfig });
    if (!authz.allowed) {
      return sendJson(res, 403, { error: `无权在空间 ${space} 发起资料请求`, code: authz.reason });
    }
    // 发起权：business 只能为自己发起（owner 固定本人）；system 可代发起，需记录代理关系。
    const isBusiness = user.role === 'business';
    const owner = body.owner ?? (isBusiness ? user.actor : 'owner');
    if (isBusiness && owner !== user.actor) {
      return sendJson(res, 403, {
        error: '业务用户只能为自己发起资料补充请求；代他人发起请由系统用户执行',
        code: 'FORBIDDEN_OWNER',
      });
    }
    const delegated = !isBusiness && owner !== user.actor;
    try {
      const created = createMaterialRequest(workDir, {
        title: body.title,
        description: body.description ?? null,
        gap_id: body.gap_id ?? null,
        decision_item_id: body.decision_item_id ?? body.item_id ?? null,
        page_id: body.page_id ?? null,
        claim_id: body.claim_id ?? null,
        query: body.query ?? null,
        candidate_id: body.candidate_id ?? null,
        owner,
        actor: actorId,
        delegated,
      });
      return sendJson(res, 201, { ok: true, request: created.request });
    } catch (error) {
      return sendJson(res, 400, { error: error.message, code: error.code ?? null });
    }
  }
  {
    const uploadMatch = route.match(/^\/api\/material-requests\/([^/]+)\/upload$/);
    if (req.method === 'POST' && uploadMatch) {
      const requestId = decodeURIComponent(uploadMatch[1]);
      const user = resolveRole(workDir, actorId);
      const body = await parseBody(req, res, { maxBytes: MAX_JSON_BODY_BYTES });
      if (!body) return;
      const space = typeof body.space_id === 'string' && body.space_id.trim()
        ? body.space_id.trim()
        : (url.searchParams.get('space') || 'root');
      const authz = authorize(workDir, { actor: actorId, action: 'material.upload', space, auth: authConfig });
      if (!authz.allowed) {
        return sendJson(res, 403, { error: `无权在空间 ${space} 上传资料`, code: authz.reason });
      }
      const delegated = body.delegated === true;
      if (user.role !== 'business' && !(user.role === 'system' && delegated)) {
        return sendJson(res, 403, {
          error: '补充资料需要业务用户本人上传；系统用户代传请显式声明 delegated=true',
          code: 'FORBIDDEN_ROLE',
        });
      }
      // 归属校验：业务用户只能上传自己名下的请求；系统用户代传仍须 delegated=true（已在上方校验）。
      const target = getMaterialRequest(workDir, requestId);
      if (user.role === 'business' && target && target.owner !== user.actor) {
        return sendJson(res, 403, {
          error: `资料请求 ${requestId} 归属于 ${target.owner}，业务用户只能上传本人名下的请求`,
          code: 'FORBIDDEN_OWNER',
        });
      }
      try {
        const result = await uploadMaterial(workDir, {
          requestId,
          filename: body.filename ?? null,
          content: body.content_base64 ?? body.content ?? null,
          actor: actorId,
          delegated,
        });
        return sendJson(res, 200, result);
      } catch (error) {
        return sendJson(res, 400, { error: error.message, code: error.code ?? null });
      }
    }
  }
  {
    const linkMatch = route.match(/^\/api\/material-requests\/([^/]+)\/link$/);
    if (req.method === 'POST' && linkMatch) {
      if (!guardGovernance('material.link')) return;
      const requestId = decodeURIComponent(linkMatch[1]);
      const body = await parseBody(req, res, { maxBytes: MAX_JSON_BODY_BYTES });
      if (!body) return;
      const target = getMaterialRequest(workDir, requestId);
      if (!target) return sendJson(res, 404, { error: `资料请求不存在：${requestId}`, code: 'NOT_FOUND' });
      let syncResult = body.sync_result ?? null;
      let ingestResult = body.ingest_result ?? null;
      let steps = [];
      try {
        // 未显式传结果时，按 6.4 走真实的 sync → ingest → scan 链路再回写状态。
        if (!syncResult) {
          const pipeline = await ingestUploadedMaterial(workDir, target);
          syncResult = pipeline.sync_result;
          ingestResult = pipeline.ingest_result;
          steps = pipeline.steps;
          auditAction(workDir, {
            actor: actorId,
            action: 'material.ingest',
            object: requestId,
            result: syncResult?.ok === true ? 'ok' : 'failed',
            detail: {
              steps: steps.map((step) => ({ name: step.name, ok: step.ok, skipped: step.skipped === true })),
            },
          });
          const skippedBinary = syncResult?.skipped === true;
          if (syncResult?.ok !== true && !skippedBinary) {
            return sendJson(res, 409, {
              error: '资料已上传，但没有成功进入知识库，请先处理同步问题再试',
              code: 'MATERIAL_INGEST_FAILED',
              steps,
            });
          }
        }
        const result = linkMaterial(workDir, {
          requestId,
          syncResult,
          ingestResult,
          actor: actorId,
        });
        return sendJson(res, 200, { ...result, steps });
      } catch (error) {
        return sendJson(res, 400, { error: error.message, code: error.code ?? null });
      }
    }
  }
  {
    const cancelMatch = route.match(/^\/api\/material-requests\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const requestId = decodeURIComponent(cancelMatch[1]);
      const body = await parseBody(req, res);
      if (!body) return;
      const user = resolveRole(workDir, actorId);
      const target = getMaterialRequest(workDir, requestId);
      if (!target) return sendJson(res, 404, { error: `资料请求不存在：${requestId}`, code: 'NOT_FOUND' });
      const space = target.space_id ?? (url.searchParams.get('space') || 'root');
      const authz = authorize(workDir, { actor: actorId, action: 'material-request.cancel', space, auth: authConfig });
      if (!authz.allowed) {
        return sendJson(res, 403, { error: `无权取消空间 ${space} 的资料请求`, code: authz.reason });
      }
      if (user.role !== 'system' && target.owner !== user.actor) {
        return sendJson(res, 403, { error: '只能取消自己发起的资料请求', code: 'FORBIDDEN_ROLE' });
      }
      try {
        const result = cancelMaterialRequest(workDir, { requestId, actor: actorId, reason: body.reason ?? null });
        return sendJson(res, 200, result);
      } catch (error) {
        return sendJson(res, 400, { error: error.message, code: error.code ?? null });
      }
    }
  }
  {
    const materialMatch = route.match(/^\/api\/material-requests\/([^/]+)$/);
    if (req.method === 'GET' && materialMatch) {
      const requestId = decodeURIComponent(materialMatch[1]);
      const request = getMaterialRequest(workDir, requestId);
      if (!request) return sendJson(res, 404, { error: `资料请求不存在：${requestId}`, code: 'NOT_FOUND' });
      return sendJson(res, 200, { ok: true, request, allowed_extensions: ALLOWED_EXTENSIONS, max_upload_bytes: MAX_UPLOAD_BYTES });
    }
  }
  // ---- v0.9 通知与 SLA ----
  if (req.method === 'GET' && route === '/api/notifications') {
    return sendJson(res, 200, {
      ok: true,
      config: notificationConfig(workDir),
      notifications: readNotifications(workDir).slice(-40).reverse(),
    });
  }
  if (req.method === 'POST' && route === '/api/notifications/escalate') {
    if (!guardGovernance('notify.escalate')) return;
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const result = escalateDueNotifications(workDir, {
        slaHours: body.sla_hours ?? undefined,
        escalateAfterHours: body.escalate_after_hours ?? undefined,
      });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && route === '/api/decision-window/notify-auto-updates') {
    if (!guardGovernance('decision.notify')) return;
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const result = notifyAutoUpdated(workDir, { now: new Date() });
      return sendJson(res, 200, { ok: true, notified: result.notified });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (route === '/api/notify-config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, config: notificationConfig(workDir) });
  }
  if (route === '/api/notify-config' && req.method === 'POST') {
    if (!guardGovernance('notify.config')) return;
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const config = saveNotificationConfig(workDir, body);
      return sendJson(res, 200, { ok: true, config });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  // ---- v1.0 B1：空间只读状态与审计、扫描扇出、运营大盘只读投影 ----
  if (req.method === 'GET' && route === '/api/spaces') {
    if (!guardGovernance('spaces.read')) return;
    try {
      const modeInfo = resolveSpacesModeSafe(workDir);
      const structure = inspectSpacesStructure(workDir);
      return sendJson(res, 200, {
        ok: true,
        mode: modeInfo.mode,
        mode_source: modeInfo.source ?? null,
        mode_error: modeInfo.error ?? null,
        config_exists: structure.space_count > 0 || modeInfo.mode !== 'single',
        advise: adviseSpacesMode(workDir),
        ...structure,
      });
    } catch (error) {
      return sendJson(res, 400, { error: error.message, code: error.code ?? null });
    }
  }
  if (req.method === 'GET' && route === '/api/spaces/audit') {
    if (!guardGovernance('spaces.read')) return;
    try {
      const audit = buildSpacesAudit(workDir);
      return sendJson(res, 200, audit);
    } catch (error) {
      return sendJson(res, 400, { error: error.message, code: error.code ?? null });
    }
  }
  if (req.method === 'POST' && route === '/api/spaces/scan') {
    if (!guardGovernance('spaces.scan.all')) return;
    const body = await parseBody(req, res);
    if (!body) return;
    try {
      const result = scanAllSpaces(workDir, {
        all: body.all !== false,
        space: body.space ?? null,
        tier: body.tier ?? 'quick',
      });
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { error: error.message, code: error.code ?? null });
    }
  }
  if (req.method === 'GET' && route === '/api/dashboard') {
    if (!guardGovernance('dashboard.read')) return;
    try {
      const role = resolveRole(workDir, actorId).role;
      const result = readOpsDashboard(workDir, {
        period: url.searchParams.get('period') ?? '7d',
        space: url.searchParams.get('space') || null,
        role,
        actor: actorId,
      });
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { error: error.message, code: error.code ?? null });
    }
  }
  return sendJson(res, 404, { error: '未知 API 路由' });
}

function serveStatic(req, res, url) {
  const pathname = decodeURIComponent(url.pathname);
  // v0.9：/portal 为业务用户查询门户（与治理控制台 / 分离）。
  const relative = pathname === '/'
    ? 'index.html'
    : pathname === '/portal' || pathname === '/portal/'
      ? 'portal.html'
      : pathname.replace(/^\/+/, '');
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
  console.log(`Wiki RSI v0.9 治理控制台已启动：http://${host}:${port}`);
  console.log(`业务查询门户：http://${host}:${port}/portal`);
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
