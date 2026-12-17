import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureWork, workPaths, writeJson, appendEvent, nowStamp, todayISO,
} from './state.mjs';
import { loadStore, WikiStore, normalizePage, validatePage, writePage, rebuildIndexFile } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import {
  loadClaims, saveClaims, appendDecisions, loadIngestState, saveIngestState, planClaimOps,
} from './claims.mjs';
import { createExtractor } from './extractor.mjs';
import { appendChangelog } from './pageops.mjs';
import { compareVersion } from './gates.mjs';
import * as git from './git.mjs';

const MANAGED_BEGIN = '<!-- claims:begin -->';
const MANAGED_END = '<!-- claims:end -->';
const MANAGED_TITLE = '## 事实清单（自动生成）';

function normSpace(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function hashSource(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function resolveRawFile(workDir, doc) {
  const p = workPaths(workDir);
  const rawRoot = path.resolve(p.raw);
  const file = path.resolve(workDir, String(doc?.path ?? ''));
  const rel = path.relative(rawRoot, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`来源路径非法（必须位于 raw/ 下）: ${doc?.path ?? ''}`);
  }
  if (!fs.existsSync(file)) throw new Error(`来源文件不存在: ${doc?.path ?? ''}`);
  return { file, text: fs.readFileSync(file, 'utf8') };
}

function pickEffectiveVersion(doc, today) {
  const versions = (doc.versions ?? []).filter(
    (v) => v.status === 'active' && (!v.effective || v.effective <= today),
  );
  versions.sort((a, b) => {
    const cmp = compareVersion(b.version, a.version) ?? 0;
    if (cmp !== 0) return cmp;
    return String(b.effective ?? '').localeCompare(String(a.effective ?? ''));
  });
  return versions[0] ?? null;
}

function resolveEntityId(rawEntity, glossary, store) {
  const id = String(rawEntity ?? '').trim();
  if (!id) return null;
  if (glossary.getEntity(id)) return id;
  if (store.get(id)) return id;
  const resolved = store.resolve(id);
  if (resolved) return resolved.id;
  for (const entity of glossary.entities.values()) {
    if (entity.title === id || (entity.surface_forms ?? []).includes(id)) return entity.id;
  }
  return null;
}

function validateExtracted(raw, { doc, version, rawText, glossary, store, today }) {
  const errors = [];
  const entity = resolveEntityId(raw?.entity, glossary, store);
  if (!entity) errors.push(`未知实体: ${raw?.entity ?? ''}`);
  const key = String(raw?.key ?? '').trim();
  if (!key) errors.push('缺少 key');
  const value = raw?.value;
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) {
    errors.push('缺少 value');
  }
  const scope = String(raw?.scope ?? '').trim() || 'all';
  const quote = String(raw?.evidence?.quote ?? '').trim();
  if (!quote) errors.push('缺少证据引文');
  else if (!normSpace(rawText).includes(normSpace(quote))) errors.push('证据引文无法在原文定位');
  if (!version || version.status !== 'active') errors.push('来源版本未生效或已废止');
  else if (version.effective && version.effective > today) {
    errors.push(`来源版本尚未生效（${version.effective} > ${today}）`);
  }
  if (errors.length) return { errors, claim: null };
  return {
    errors: [],
    claim: {
      entity,
      key,
      value,
      scope,
      evidence: {
        quote,
        locator: String(raw?.evidence?.locator ?? '').trim(),
        line: raw?.evidence?.line ?? null,
        match: raw?.evidence?.match ?? 'unknown',
      },
    },
  };
}

function formatValue(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return JSON.stringify(value);
}

function upsertManagedBlock(body, inner) {
  const innerMarkers = `${MANAGED_BEGIN}\n${inner}\n${MANAGED_END}`;
  if (body.includes(MANAGED_BEGIN) && body.includes(MANAGED_END)) {
    return body.replace(
      /<!-- claims:begin -->[\s\S]*?<!-- claims:end -->/,
      innerMarkers,
    );
  }
  const section = `${MANAGED_TITLE}\n\n${innerMarkers}`;
  const marker = '## 变更记录';
  const index = body.indexOf(marker);
  if (index === -1) return `${body.trimEnd()}\n\n${section}\n`;
  return `${body.slice(0, index).trimEnd()}\n\n${section}\n\n${body.slice(index)}`;
}

function renderManagedClaims(claims) {
  if (!claims.length) return '（暂无生效事实）';
  const sorted = [...claims].sort((a, b) => (
    a.logical_key.localeCompare(b.logical_key) || a.claim_id.localeCompare(b.claim_id)
  ));
  return sorted.map((claim) => {
    const src = claim.sources?.[0] ?? null;
    const srcText = src
      ? `来源 ${src.doc_id}@${src.version}，${src.locator || '未定位'}`
      : '无来源';
    if (claim.state === 'disputed') {
      const conflicts = (claim.disputed_with ?? []).join(', ') || '现有事实';
      return `- [disputed] \`${claim.key}\`（scope: ${claim.scope}）：${formatValue(claim.value)}（${srcText}；与 ${conflicts} 冲突，待裁决）`;
    }
    return `- [active] \`${claim.key}\`（scope: ${claim.scope}）：${formatValue(claim.value)}（${srcText}）`;
  }).join('\n');
}

function buildDraftPage({ entity, glossary, claims, today }) {
  const meta = glossary.getEntity(entity);
  const title = meta?.title ?? entity;
  const type = ['concept', 'entity', 'rule'].includes(meta?.type) ? meta.type : 'concept';
  const summary = String(meta?.summary ?? '').trim();
  const firstSource = claims[0]?.sources?.[0] ?? null;
  const body = [
    `# ${title}`,
    '',
    summary || `${title} 的事实草稿页，由事实账本投影生成。`,
    '',
    '## 核心结论',
    '',
    '## 证据与适用条件',
    '',
    '## 变更记录',
    '',
  ].join('\n');
  const page = normalizePage({
    id: entity,
    title,
    type,
    aliases: [],
    tags: ['facts'],
    status: 'draft',
    confidence: 'medium',
    doc_version: 1,
    valid_from: today,
    valid_to: null,
    updated_at: today,
    protected: false,
    sources: firstSource ? [{
      doc_id: firstSource.doc_id,
      version: firstSource.version,
      status: 'active',
      locator: firstSource.locator,
      effective: firstSource.effective,
    }] : [],
    attributes: [],
    conflicts: [],
  }, path.join('wiki', `${entity}.md`));
  page.body = body;
  return page;
}

function projectPages({ workDir, store, glossary, claims, entities, today, docId, decisionIds }) {
  const pages = new Map();
  for (const [id, page] of store.pages) pages.set(id, JSON.parse(JSON.stringify(page)));
  const changed = [];
  const created = [];
  for (const entity of entities) {
    if (!entity || entity === 'index') continue;
    const entityClaims = claims.filter(
      (c) => c.entity === entity && (c.state === 'active' || c.state === 'disputed'),
    );
    let page = pages.get(entity);
    if (!page) {
      if (!entityClaims.length) continue;
      page = buildDraftPage({ entity, glossary, claims: entityClaims, today });
      pages.set(page.id, page);
      created.push(page.id);
    }
    const hasBlock = page.body.includes(MANAGED_BEGIN) && page.body.includes(MANAGED_END);
    if (!entityClaims.length && !hasBlock) continue;
    const inner = renderManagedClaims(entityClaims);
    let body = upsertManagedBlock(page.body, inner);
    body = appendChangelog(body, `${today} 事实层同步（${docId}；决策 ${decisionIds.join(', ') || '无'}）`);
    page.body = body;
    page.updated_at = today;
    changed.push(page.id);
  }

  const errors = [];
  for (const id of changed) {
    errors.push(...validatePage(pages.get(id)).map((e) => `${id}: ${e}`));
  }
  if (errors.length) throw new Error(`页面 schema 校验失败: ${errors.join('；')}`);

  const tempStore = new WikiStore(workDir);
  tempStore.pages = pages;
  tempStore.rebuildDerived();
  return { pages, changed, created: new Set(created), tempStore };
}

const FRONTMATTER_BLOCK_RE = /^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/;

/**
 * 投影已有页面时只替换正文并同步 updated_at，保留 frontmatter 原始文本
 * （inline 数组写法等），确保人工维护的 attributes/sources 不被重排。
 */
function writeProjectedPage(workDir, page, { isNew }) {
  const file = path.join(workPaths(workDir).wiki, `${page.id}.md`);
  if (isNew || !fs.existsSync(file)) {
    writePage(workDir, page);
    return;
  }
  const raw = fs.readFileSync(file, 'utf8');
  const match = raw.match(FRONTMATTER_BLOCK_RE);
  if (!match) {
    writePage(workDir, page);
    return;
  }
  const frontmatter = match[1].replace(/^updated_at:.*$/m, `updated_at: ${page.updated_at}`);
  const body = `${page.body.trimEnd()}\n`;
  fs.writeFileSync(file, `${frontmatter}${body}`, 'utf8');
}

function snapshotFile(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function restoreFile(file, text) {
  if (text === null) {
    if (fs.existsSync(file)) fs.rmSync(file);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  }
}

function ensureIngestWork(workDir) {
  const p = workPaths(workDir);
  if (fs.existsSync(workDir) && !fs.existsSync(p.wiki)) {
    if (fs.readdirSync(workDir).length === 0) {
      ensureWork(workDir, { reset: true });
      return p;
    }
  }
  return ensureWork(workDir);
}

export async function ingestDoc(workDir, docId, options = {}) {
  const {
    extractor = undefined,
    dryRun = false,
    today = todayISO(),
    env = process.env,
    fetchImpl = undefined,
    now = new Date().toISOString(),
  } = options;

  ensureIngestWork(workDir);
  const p = workPaths(workDir);
  const glossary = loadGlossary(workDir);
  const doc = glossary.getDoc(docId);
  if (!doc) throw new Error(`来源不存在: ${docId}`);

  const adapter = extractor && typeof extractor === 'object'
    ? extractor
    : createExtractor(extractor, { env, fetchImpl });
  if (!adapter || !adapter.available) {
    throw new Error(adapter?.unavailableReason ?? `抽取器不可用: ${extractor ?? 'default'}`);
  }

  const { text } = resolveRawFile(workDir, doc);
  const sourceHash = hashSource(text);
  const ingestState = loadIngestState(workDir);
  const prev = ingestState.docs?.[docId];
  if (prev?.sha256 === sourceHash) {
    return {
      status: 'skipped',
      reason: 'unchanged',
      doc_id: docId,
      version: prev.version ?? null,
      source_hash: sourceHash,
      extractor: adapter.name,
      decisions: [],
      rejected: [],
      warnings: [],
    };
  }

  const version = pickEffectiveVersion(doc, today);
  if (!version) {
    return {
      status: 'skipped',
      reason: 'no_effective_active_version',
      doc_id: docId,
      source_hash: sourceHash,
      extractor: adapter.name,
      decisions: [],
      rejected: [],
      warnings: [`文档 ${docId} 没有 active 且已生效的版本`],
    };
  }

  const extracted = await adapter.extract({
    doc,
    version,
    rawText: text,
    entities: [...glossary.entities.values()],
  });
  const rawClaims = Array.isArray(extracted?.claims) ? extracted.claims : [];
  const warnings = Array.isArray(extracted?.warnings) ? [...extracted.warnings] : [];

  const store = loadStore(workDir);
  const valid = [];
  const rejected = [];
  const seenKeys = new Set();
  for (const raw of rawClaims) {
    const checked = validateExtracted(raw, {
      doc, version, rawText: text, glossary, store, today,
    });
    if (checked.errors.length) {
      rejected.push({ claim: raw, errors: checked.errors });
      continue;
    }
    const dedupKey = `${checked.claim.entity}::${checked.claim.key}::${checked.claim.scope}`;
    if (seenKeys.has(dedupKey)) {
      rejected.push({ claim: raw, errors: ['同一文档内逻辑键重复'] });
      continue;
    }
    seenKeys.add(dedupKey);
    valid.push(checked.claim);
  }

  const ledger = loadClaims(workDir);
  const plan = planClaimOps({
    claims: ledger.claims,
    extracted: valid,
    doc,
    version,
    today,
    sourceHash,
    extractor: adapter.name,
    now,
    glossary,
  });

  const actionCounts = {};
  for (const decision of plan.decisions) {
    actionCounts[decision.action] = (actionCounts[decision.action] ?? 0) + 1;
  }

  if (!plan.decisions.length) {
    return {
      status: rejected.length ? 'rejected' : 'skipped',
      reason: rejected.length ? 'no_valid_claims' : 'no_claims',
      doc_id: docId,
      version: version.version,
      source_hash: sourceHash,
      extractor: adapter.name,
      decisions: [],
      rejected,
      warnings,
      action_counts: {},
    };
  }

  const decisionIds = plan.decisions.map((d) => d.decision_id);
  const projection = projectPages({
    workDir,
    store,
    glossary,
    claims: plan.claims,
    entities: plan.affected_entities,
    today,
    docId,
    decisionIds,
  });

  const batchId = `batch-${nowStamp()}-ingest`;
  const summary = {
    status: 'ingested',
    doc_id: docId,
    version: version.version,
    effective: version.effective ?? null,
    source_hash: sourceHash,
    extractor: adapter.name,
    batch_id: batchId,
    decisions: plan.decisions,
    action_counts: actionCounts,
    rejected,
    warnings,
    changed_pages: projection.changed,
  };
  if (dryRun) {
    return { ...summary, status: 'dry-run', batch_id: null, commit: null, dry_run: true };
  }

  const nextState = {
    version: 1,
    docs: {
      ...(ingestState.docs ?? {}),
      [docId]: {
        sha256: sourceHash,
        version: version.version,
        effective: version.effective ?? null,
        ingested_at: now,
        extractor: adapter.name,
        claim_ids: plan.touched_claim_ids,
        decision_ids: decisionIds,
        status: 'ingested',
      },
    },
  };

  const changedPageFiles = projection.changed.map((id) => `wiki/${id}.md`);
  const committable = [
    'claims/claims.json',
    'claims/decisions.jsonl',
    'claims/ingest-state.json',
    ...changedPageFiles,
    'wiki/index.md',
    'wiki/log.md',
  ];

  const backups = new Map([
    [p.claimsFile, snapshotFile(p.claimsFile)],
    [p.decisions, snapshotFile(p.decisions)],
    [p.ingestState, snapshotFile(p.ingestState)],
    [p.indexPath, snapshotFile(p.indexPath)],
    [p.log, snapshotFile(p.log)],
  ]);
  for (const id of projection.changed) {
    const file = path.join(p.wiki, `${id}.md`);
    if (!backups.has(file)) backups.set(file, snapshotFile(file));
  }

  try {
    saveClaims(workDir, plan.claims, now);
    appendDecisions(workDir, plan.decisions);
    saveIngestState(workDir, nextState);
    for (const id of projection.changed) {
      writeProjectedPage(workDir, projection.pages.get(id), { isNew: projection.created.has(id) });
    }
    rebuildIndexFile(workDir, projection.tempStore);
    const logLine = `- ${now} 摄入 ${docId}@${version.version}（抽取器 ${adapter.name}，决策 ${plan.decisions.length}）：${plan.decisions.map((d) => `${d.action}:${d.logical_key}`).join(', ')}`;
    fs.writeFileSync(p.log, `${fs.readFileSync(p.log, 'utf8').trimEnd()}\n${logLine}\n`, 'utf8');
    const commit = git.commitPaths(
      workDir,
      committable,
      `ingest(${docId}@${version.version}): ${plan.decisions.length} 条决策`,
    );
    const record = {
      batch_id: batchId,
      kind: 'ingest',
      applied_at: now,
      reviewer: `ingest:${adapter.name}`,
      doc_id: docId,
      source_hash: sourceHash,
      version: version.version,
      candidate_ids: [],
      decision_ids: decisionIds,
      changed_pages: projection.changed,
      commit,
      gate: { total: plan.decisions.length, passed: plan.decisions.length, failed: rejected.length },
      regression: null,
      rolled_back: null,
    };
    writeJson(path.join(p.batches, `${batchId}.json`), record);
    appendEvent(workDir, {
      type: 'ingest',
      batch_id: batchId,
      doc_id: docId,
      version: version.version,
      extractor: adapter.name,
      decisions: plan.decisions.length,
      actions: actionCounts,
      commit,
      changed_pages: projection.changed,
    });
    return {
      ...summary,
      commit,
      record,
    };
  } catch (error) {
    for (const [file, text] of backups) restoreFile(file, text);
    throw error;
  }
}

export async function ingestAll(workDir, options = {}) {
  ensureIngestWork(workDir);
  const glossary = loadGlossary(workDir);
  const docs = glossary.index.docs ?? [];
  const results = [];
  for (const doc of docs) {
    const result = await ingestDoc(workDir, doc.doc_id, options);
    results.push(result);
  }
  const summary = {
    total: results.length,
    ingested: results.filter((r) => r.status === 'ingested').length,
    dry_run: results.filter((r) => r.status === 'dry-run').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    rejected: results.filter((r) => r.status === 'rejected').length,
    decisions: results.reduce((sum, r) => sum + (r.decisions?.length ?? 0), 0),
    rejected_claims: results.reduce((sum, r) => sum + (r.rejected?.length ?? 0), 0),
  };
  return { summary, results };
}
