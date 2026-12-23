/**
 * v1.0 阶段 B1：目录模式（directory）的只读查询、根投影与串行扫描。
 *
 * 设计（design.md D4-D6、docs/V1.0.0_SUBRECURSIVE_KB.md §3.2/§3.3/§7.1/§7.6）：
 * - 根空间先用既有 query() 单空间检索；本地证据足够即停止（local_sufficient）；
 * - 不足时用每个子空间的确定性摘要（页数/claims 状态/关键条目）做**路由**；
 *   摘要只进路由、不进引文，避免“摘要当证据”；
 * - 子空间下钻预算有界：max_depth（B1 实际 1 层）、max_nodes_per_query、score_decay、child_min_score；
 * - 外部空间默认不进入查询（§7.1 可信边界），allow_external 时进入并显式标 external_degraded；
 * - mode=single 时结果与既有 query() 逐字节一致（包装层不加字段）；
 * - 根投影（decision window）只读聚合：不写 views/spaces、不写根 decision-window.json；
 * - 串行扫描：根级 `state/spaces.scan.lock` + 每个空间复用 runScan 自己的扫描锁，失败不中断。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { loadClaims } from './claims.mjs';
import { buildSearchIndex, query } from './query.mjs';
import { tokenize, uniqueTokens } from './tokenize.mjs';
import { readJson } from './state.mjs';
import { buildDecisionWindow } from './decision-window.mjs';
import { loadSchedule } from './schedule.mjs';
import { runScan } from './scanner.mjs';
import {
  SPACES_BUDGET_DEFAULTS,
  DEFAULT_SPACE_ID,
  DEFAULT_PRIORITIES,
  countSpacePages,
  isInside,
  normalizeSpacesConfig,
  readSpaceBudgets,
  readSpacesConfig,
  resolveSpacesModeSafe,
  spacesRootDir,
  spacesScanLockFile,
  workspaceRelative,
} from './spaces-config.mjs';

const DEFAULT_K = 3;

function isoNow(now) {
  return new Date(now ?? Date.now()).toISOString();
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function uniqueSorted(items) {
  return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}

/** 子空间摘要文本：只给路由打分用，不进入引文/答案。 */
function summaryText(summary) {
  const parts = [summary.space_id, summary.kind];
  for (const item of summary.key_items) {
    parts.push(item.id, item.title);
  }
  parts.push(...summary.tags, ...summary.claim_keys);
  return parts.join(' ');
}

function buildSummaryFromContext(context) {
  const pages = context.store.contentPages.map((page) => ({ id: page.id, title: page.title }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const claimsData = context.claims ?? { claims: [] };
  const claims = Array.isArray(claimsData.claims) ? claimsData.claims : [];
  const claimStates = {};
  for (const claim of claims) {
    const state = String(claim.state ?? 'unknown');
    claimStates[state] = (claimStates[state] ?? 0) + 1;
  }
  const keyItems = pages.slice(0, SPACES_BUDGET_DEFAULTS.key_items_max);
  const tags = uniqueSorted(context.store.contentPages.flatMap((page) => page.tags ?? []));
  const claimKeys = uniqueSorted(claims.map((claim) => String(claim.key ?? claim.entity ?? ''))).filter(Boolean).slice(0, 12);
  const digestPayload = JSON.stringify({
    space_id: context.space_id,
    kind: context.kind,
    pages: pages.length,
    claim_states: claimStates,
    key_items: keyItems.map((item) => `${item.id}\u0000${item.title}`),
    tags,
  });
  return {
    space_id: context.space_id,
    kind: context.kind,
    path: context.path,
    pages: pages.length,
    claim_states: claimStates,
    claims: claims.length,
    key_items: keyItems,
    tags,
    claim_keys: claimKeys,
    digest: sha256(digestPayload),
    generated_at: null,
    summary_digest_only: true,
  };
}

/**
 * 确定性空间摘要（§7.6）：页数、claims 状态分布、关键词条目、digest。
 * 不写 `views/spaces/`、不调用 LLM；同输入必得同 digest。
 */
export function deterministicSpaceSummary(spaceDir, options = {}) {
  const store = options.store ?? loadStore(spaceDir);
  let claims = { claims: [] };
  try {
    claims = loadClaims(spaceDir);
  } catch {
    claims = { claims: [] };
  }
  const context = {
    space_id: options.space_id ?? path.basename(spaceDir),
    kind: options.kind ?? 'owned',
    path: options.path ?? workspaceRelative(options.workDir ?? spaceDir, spaceDir),
    store,
    claims,
  };
  const summary = buildSummaryFromContext(context);
  summary.summary_text = summaryText(summary);
  return summary;
}

/** 根据问题词元给空间摘要打分（0..1），用于路由；不参与证据分。 */
export function scoreSpaceSummary(summary, question, queryTokens = null) {
  const tokens = queryTokens ?? uniqueTokens(tokenize(question));
  if (!tokens.length) return 0;
  const hay = new Set(tokenize(summary.summary_text ?? summaryText(summary)));
  const matched = tokens.filter((token) => hay.has(token)).length;
  return Number((matched / tokens.length).toFixed(4));
}

/**
 * 枚举根空间可见的直接子空间（文件系统 + 注册表），供目录查询/投影/扫描复用。
 * 外部空间只作为根的直接子空间出现；B1 不遍历外层内部目录。
 */
export function listDirectSpaces(workDir, options = {}) {
  const config = options.config ?? (() => {
    try {
      return readSpacesConfig(workDir).config;
    } catch {
      return { version: 1, spaces: {}, external_roots: [] };
    }
  })();
  const normalized = options.normalized ?? normalizeSpacesConfig(workDir, config);
  const spacesRoot = spacesRootDir(workDir);
  const result = [];
  const seen = new Set();
  const push = (space) => {
    const key = path.resolve(space.path);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(space);
  };
  if (fs.existsSync(spacesRoot)) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(spacesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      dirs = [];
    }
    for (const name of dirs) {
      const dir = path.join(spacesRoot, name);
      if (!fs.existsSync(path.join(dir, 'wiki', 'index.md'))) continue;
      const registered = [...normalized.spaces.values()].find((space) => space.resolved_path && path.resolve(space.resolved_path) === path.resolve(dir));
      push({
        space_id: name,
        path: dir,
        kind: 'owned',
        priority: registered?.priority ?? DEFAULT_PRIORITIES.owned,
        enabled: registered ? registered.enabled : true,
        degraded: registered ? registered.degraded === true : false,
        registered: Boolean(registered),
      });
    }
  }
  for (const space of [...normalized.spaces.values()]) {
    if (!space.resolved_path) continue;
    if (space.kind === 'owned') {
      if (!isInside(spacesRoot, space.resolved_path)) continue;
      const rel = path.relative(spacesRoot, space.resolved_path);
      if (!rel || rel.split(path.sep).filter(Boolean).length !== 1) continue;
      if (!fs.existsSync(path.join(space.resolved_path, 'wiki', 'index.md'))) continue;
      push({
        space_id: space.space_id,
        path: space.resolved_path,
        kind: 'owned',
        priority: space.priority,
        enabled: space.enabled,
        degraded: space.degraded === true,
        registered: true,
      });
    } else {
      push({
        space_id: space.space_id,
        path: space.resolved_path,
        kind: 'external',
        priority: space.priority,
        enabled: space.enabled,
        degraded: space.degraded === true,
        commit: space.commit,
        source_digest: space.source_digest,
        registered: true,
      });
    }
  }
  return result
    .filter((space) => space.enabled !== false)
    .sort((a, b) => (
      (b.priority ?? 0) - (a.priority ?? 0)
      || a.space_id.localeCompare(b.space_id)
    ));
}

/** 加载一个子空间的查询上下文（store/glossary/index + 摘要）；坏空间返回 unreadable 不抛。 */
export function loadSpaceContext(spaceDir, meta = {}) {
  try {
    const store = loadStore(spaceDir);
    const glossary = loadGlossary(spaceDir);
    const searchIndex = buildSearchIndex(store);
    const summary = deterministicSpaceSummary(spaceDir, {
      space_id: meta.space_id,
      kind: meta.kind,
      path: meta.path,
      store,
    });
    return {
      ok: true,
      space_id: meta.space_id,
      kind: meta.kind ?? 'owned',
      path: spaceDir,
      priority: meta.priority ?? DEFAULT_PRIORITIES.owned,
      degraded: meta.degraded === true,
      pages: store.contentPages.length,
      store,
      glossary,
      searchIndex,
      summary,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      space_id: meta.space_id,
      kind: meta.kind ?? 'owned',
      path: spaceDir,
      priority: meta.priority ?? DEFAULT_PRIORITIES.owned,
      degraded: meta.degraded === true,
      pages: countSpacePages(spaceDir),
      store: null,
      glossary: null,
      searchIndex: null,
      summary: null,
      error: { code: error.code ?? 'SPACE_UNREADABLE', message: error.message },
    };
  }
}

function annotatePages(pages, space) {
  return (pages ?? []).map((page) => ({
    ...page,
    space_id: space.space_id,
    space_kind: space.kind,
    external_degraded: space.kind === 'external' ? space.degraded === true : false,
  }));
}

function annotateClaims(claims, space) {
  return (claims ?? []).map((claim) => ({
    ...claim,
    space_id: space.space_id,
    space_kind: space.kind,
    external_degraded: space.kind === 'external' ? space.degraded === true : false,
  }));
}

function annotateCitations(citations, space) {
  return (citations ?? []).map((citation) => ({
    ...citation,
    space_id: space.space_id,
    space_kind: space.kind,
    external_degraded: space.kind === 'external' ? space.degraded === true : false,
  }));
}

function spacePriorityOf(space) {
  return space.priority ?? (space.kind === 'external' ? DEFAULT_PRIORITIES.external : DEFAULT_PRIORITIES.owned);
}

function mergeAnswer(base, children, planned) {
  const rootSpace = { space_id: DEFAULT_SPACE_ID, kind: 'owned', degraded: false, priority: DEFAULT_PRIORITIES.root };
  const candidates = [];
  if (base && !base.coverage_gap) {
    candidates.push({
      ...base,
      space: rootSpace,
      effective: base.evidence_score ?? 0,
      citations: annotateCitations(base.citations, rootSpace),
      claims: annotateClaims(base.claims, rootSpace),
    });
  }
  for (const plannedItem of planned) {
    const child = plannedItem.result;
    if (!child || child.coverage_gap) continue;
    const space = {
      space_id: plannedItem.space.space_id,
      kind: plannedItem.space.kind,
      degraded: plannedItem.space.kind === 'external' ? plannedItem.space.degraded === true : false,
      priority: spacePriorityOf(plannedItem.space),
    };
    candidates.push({
      ...child,
      space,
      effective: child.evidence_score ?? 0,
      citations: annotateCitations(child.citations, space),
      claims: annotateClaims(child.claims, space),
    });
  }
  candidates.sort((a, b) => (
    b.effective - a.effective
    || spacePriorityOf(b.space) - spacePriorityOf(a.space)
    || a.space.space_id.localeCompare(b.space.space_id)
  ));
  const primary = candidates[0] ?? null;
  const chosen = primary ?? {
    ...(base ?? {}),
    space: rootSpace,
    effective: base?.evidence_score ?? 0,
    citations: annotateCitations(base?.citations, rootSpace),
    claims: annotateClaims(base?.claims, rootSpace),
  };
  const allPages = [
    ...annotatePages(base?.pages, rootSpace),
    ...planned.flatMap((item) => annotatePages(item.result?.pages, {
      space_id: item.space.space_id,
      kind: item.space.kind,
      degraded: item.space.degraded === true,
    })),
  ];
  const deduped = [];
  const seen = new Set();
  const sorted = allPages.sort((a, b) => (
    (b.evidence_score ?? 0) - (a.evidence_score ?? 0)
    || (b.space_kind === 'external' ? 1 : 0) - (a.space_kind === 'external' ? 1 : 0)
    || a.space_id.localeCompare(b.space_id)
    || String(a.id).localeCompare(String(b.id))
  ));
  for (const page of sorted) {
    const key = `${page.space_id}|${page.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(page);
  }
  return {
    ...base,
    space_id: chosen.space.space_id,
    answer_from: chosen.space.space_id,
    answer: chosen.answer,
    citations: chosen.citations,
    claims: chosen.claims,
    pages: deduped,
    confidence: chosen.confidence ?? base?.confidence ?? 0,
    evidence_score: chosen.effective ?? base?.evidence_score ?? 0,
    coverage_gap: chosen.coverage_gap === true,
    coverage_reason: chosen.coverage_reason ?? null,
  };
}

/**
 * 目录模式查询（B1 核心）：根空间本地检索 → 不足时按摘要路由下钻有界子空间。
 *
 * @param {object} store 根空间 store（与既有 query() 共用）
 * @param {object} glossary 根空间 glossary
 * @param {object} searchIndex 根空间 BM25 索引
 * @param {string} question
 * @param {object} options {workDir, config, budgets, allowExternal, maxDepth, maxNodes, k, now}
 */
export function queryDirectory(store, glossary, searchIndex, question, options = {}) {
  const workDir = options.workDir ?? store?.workDir;
  if (!workDir) throw new Error('queryDirectory 需要 options.workDir');
  const k = Number.isFinite(Number(options.k)) ? Number(options.k) : DEFAULT_K;
  const queryOptions = {
    k,
    ...(options.policyConfig ? { policyConfig: options.policyConfig } : {}),
    ...(typeof options.coverageThreshold === 'number' ? { coverageThreshold: options.coverageThreshold } : {}),
  };

  let mode = options.mode;
  let modeResult = null;
  if (!mode) {
    modeResult = resolveSpacesModeSafe(workDir, { config: options.config });
    mode = modeResult.mode;
  }
  if (!mode || mode === 'single') {
    // single：绝不修改既有结果对象（逐字节一致）。
    modeResult = null;
    return query(store, glossary, searchIndex, question, queryOptions);
  }

  const budgets = options.budgets ?? readSpaceBudgets(workDir, { overrides: options.budgetOverrides });
  const base = query(store, glossary, searchIndex, question, queryOptions);
  const queryTokens = uniqueTokens(tokenize(question));
  const effectiveMaxDepth = Number.isFinite(Number(options.maxDepth))
    ? Number(options.maxDepth)
    : Math.min(1, Math.max(1, budgets.max_depth));
  const effectiveMaxNodes = Number.isFinite(Number(options.maxNodes)) ? Number(options.maxNodes) : budgets.max_nodes_per_query;
  const allowExternal = options.allowExternal === true || budgets.allow_external_query === true;

  const externalSkipped = [];
  const externalUsed = [];
  const externalDegraded = [];
  const route = [];
  let visitedNodes = 1;
  let truncated = false;
  let stopReason = null;

  route.push({
    space_id: DEFAULT_SPACE_ID,
    depth: 0,
    kind: 'owned',
    route_score: 1,
    decayed_score: 1,
    evidence_score: base.evidence_score ?? 0,
    coverage_gap: base.coverage_gap === true,
    used: true,
    external: false,
  });

  const localHits = base.coverage_gap
    ? 0
    : (base.pages ?? []).filter((page) => (page.evidence_score ?? 0) > 0).length;
  const localSufficient = !base.coverage_gap
    && localHits >= budgets.local_min_hits
    && (base.evidence_score ?? 0) >= budgets.local_sufficient_score;
  if (localSufficient) {
    stopReason = 'local_sufficient';
  } else {
    const directSpaces = listDirectSpaces(workDir, { config: options.config, normalized: null });
    const eligible = [];
    for (const space of directSpaces) {
      if (space.kind === 'external' && !allowExternal) {
        externalSkipped.push(space.space_id);
        route.push({
          space_id: space.space_id,
          depth: 1,
          kind: space.kind,
          route_score: null,
          decayed_score: null,
          evidence_score: null,
          coverage_gap: null,
          used: false,
          external: true,
          reason: 'external_skipped',
        });
        continue;
      }
      const context = loadSpaceContext(space.path, space);
      if (!context.ok) {
        route.push({
          space_id: space.space_id,
          depth: 1,
          kind: space.kind,
          route_score: 0,
          decayed_score: 0,
          evidence_score: 0,
          coverage_gap: true,
          used: false,
          external: space.kind === 'external',
          error: context.error,
        });
        continue;
      }
      const routeScore = scoreSpaceSummary(context.summary, question, queryTokens);
      if (routeScore < budgets.child_min_score) {
        route.push({
          space_id: space.space_id,
          depth: 1,
          kind: space.kind,
          route_score: routeScore,
          decayed_score: Number((routeScore * budgets.score_decay).toFixed(4)),
          evidence_score: null,
          coverage_gap: null,
          used: false,
          external: space.kind === 'external',
          reason: 'below_child_min_score',
        });
        continue;
      }
      eligible.push({
        space,
        context,
        routeScore,
        decayedScore: Number((routeScore * budgets.score_decay).toFixed(4)),
      });
    }
    eligible.sort((a, b) => (
      b.routeScore - a.routeScore
      || spacePriorityOf(b.space) - spacePriorityOf(a.space)
      || a.space.space_id.localeCompare(b.space.space_id)
    ));
    const planned = [];
    for (const item of eligible) {
      if (visitedNodes >= effectiveMaxNodes) {
        truncated = true;
        break;
      }
      visitedNodes += 1;
      if (item.space.kind === 'external') {
        externalUsed.push(item.space.space_id);
        if (item.space.degraded === true) externalDegraded.push(item.space.space_id);
      }
      const result = query(item.context.store, item.context.glossary, item.context.searchIndex, question, queryOptions);
      route.push({
        space_id: item.space.space_id,
        depth: 1,
        kind: item.space.kind,
        priority: spacePriorityOf(item.space),
        route_score: item.routeScore,
        decayed_score: item.decayedScore,
        evidence_score: result.evidence_score ?? 0,
        coverage_gap: result.coverage_gap === true,
        used: true,
        external: item.space.kind === 'external',
        external_degraded: item.space.kind === 'external' ? item.space.degraded === true : false,
      });
      planned.push({ space: item.space, result });
    }
    if (truncated) {
      stopReason = 'budget_exhausted';
    } else if (planned.some((item) => !item.result.coverage_gap)) {
      stopReason = 'completed';
    } else if (externalSkipped.length && eligible.length === 0) {
      stopReason = 'external_skipped';
    } else {
      stopReason = directSpaces.length === 0 ? 'no_child_space' : 'completed';
    }
    const merged = mergeAnswer(base, [], planned);
    return {
      ...merged,
      spaces: {
        mode: 'directory',
        visited_nodes: visitedNodes,
        node_budget: effectiveMaxNodes,
        max_depth: effectiveMaxDepth,
        truncated,
        stop_reason: stopReason,
        route,
        external_skipped: externalSkipped,
        external_used: externalUsed,
        external_degraded: externalDegraded,
        allow_external: allowExternal,
        summary_digest_only: true,
        writes_nothing: true,
      },
    };
  }

  // 本地足够：仍返回目录模式元信息，但不产生任何下钻（预算是为了“不够才花”）。
  return {
    ...mergeAnswer(base, [], []),
    spaces: {
      mode: 'directory',
      visited_nodes: visitedNodes,
      node_budget: effectiveMaxNodes,
      max_depth: effectiveMaxDepth,
      truncated: false,
      stop_reason: stopReason,
      route,
      external_skipped: externalSkipped,
      external_used: [],
      external_degraded: [],
      allow_external: allowExternal,
      summary_digest_only: true,
      writes_nothing: true,
    },
  };
}

/** 便利入口：加载根空间上下文后按目录模式回答。 */
export function queryWithSpaces(workDir, question, options = {}) {
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const searchIndex = buildSearchIndex(store);
  return queryDirectory(store, glossary, searchIndex, question, { ...options, workDir });
}

/** 空间内决策窗口项的全局 ID 前缀：c:<space>:<id> / g:... / xc:... / m:... */
function prefixItem(item, spaceId, kind) {
  const rawId = String(item.id ?? '');
  let prefix;
  if (item.kind === 'candidate') prefix = 'c:';
  else if (item.kind === 'gap') prefix = 'g:';
  else if (rawId.startsWith('xc:')) prefix = '';
  else if (rawId.startsWith('m:') || item.kind === 'material_request') prefix = '';
  else prefix = 'm:';
  return {
    ...item,
    id: prefix ? `${prefix}${spaceId}:${rawId}` : rawId,
    source_id: rawId,
    space_id: spaceId,
    space_kind: kind,
  };
}

/**
 * 根投影（D5）：只读聚合 root + 子空间的 decision window 项。
 * 不写根 `state/decision-window.json`、不写 `views/spaces/`；失败空间标 partial 不中断。
 */
export function buildRootProjection(workDir, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const generatedAt = isoNow(now);
  const budgets = options.budgets ?? readSpaceBudgets(workDir, { overrides: options.budgetOverrides });
  let config;
  try {
    config = options.config ?? readSpacesConfig(workDir).config;
  } catch (error) {
    return {
      generated_at: generatedAt,
      mode: null,
      error: { code: error.code ?? 'SPACE_CONFIG_INVALID', message: error.message },
      items: [],
      spaces: [],
      counts: {},
      partial: true,
      missing_spaces: [],
      truncated: false,
      writes_nothing: true,
    };
  }
  const modeResult = resolveSpacesModeSafe(workDir, { config });
  if (modeResult.mode !== 'directory') {
    return {
      generated_at: generatedAt,
      mode: modeResult.mode,
      mode_error: modeResult.error ?? null,
      items: [],
      spaces: [],
      counts: {},
      partial: false,
      missing_spaces: [],
      truncated: false,
      note: modeResult.ok ? '当前不是目录模式，根投影无需聚合' : 'spaces.mode 未实现/非法',
      writes_nothing: true,
    };
  }
  const wanted = options.space && options.space !== 'all' ? options.space : null;
  const spaces = listDirectSpaces(workDir, { config }).filter((space) => !wanted || space.space_id === wanted);
  const maxSpaces = Number.isFinite(Number(options.maxSpaces)) ? Number(options.maxSpaces) : budgets.projection_max_spaces;
  const selected = [];
  for (const space of spaces) {
    if (selected.length >= Math.max(1, maxSpaces - 1)) break; // -1 留给 root
    selected.push(space);
  }
  const truncated = spaces.length > selected.length;
  const missingSpaces = [];
  const spaceWindows = [];
  const items = [];
  const pushItems = (window, spaceId, kind) => {
    for (const item of window.items ?? []) items.push(prefixItem(item, spaceId, kind));
  };
  try {
    pushItems(buildDecisionWindow(workDir, { now }), DEFAULT_SPACE_ID, 'owned');
  } catch (error) {
    missingSpaces.push({ space_id: DEFAULT_SPACE_ID, kind: 'owned', error: { code: error.code ?? 'READ_FAILED', message: error.message } });
  }
  for (const space of selected) {
    try {
      const window = buildDecisionWindow(space.path, { now });
      pushItems(window, space.space_id, space.kind);
      spaceWindows.push({
        space_id: space.space_id,
        kind: space.kind,
        path: workspaceRelative(workDir, space.path),
        enabled: space.enabled !== false,
        degraded: space.degraded === true,
        pages: countSpacePages(space.path),
        item_count: window.items?.length ?? 0,
        counts: window.counts ?? {},
      });
    } catch (error) {
      missingSpaces.push({
        space_id: space.space_id,
        kind: space.kind,
        path: workspaceRelative(workDir, space.path),
        error: { code: error.code ?? 'READ_FAILED', message: error.message },
      });
    }
  }
  const partial = missingSpaces.length > 0;
  items.sort((a, b) => {
    const at = a.created_at ?? '';
    const bt = b.created_at ?? '';
    if (at !== bt) return at < bt ? -1 : 1;
    return String(a.id).localeCompare(String(b.id));
  });
  const counts = {};
  for (const item of items) {
    const state = item.state ?? 'unknown';
    counts[state] = (counts[state] ?? 0) + 1;
  }
  return {
    generated_at: generatedAt,
    mode: 'directory',
    projection_scope: wanted ?? 'all',
    items,
    spaces: [
      { space_id: DEFAULT_SPACE_ID, kind: 'owned', path: '', pages: countSpacePages(workDir) },
      ...spaceWindows,
    ],
    counts,
    total_spaces: spaces.length + 1,
    aggregated_spaces: selected.length + 1,
    partial,
    missing_spaces: missingSpaces,
    truncated,
    projection_max_spaces: budgets.projection_max_spaces,
    writes_nothing: true,
  };
}

function readLockFile(file) {
  return readJson(file, null);
}

function acquireSpacesLock(workDir, { runId, now, lockMinutes = 30 }) {
  const lockFile = spacesScanLockFile(workDir);
  const nowMs = new Date(now ?? Date.now()).getTime();
  const expiresAt = new Date(nowMs + Math.max(1, lockMinutes) * 60_000).toISOString();
  const payload = {
    run_id: runId,
    scope: 'all_spaces',
    pid: process.pid,
    started_at: new Date(nowMs).toISOString(),
    expires_at: expiresAt,
  };
  const attempt = () => {
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.closeSync(fd);
      return { acquired: true, payload };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = readLockFile(lockFile);
      if (existing && new Date(existing.expires_at).getTime() > nowMs) {
        return { acquired: false, existing };
      }
      try {
        fs.rmSync(lockFile, { force: true });
      } catch {
        return { acquired: false, existing };
      }
      return attempt();
    }
  };
  return attempt();
}

function releaseSpacesLock(workDir, runId) {
  const lockFile = spacesScanLockFile(workDir);
  const existing = readLockFile(lockFile);
  if (!existing || existing.run_id === runId) {
    try {
      fs.rmSync(lockFile, { force: true });
    } catch {
      // 释放失败不掩盖扫描结果。
    }
  }
}

function minBudget(rootJob, spaceJob) {
  const budget = { ...(spaceJob?.budget ?? {}) };
  const keys = ['max_pages', 'max_minutes', 'max_llm_calls'];
  for (const key of keys) {
    const rootValue = rootJob?.budget?.[key];
    const spaceValue = budget[key];
    if (typeof rootValue === 'number' && typeof spaceValue === 'number') budget[key] = Math.min(rootValue, spaceValue);
    else if (typeof rootValue === 'number' && spaceValue === undefined) budget[key] = rootValue;
  }
  return budget;
}

/**
 * 串行扫描全部已注册的本库子空间（B1 降级：不接调度器/不写 schedule.jobs）。
 * - 根级互斥锁 `state/spaces.scan.lock` 防两个 --all 并发；
 * - 每个空间复用 runScan 自己的 tier 预算与锁；单空间 locked/failed 不中断其它空间；
 * - 外部空间不扫描（只读），记 external_read_only。
 */
export function scanAllSpaces(workDir, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const startedAt = isoNow(now);
  const modeResult = resolveSpacesModeSafe(workDir, { config: options.config });
  if (modeResult.mode !== 'directory') {
    return {
      status: 'skipped',
      reason: modeResult.ok ? 'single_mode' : (modeResult.error?.code ?? 'SPACE_MODE_UNSUPPORTED'),
      mode: modeResult.mode,
      results: [],
      skipped_locked: [],
      skipped_external: [],
      started_at: startedAt,
      ended_at: isoNow(new Date()),
      note: '目录模式未生效：不进行多空间串行扫描',
    };
  }
  let config;
  try {
    config = options.config ?? readSpacesConfig(workDir).config;
  } catch (error) {
    return {
      status: 'failed',
      reason: error.code ?? 'SPACE_CONFIG_INVALID',
      error: { code: error.code ?? 'SPACE_CONFIG_INVALID', message: error.message },
      results: [],
      skipped_locked: [],
      skipped_external: [],
      started_at: startedAt,
      ended_at: isoNow(new Date()),
    };
  }
  const spaces = listDirectSpaces(workDir, { config }).filter((space) => space.kind === 'owned');
  const externalSpaces = listDirectSpaces(workDir, { config }).filter((space) => space.kind === 'external');
  const wanted = options.spaceId ?? null;
  const targets = wanted ? spaces.filter((space) => space.space_id === wanted) : spaces;
  let rootSchedule;
  try {
    rootSchedule = options.schedule ?? loadSchedule(workDir);
  } catch (error) {
    return {
      status: 'failed',
      reason: error.code ?? 'SCHEDULE_UNREADABLE',
      error: { code: error.code ?? 'SCHEDULE_UNREADABLE', message: error.message },
      mode: 'directory',
      results: [],
      skipped_locked: [],
      skipped_external: [],
      started_at: startedAt,
      ended_at: isoNow(new Date()),
    };
  }
  const tier = options.tier ?? 'nightly';
  const runId = `spaces-scan-${tier}-${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
  const lock = acquireSpacesLock(workDir, { runId, now, lockMinutes: options.lockMinutes ?? 30 });
  if (!lock.acquired) {
    return {
      status: 'skipped',
      reason: 'locked',
      mode: 'directory',
      lock_holder: lock.existing ?? null,
      results: [],
      skipped_locked: [],
      skipped_external: [],
      started_at: startedAt,
      ended_at: isoNow(new Date()),
      note: '另一个 spaces scan 正在运行；本次不并发扫描',
    };
  }
  const results = [];
  const skippedLocked = [];
  const skippedExternal = [];
  const failed = [];
  const budgets = options.budgets ?? readSpaceBudgets(workDir, { overrides: options.budgetOverrides });
  let hitBudget = false;
  try {
    for (const space of targets) {
      if (hitBudget) break;
      const rootJob = rootSchedule.jobs.find((job) => job.tier === tier) ?? null;
      let spaceSchedule = rootSchedule;
      try {
        spaceSchedule = options.spaceSchedule ?? loadSchedule(space.path);
      } catch {
        spaceSchedule = rootSchedule;
      }
      const targetJob = spaceSchedule.jobs.find((job) => job.tier === tier) ?? rootJob;
      const schedule = {
        ...spaceSchedule,
        jobs: spaceSchedule.jobs.map((job) => (
          job.tier === tier ? { ...job, budget: minBudget(rootJob, targetJob) } : job
        )),
      };
      const pagesBefore = countSpacePages(space.path);
      if (typeof options.maxPages === 'number' && pagesBefore > options.maxPages) {
        results.push({
          space_id: space.space_id,
          path: workspaceRelative(workDir, space.path),
          kind: space.kind,
          status: 'skipped',
          reason: 'over_page_budget',
          pages: pagesBefore,
        });
        hitBudget = true;
        break;
      }
      const childLockFile = path.join(space.path, 'state', 'scan.lock');
      // 手工建的最小空间可能还没有 state/；runScan 的 wx 扫描锁不会自建目录，这里补上。
      fs.mkdirSync(path.join(space.path, 'state'), { recursive: true });
      if (fs.existsSync(childLockFile)) {
        const holder = readLockFile(childLockFile);
        if (holder && Number.isFinite(new Date(holder.expires_at).getTime()) && new Date(holder.expires_at).getTime() > new Date(now ?? Date.now()).getTime()) {
          skippedLocked.push({ space_id: space.space_id, path: workspaceRelative(workDir, space.path), holder });
          results.push({
            space_id: space.space_id,
            path: workspaceRelative(workDir, space.path),
            kind: space.kind,
            status: 'skipped',
            reason: 'locked',
            lock_holder: holder,
          });
          continue;
        }
      }
      try {
        const record = runScan(space.path, { tier, trigger: options.trigger ?? 'manual', now: new Date(now), schedule });
        if (record?.status === 'skipped' && record.reason === 'locked') {
          skippedLocked.push({ space_id: space.space_id, path: workspaceRelative(workDir, space.path), holder: record.lock_holder ?? null });
          results.push({
            space_id: space.space_id,
            path: workspaceRelative(workDir, space.path),
            kind: space.kind,
            status: 'skipped',
            reason: 'locked',
            run_id: record.run_id ?? null,
          });
        } else {
          results.push({
            space_id: space.space_id,
            path: workspaceRelative(workDir, space.path),
            kind: space.kind,
            status: record?.status ?? 'ok',
            reason: record?.reason ?? null,
            run_id: record?.run_id ?? null,
            pages: pagesBefore,
            record,
          });
        }
      } catch (error) {
        const failure = {
          space_id: space.space_id,
          path: workspaceRelative(workDir, space.path),
          kind: space.kind,
          status: 'failed',
          error: { code: error.code ?? 'SCAN_FAILED', message: error.message },
        };
        failed.push(failure);
        results.push(failure);
      }
    }
  } finally {
    releaseSpacesLock(workDir, runId);
  }
  const skipped = results.filter((result) => result.status === 'skipped').length;
  const status = failed.length ? 'partial' : (skipped > 0 || hitBudget ? 'partial' : 'ok');
  for (const space of externalSpaces) skippedExternal.push(space.space_id);
  return {
    status,
    reason: failed.length ? 'space_failures' : (skipped > 0 ? 'some_spaces_skipped' : null),
    mode: 'directory',
    tier,
    run_id: runId,
    space_filter: wanted,
    budget: {
      max_pages: options.maxPages ?? null,
      max_nodes_per_query: budgets.max_nodes_per_query,
      max_depth: budgets.max_depth,
    },
    results,
    skipped_locked: skippedLocked,
    skipped_external: skippedExternal,
    failed,
    started_at: startedAt,
    ended_at: isoNow(new Date()),
    note: 'B1 降级：串行扫描未接入调度器（不写 schedule.jobs）；外部空间只读不扫描。',
  };
}
