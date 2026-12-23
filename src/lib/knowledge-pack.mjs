import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './state.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { loadClaims, sha256Hex } from './claims.mjs';
import { authorize } from './auth.mjs';
import { head } from './git.mjs';

/**
 * AI 知识包（阶段 A2，权威契约见 openspec/changes/
 * wiki-rsi-v1-0-a2-real-baseline-smartness/design.md 的 D0 与 D4）。
 *
 * 定位：知识包是从 Claim 账本 / 页面 / 术语表确定性派生的**只读视图**，不写回
 * `wiki/`、`claims/`、`raw/`，也不产生 Git 批次；它只供 AI 读取与引用，不是
 * 第二事实源。默认只导出 root 空间；未授权空间显式失败，拒绝静默空包。
 *
 * 确定性约束：
 * - 页面按 `page_id`、Claim 按 `claim_id`、术语按 `id`、链接按 `from,to` 字典序；
 * - 同输入时除 manifest 的 `generated_at` 外，其余文件逐字节一致；
 * - pack checksum = 对 `files` 各文件 sha256 按 path 字典序拼接后再 sha256。
 */

export const KNOWLEDGE_PACK_SCHEMA = 'wiki-rsi-knowledge-pack/1';

/** 包内文件名（固定集合；manifest 中 files 亦只包含这些数据文件，不含 manifest 自身）。 */
export const KNOWLEDGE_PACK_FILES = ['claims.jsonl', 'pages.jsonl', 'glossary.json', 'links.json'];

/**
 * verify 允许的问题码：
 * - PACK_MISSING / PACK_MANIFEST_INVALID / PACK_CHECKSUM_MISMATCH
 * - PACK_FILE_MISSING / PACK_FILE_EXTRA（以上均 ok=false）
 * - PACK_SOURCE_DRIFT（仅警告，不改变 ok）
 */
export const PACK_ISSUE_CODES = [
  'PACK_MISSING',
  'PACK_MANIFEST_INVALID',
  'PACK_CHECKSUM_MISMATCH',
  'PACK_FILE_MISSING',
  'PACK_FILE_EXTRA',
  'PACK_SOURCE_DRIFT',
];

export const DEFAULT_SPACE_ID = 'root';

const PACK_DIR_PARTS = ['views', 'knowledge-pack', 'current'];
const PACK_MANIFEST_NAME = 'manifest.json';

/** `evidence_grade` 由 Claim 的权威等级确定性映射（主 / 次 / 三级证据）。 */
const EVIDENCE_GRADE_BY_AUTHORITY = {
  official: 'primary',
  internal: 'secondary',
  draft: 'tertiary',
};

const PAGE_STALE_STATUSES = new Set(['stale']);
const PAGE_DISPUTED_STATUSES = new Set(['disputed']);
const CLAIM_STALE_STATUSES = new Set(['superseded', 'invalidated']);

function packError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function compareText(left, right) {
  const a = String(left ?? '');
  const b = String(right ?? '');
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 稳定序列化：对象键按字典序，用于兜底 pack_id 时保证同输入同结果。 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort(compareText)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`;
}

/** 知识包目录：默认 `<workDir>/views/knowledge-pack/current`，可用 packPath 覆盖。 */
export function knowledgePackDir(workDir, packPath = null) {
  const override = typeof packPath === 'string' && packPath.trim() ? packPath.trim() : null;
  if (override) return path.resolve(workDir, override);
  return path.join(workDir, ...PACK_DIR_PARTS);
}

/** 当前 Git HEAD（短哈希）；工作区不是 Git 仓库或 git 不可用时返回 null（不抛错）。 */
function sourceDigestOf(workDir) {
  try {
    return head(workDir);
  } catch {
    return null;
  }
}

function packIdFor(sourceDigest, source) {
  if (typeof sourceDigest === 'string' && sourceDigest.trim()) {
    return `kp_${sourceDigest.trim().slice(0, 12)}`;
  }
  // 无 Git 上下文时退化为来源信息哈希，仍保证确定性（不使用随机值）。
  return `kp_${sha256Hex(stableStringify(source)).slice(0, 12)}`;
}

/**
 * 空间 ACL 门禁：A2 只实现 root 空间导出。
 * 非 root 空间没有认证上下文时 `authorize` 必然拒绝 → FORBIDDEN_SPACE；
 * 即便鉴权通过，多空间导出也未实现，仍显式失败（显式失败优于静默空包）。
 */
function assertSpaceExportable(workDir, spaceId, options = {}) {
  if (spaceId === DEFAULT_SPACE_ID) return;
  const decision = authorize(workDir, {
    actor: typeof options.actor === 'string' && options.actor.trim() ? options.actor.trim() : null,
    action: 'knowledge-pack.export',
    space: spaceId,
    auth: options.auth ?? null,
  });
  if (!decision.allowed) {
    throw packError(
      'FORBIDDEN_SPACE',
      `空间「${spaceId}」未获导出授权（${decision.reason ?? 'FORBIDDEN_SPACE'}）：A2 仅支持 root 空间导出，不静默导出空包`,
      { space_id: spaceId, reason: decision.reason ?? 'FORBIDDEN_SPACE', actor: decision.actor ?? null },
    );
  }
  throw packError(
    'FORBIDDEN_SPACE',
    `空间「${spaceId}」已通过鉴权，但 A2 尚未实现多空间导出（仅 root 空间可导出）`,
    { space_id: spaceId, reason: 'MULTI_SPACE_UNSUPPORTED' },
  );
}

function evidenceGrade(authority) {
  const key = typeof authority === 'string' ? authority.trim() : '';
  return EVIDENCE_GRADE_BY_AUTHORITY[key] ?? 'secondary';
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const text = String(item ?? '').trim();
    if (text) out.push(text);
  }
  return [...new Set(out)].sort(compareText);
}

/** Claim 条目：只拷贝 D4 白名单字段，不复制原始引文全文。 */
function exportClaim(claim) {
  const docRefs = [];
  for (const source of claim.sources ?? []) {
    const docId = String(source?.doc_id ?? '').trim();
    if (docId) docRefs.push(docId);
  }
  const evidenceRefs = [...new Set(docRefs)].sort(compareText);
  const state = String(claim.state ?? 'active').trim();
  return {
    claim_id: String(claim.claim_id ?? '').trim(),
    logical_key: String(claim.logical_key ?? '').trim(),
    entity: String(claim.entity ?? '').trim(),
    key: String(claim.key ?? '').trim(),
    scope: String(claim.scope ?? 'all').trim() || 'all',
    value: claim.value ?? null,
    status: state || 'active',
    evidence_grade: evidenceGrade(claim.authority),
    // A2 最小实现未从账本派生限定条件与有效区间明细，保留结构占位。
    qualifiers: {},
    validity: {},
    evidence_refs: evidenceRefs,
    stale: CLAIM_STALE_STATUSES.has(state),
    disputed: state === 'disputed',
    // A2 不导出 Claim 间关系元数据（supersedes/contradicts 等），后续阶段补齐。
    relations: [],
  };
}

/** 页面条目：正文原样导出；页面 sources 不在 A2 白名单导出范围。 */
function exportPage(page, pageLinkIds) {
  const status = String(page.status ?? 'active').trim();
  return {
    page_id: String(page.id ?? '').trim(),
    title: String(page.title ?? '').trim(),
    type: String(page.type ?? 'concept').trim() || 'concept',
    version: Number(page.doc_version ?? 1),
    updated_at: page.updated_at ?? null,
    body_md: String(page.body ?? ''),
    sources: [],
    links: pageLinkIds,
    stale: PAGE_STALE_STATUSES.has(status),
    disputed: PAGE_DISPUTED_STATUSES.has(status),
  };
}

function pageLinkIdsOf(page) {
  const ids = new Set();
  for (const link of page.links ?? []) {
    const targetId = typeof link?.page_id === 'string' ? link.page_id : null;
    if (targetId && targetId !== page.id) ids.add(targetId);
  }
  return [...ids].sort(compareText);
}

function exportGlossaryEntity(entity) {
  return {
    id: String(entity.id ?? '').trim(),
    title: String(entity.title ?? entity.id ?? '').trim(),
    type: String(entity.type ?? 'entity').trim() || 'entity',
    surface_forms: Array.isArray(entity.surface_forms) ? entity.surface_forms.map((form) => String(form)) : [],
    summary: String(entity.summary ?? ''),
  };
}

function renderJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function renderJsonl(items) {
  if (!items.length) return '';
  return `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
}

function sha256OfContent(text) {
  return `sha256:${sha256Hex(text)}`;
}

function makeIssue(code, issuePath, detail, severity = 'error') {
  return { code, path: issuePath, detail, severity };
}

/**
 * 构建内存知识包（只读，不落盘）。
 *
 * @param {string} workDir 工作区根目录
 * @param {{spaceId?:string, now?:string, actor?:string, auth?:object}} [options]
 * @returns {{schema_version:string, pack_id:string, space_id:string, generated_at:string,
 *   source:{commit:string|null, claims_version:number, pages:number, claims:number, glossary:number},
 *   items:{claims:object[], pages:object[], glossary:object[], links:object[]},
 *   counts:{claims:number, pages:number, glossary:number, links:number},
 *   acl:{space_id:string, filtered:boolean, denied_spaces:string[]}, limitations:string[]}}
 */
export function buildKnowledgePack(workDir, options = {}) {
  const now = typeof options.now === 'string' && options.now ? options.now : new Date().toISOString();
  const spaceId = typeof options.spaceId === 'string' && options.spaceId.trim()
    ? options.spaceId.trim()
    : DEFAULT_SPACE_ID;
  assertSpaceExportable(workDir, spaceId, options);

  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const claimsData = loadClaims(workDir);
  const sourceDigest = sourceDigestOf(workDir);

  const pages = [...store.contentPages].sort((a, b) => compareText(a.id, b.id));
  const claimRecords = [...(claimsData.claims ?? [])].sort((a, b) => compareText(a.claim_id, b.claim_id));

  const pageItems = pages.map((page) => exportPage(page, pageLinkIdsOf(page)));
  const claimItems = claimRecords.map(exportClaim);
  const glossaryItems = [...(glossary.glossary?.entities ?? [])]
    .map(exportGlossaryEntity)
    .sort((a, b) => compareText(a.id, b.id));

  // 链接：页面 → 页面（kind=page）；Claim 归属的页面 → Claim（kind=claim）。
  const linkMap = new Map();
  const addLink = (from, to, kind) => {
    if (!from || !to) return;
    linkMap.set(`${from}\u0000${to}\u0000${kind}`, { from, to, kind });
  };
  for (const page of pages) {
    for (const targetId of pageLinkIdsOf(page)) addLink(page.id, targetId, 'page');
  }
  for (const claim of claimRecords) {
    const entityId = String(claim.entity ?? '').trim();
    if (!entityId) continue;
    const claimPage = store.get(entityId) ?? store.resolve(entityId);
    if (!claimPage) continue;
    addLink(claimPage.id, String(claim.claim_id ?? '').trim(), 'claim');
  }
  const links = [...linkMap.values()].sort((a, b) => (
    compareText(a.from, b.from) || compareText(a.to, b.to) || compareText(a.kind, b.kind)
  ));

  const source = {
    commit: sourceDigest,
    claims_version: Number(claimsData.version ?? 1),
    pages: pageItems.length,
    claims: claimItems.length,
    glossary: glossaryItems.length,
  };

  const limitations = [];
  if (store.warnings.length > 0) {
    limitations.push(`页面加载告警 ${store.warnings.length} 条：相关页面文件未计入知识包`);
  }

  return {
    schema_version: KNOWLEDGE_PACK_SCHEMA,
    pack_id: packIdFor(sourceDigest, source),
    space_id: spaceId,
    generated_at: now,
    source,
    items: {
      claims: claimItems,
      pages: pageItems,
      glossary: glossaryItems,
      links,
    },
    counts: {
      claims: claimItems.length,
      pages: pageItems.length,
      glossary: glossaryItems.length,
      links: links.length,
    },
    acl: {
      space_id: spaceId,
      filtered: false,
      denied_spaces: [],
    },
    limitations,
  };
}

/**
 * 导出知识包到 `<workDir>/views/knowledge-pack/current/`（或用 packPath 覆盖目录）。
 * 写 claims.jsonl / pages.jsonl / glossary.json / links.json / manifest.json；
 * manifest 含每文件 sha256/bytes 与 pack checksum；同输入重建时 checksum 必须一致
 * （`generated_at` 只写进 manifest，不改变数据文件字节）。
 *
 * @returns {{pack_dir:string, pack_path:string, manifest:object, pack:object}}
 */
export function exportKnowledgePack(workDir, options = {}) {
  const generatedAt = typeof options.now === 'string' && options.now
    ? options.now
    : new Date().toISOString();
  const pack = buildKnowledgePack(workDir, { ...options, now: generatedAt });
  const packDir = knowledgePackDir(workDir, options.packPath);

  // 数据文件内容（与落盘写入函数保持逐字节一致）。
  const contents = new Map();
  contents.set('claims.jsonl', renderJsonl(pack.items.claims));
  contents.set('pages.jsonl', renderJsonl(pack.items.pages));
  contents.set('glossary.json', renderJson(pack.items.glossary));
  contents.set('links.json', renderJson(pack.items.links));

  fs.mkdirSync(packDir, { recursive: true });
  // JSONL 是行式文本，不是单个 JSON 值，使用 writeFileSync；单个 JSON 文件用 writeJson。
  fs.writeFileSync(path.join(packDir, 'claims.jsonl'), contents.get('claims.jsonl'), 'utf8');
  fs.writeFileSync(path.join(packDir, 'pages.jsonl'), contents.get('pages.jsonl'), 'utf8');
  writeJson(path.join(packDir, 'glossary.json'), pack.items.glossary);
  writeJson(path.join(packDir, 'links.json'), pack.items.links);

  const fileEntries = [...contents.keys()].sort(compareText).map((relPath) => {
    const text = contents.get(relPath);
    return {
      path: relPath,
      sha256: sha256OfContent(text),
      bytes: Buffer.byteLength(text, 'utf8'),
    };
  });
  const checksum = sha256OfContent(fileEntries.map((entry) => entry.sha256).join(''));

  const manifest = {
    schema_version: KNOWLEDGE_PACK_SCHEMA,
    pack_id: pack.pack_id,
    space_id: pack.space_id,
    generated_at: pack.generated_at,
    source_digest: pack.source.commit,
    counts: { ...pack.counts },
    checksum,
    files: fileEntries,
    stale_count: pack.items.claims.filter((claim) => claim.stale).length,
    disputed_count: pack.items.claims.filter((claim) => claim.disputed).length,
    acl: { ...pack.acl },
    limitations: [...pack.limitations],
  };
  writeJson(path.join(packDir, PACK_MANIFEST_NAME), manifest);

  return { pack_dir: packDir, pack_path: packDir, manifest, pack };
}

/** 安全相对路径：拒绝绝对路径与 `..` 越界（防止被篡改的 manifest 读取包外文件）。 */
function safePackRelativePath(packDir, relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return null;
  const full = path.resolve(packDir, ...normalized.split('/'));
  const root = path.resolve(packDir);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) return null;
  return { rel: normalized, full };
}

/**
 * 校验知识包：重算文件与 manifest，返回
 * `{ok, checksum, actual, issues[], stale_count, disputed_count}`。
 *
 * 问题码：PACK_MISSING / PACK_MANIFEST_INVALID / PACK_CHECKSUM_MISMATCH /
 * PACK_FILE_MISSING / PACK_FILE_EXTRA（以上使 ok=false）；
 * PACK_SOURCE_DRIFT（仅警告，`ok` 仍为 true）。
 *
 * @param {string} workDir 工作区根目录
 * @param {{packPath?:string}} [options]
 */
export function verifyKnowledgePack(workDir, options = {}) {
  const packDir = knowledgePackDir(workDir, options.packPath);
  const issues = [];
  const result = (overrides = {}) => ({
    ok: false,
    checksum: null,
    actual: null,
    issues,
    stale_count: 0,
    disputed_count: 0,
    ...overrides,
  });

  if (!fs.existsSync(packDir) || !fs.statSync(packDir).isDirectory()) {
    issues.push(makeIssue('PACK_MISSING', PACK_MANIFEST_NAME, '知识包不存在：请先运行 knowledge-pack 导出'));
    return result();
  }
  const manifestPath = path.join(packDir, PACK_MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    issues.push(makeIssue('PACK_MISSING', PACK_MANIFEST_NAME, '知识包清单缺失：请先运行 knowledge-pack 导出'));
    return result();
  }

  const manifest = readJson(manifestPath, null);
  if (!isPlainObject(manifest)) {
    issues.push(makeIssue('PACK_MANIFEST_INVALID', PACK_MANIFEST_NAME, '清单无法解析为 JSON 对象'));
    return result();
  }

  const declaredChecksum = typeof manifest.checksum === 'string' ? manifest.checksum : null;
  let staleCount = Number.isFinite(manifest.stale_count) ? manifest.stale_count : 0;
  let disputedCount = Number.isFinite(manifest.disputed_count) ? manifest.disputed_count : 0;

  // 清单基本结构校验：任一字段不合法都显式标记，不静默放行。
  let manifestValid = true;
  const invalid = (detail) => {
    manifestValid = false;
    issues.push(makeIssue('PACK_MANIFEST_INVALID', PACK_MANIFEST_NAME, detail));
  };
  if (manifest.schema_version !== KNOWLEDGE_PACK_SCHEMA) {
    invalid(`schema_version 不合法（期望 ${KNOWLEDGE_PACK_SCHEMA}）`);
  }
  if (typeof manifest.pack_id !== 'string' || !manifest.pack_id.trim()) invalid('缺少 pack_id');
  if (typeof manifest.space_id !== 'string' || !manifest.space_id.trim()) invalid('缺少 space_id');
  if (!Array.isArray(manifest.files)) invalid('manifest.files 必须是数组');
  if (typeof manifest.checksum !== 'string') invalid('缺少 checksum');
  if (!Array.isArray(manifest.files)) {
    return result({ checksum: declaredChecksum, stale_count: staleCount, disputed_count: disputedCount });
  }

  const declared = new Set();
  const actualHashes = new Map();
  for (const entry of manifest.files) {
    if (!isPlainObject(entry) || typeof entry.path !== 'string' || !entry.path.trim()) {
      invalid('manifest.files 存在缺少 path 的条目');
      continue;
    }
    if (typeof entry.sha256 !== 'string' || !entry.sha256.trim()) {
      invalid(`文件 ${entry.path} 缺少 sha256`);
      continue;
    }
    const safe = safePackRelativePath(packDir, entry.path);
    if (!safe) {
      invalid(`文件路径非法：${entry.path}`);
      continue;
    }
    if (declared.has(safe.rel)) {
      invalid(`文件在清单中重复声明：${safe.rel}`);
      continue;
    }
    declared.add(safe.rel);
    if (!fs.existsSync(safe.full) || !fs.statSync(safe.full).isFile()) {
      issues.push(makeIssue('PACK_FILE_MISSING', safe.rel, '清单声明的文件不存在'));
      continue;
    }
    const buffer = fs.readFileSync(safe.full);
    const actualSha = `sha256:${crypto.createHash('sha256').update(buffer).digest('hex')}`;
    actualHashes.set(safe.rel, actualSha);
    if (actualSha !== entry.sha256) {
      issues.push(makeIssue(
        'PACK_CHECKSUM_MISMATCH',
        safe.rel,
        `文件校验和不匹配（期望 ${entry.sha256}，实际 ${actualSha}）`,
      ));
    }
    if (Number.isFinite(entry.bytes) && Buffer.byteLength(buffer) !== entry.bytes) {
      issues.push(makeIssue(
        'PACK_MANIFEST_INVALID',
        safe.rel,
        `字节数与清单不符（期望 ${entry.bytes}，实际 ${Buffer.byteLength(buffer)}）`,
      ));
    }
  }

  // 重算 pack checksum：按 manifest 声明的 path 字典序拼接「实际」文件 sha256。
  const declaredSorted = [...declared].sort(compareText);
  let actualChecksum = null;
  if (declaredSorted.length > 0 && declaredSorted.every((relPath) => actualHashes.has(relPath))) {
    actualChecksum = sha256OfContent(declaredSorted.map((relPath) => actualHashes.get(relPath)).join(''));
  }
  if (actualChecksum !== null && declaredChecksum !== actualChecksum) {
    issues.push(makeIssue(
      'PACK_CHECKSUM_MISMATCH',
      PACK_MANIFEST_NAME,
      `包校验和不匹配（期望 ${declaredChecksum ?? '无'}，实际 ${actualChecksum}）`,
    ));
  }

  // 多余文件：清单未声明的文件会被检出（包目录必须恰好包含清单声明的数据文件）。
  for (const entry of fs.readdirSync(packDir, { withFileTypes: true })) {
    if (entry.name === PACK_MANIFEST_NAME) continue;
    if (entry.isDirectory()) {
      issues.push(makeIssue('PACK_FILE_EXTRA', entry.name, '清单未声明的多余目录'));
      continue;
    }
    if (!declared.has(entry.name)) {
      issues.push(makeIssue('PACK_FILE_EXTRA', entry.name, '清单未声明的多余文件'));
    }
  }

  // 来源漂移：manifest.source_digest 与当前 HEAD 不一致只警告，不改变 ok。
  const currentDigest = sourceDigestOf(workDir);
  if ((manifest.source_digest ?? null) !== currentDigest) {
    issues.push(makeIssue(
      'PACK_SOURCE_DRIFT',
      PACK_MANIFEST_NAME,
      `来源已变化：导出时 HEAD=${manifest.source_digest ?? 'null'}，当前 HEAD=${currentDigest ?? 'null'}；请重新导出知识包`,
      'warning',
    ));
  }

  const ok = manifestValid && !issues.some((issue) => issue.severity !== 'warning');
  return {
    ok,
    checksum: declaredChecksum,
    actual: actualChecksum,
    issues,
    stale_count: staleCount,
    disputed_count: disputedCount,
  };
}
