import fs from 'node:fs';
import path from 'node:path';
import { readPageFile, serializeFrontmatter } from './frontmatter.mjs';
import { normalizeKey } from './tokenize.mjs';
import { workPaths } from './state.mjs';

const TYPES = new Set(['concept', 'entity', 'rule', 'index']);
const STATUSES = new Set(['active', 'draft', 'stale', 'disputed']);

const LINK_RE = /\[\[([^\]]+)\]\]/g;

export function extractLinks(body) {
  const links = [];
  let m;
  LINK_RE.lastIndex = 0;
  while ((m = LINK_RE.exec(body)) !== null) {
    links.push(m[1].trim());
  }
  return links;
}

export function normalizePage(data, filePath) {
  const page = {
    id: String(data.id ?? '').trim(),
    title: String(data.title ?? '').trim(),
    type: String(data.type ?? 'concept').trim(),
    aliases: Array.isArray(data.aliases) ? data.aliases.map(String) : [],
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    status: String(data.status ?? 'active').trim(),
    confidence: String(data.confidence ?? 'medium').trim(),
    doc_version: Number(data.doc_version ?? 1),
    valid_from: data.valid_from ?? null,
    valid_to: data.valid_to ?? null,
    updated_at: data.updated_at ?? null,
    protected: Boolean(data.protected),
    sources: Array.isArray(data.sources) ? data.sources.map((s) => ({
      doc_id: String(s.doc_id ?? '').trim(),
      version: String(s.version ?? '').trim(),
      status: String(s.status ?? '').trim() || null,
      locator: s.locator ?? '',
      effective: s.effective ?? null,
    })) : [],
    attributes: Array.isArray(data.attributes) ? data.attributes.map((a) => ({
      key: String(a.key ?? '').trim(),
      value: a.value,
      scope: String(a.scope ?? 'all').trim(),
      state: String(a.state ?? 'active').trim(),
      sources: Array.isArray(a.sources) ? a.sources.map(String) : [],
    })) : [],
    conflicts: Array.isArray(data.conflicts) ? data.conflicts : [],
    filePath,
    body: '',
    links: [],
  };
  return page;
}

export function validatePage(page) {
  const errors = [];
  if (!page.id) errors.push('缺少 id');
  if (!page.title) errors.push('缺少 title');
  if (!TYPES.has(page.type)) errors.push(`非法 type: ${page.type}`);
  if (!STATUSES.has(page.status)) errors.push(`非法 status: ${page.status}`);
  if (!Array.isArray(page.aliases)) errors.push('aliases 必须是数组');
  if (!Array.isArray(page.tags)) errors.push('tags 必须是数组');
  if (typeof page.protected !== 'boolean') errors.push('protected 必须是布尔值');
  if (!Array.isArray(page.sources)) errors.push('sources 必须是数组');
  if (!Array.isArray(page.attributes)) errors.push('attributes 必须是数组');
  for (const source of page.sources) {
    if (!source.doc_id) errors.push('source 缺少 doc_id');
    if (!source.version) errors.push(`source ${source.doc_id} 缺少 version`);
  }
  for (const attr of page.attributes) {
    if (!attr.key) errors.push('attribute 缺少 key');
  }
  return errors;
}

export class WikiStore {
  constructor(workDir) {
    this.workDir = workDir;
    this.pages = new Map();
    this.aliasIndex = new Map();
    this.unresolved = [];
    this.backlinks = new Map();
    this.warnings = [];
    this.paths = workPaths(workDir);
  }

  get contentPages() {
    return [...this.pages.values()].filter((p) => p.type !== 'index');
  }

  get(id) {
    return this.pages.get(id) ?? null;
  }

  resolve(target) {
    const key = normalizeKey(target);
    if (this.pages.has(target)) return this.pages.get(target);
    const byAlias = this.aliasIndex.get(key);
    if (byAlias) return this.pages.get(byAlias);
    if (this.pages.has(key)) return this.pages.get(key);
    return null;
  }

  allAliases() {
    const entries = [];
    for (const page of this.pages.values()) {
      entries.push({ page_id: page.id, value: page.title, kind: 'title' });
      for (const alias of page.aliases) entries.push({ page_id: page.id, value: alias, kind: 'alias' });
    }
    return entries;
  }

  indexPage(page) {
    page.aliases.forEach((alias) => {
      const key = normalizeKey(alias);
      if (key) this.aliasIndex.set(key, page.id);
    });
    this.aliasIndex.set(normalizeKey(page.id), page.id);
    this.aliasIndex.set(normalizeKey(page.title), page.id);
  }

  rebuildDerived() {
    this.aliasIndex.clear();
    this.unresolved = [];
    this.backlinks.clear();
    for (const page of this.pages.values()) this.indexPage(page);
    for (const page of this.pages.values()) {
      page.links = [];
      for (const target of extractLinks(page.body)) {
        const resolved = this.resolve(target);
        page.links.push({ target, page_id: resolved?.id ?? null });
        if (resolved) {
          if (!this.backlinks.has(resolved.id)) this.backlinks.set(resolved.id, new Set());
          this.backlinks.get(resolved.id).add(page.id);
        } else {
          this.unresolved.push({ page_id: page.id, target });
        }
      }
    }
  }

  summary() {
    return {
      pages: this.contentPages.length,
      total_files: this.pages.size,
      unresolved_links: this.unresolved.length,
      backlinks: [...this.backlinks.entries()].map(([id, from]) => ({ page_id: id, from: [...from].sort() })),
      warnings: this.warnings,
    };
  }
}

export function loadStore(workDir) {
  const p = workPaths(workDir);
  const store = new WikiStore(workDir);
  if (!fs.existsSync(p.wiki)) throw new Error(`wiki 目录不存在: ${p.wiki}`);
  const files = fs.readdirSync(p.wiki).filter((f) => f.endsWith('.md') && f !== 'log.md').sort();
  for (const file of files) {
    const full = path.join(p.wiki, file);
    try {
      const { data, body } = readPageFile(full);
      const page = normalizePage(data, full);
      page.body = body;
      const errors = validatePage(page);
      if (errors.length) {
        store.warnings.push({ file, errors });
        continue;
      }
      if (store.pages.has(page.id)) {
        store.warnings.push({ file, errors: [`重复页面 id: ${page.id}`] });
        continue;
      }
      if (`${page.id}.md` !== file) {
        store.warnings.push({ file, errors: [`文件名与 id 不一致: ${page.id}`] });
      }
      store.pages.set(page.id, page);
    } catch (error) {
      store.warnings.push({ file, errors: [String(error.message)] });
    }
  }
  store.rebuildDerived();
  return store;
}

export function serializePageObject(page) {
  const data = {
    id: page.id,
    title: page.title,
    type: page.type,
    aliases: page.aliases,
    tags: page.tags,
    status: page.status,
    confidence: page.confidence,
    doc_version: page.doc_version,
    valid_from: page.valid_from,
    valid_to: page.valid_to,
    updated_at: page.updated_at,
    protected: page.protected,
    sources: page.sources.map((s) => ({
      doc_id: s.doc_id,
      version: s.version,
      status: s.status,
      locator: s.locator || '',
      effective: s.effective,
    })),
    attributes: page.attributes.map((a) => ({
      key: a.key,
      value: a.value,
      scope: a.scope,
      state: a.state,
      sources: a.sources,
    })),
    conflicts: page.conflicts,
  };
  return serializeFrontmatter(data, page.body);
}

export function writePage(workDir, page) {
  const p = workPaths(workDir);
  fs.writeFileSync(path.join(p.wiki, `${page.id}.md`), serializePageObject(page), 'utf8');
}

export const SPACES_BEGIN = '<!-- spaces:begin -->';
export const SPACES_END = '<!-- spaces:end -->';
export const SPACES_HEADING = '## 子知识库';
export const SPACES_RESERVED_GROUP = '子知识库';

/**
 * 提取 index.md 的 `<!-- spaces:begin -->…<!-- spaces:end -->` 受管区块。
 * 只做格式提取，不做语义校验；标记缺失/顺序颠倒/重复都视为 invalid，并保留原文供审计。
 */
export function extractSpacesBlock(text) {
  const source = String(text ?? '');
  const beginCount = source.split(SPACES_BEGIN).length - 1;
  const endCount = source.split(SPACES_END).length - 1;
  if (beginCount === 0 && endCount === 0) return { found: false, valid: false, block: null, raw: null, issues: [] };
  const rawSpan = () => {
    const start = source.indexOf(SPACES_BEGIN);
    const lastEnd = source.lastIndexOf(SPACES_END);
    if (start !== -1 && lastEnd !== -1 && lastEnd >= start) return source.slice(start, lastEnd + SPACES_END.length);
    return null;
  };
  if (beginCount !== 1 || endCount !== 1) {
    return { found: true, valid: false, block: null, raw: rawSpan(), issues: ['受管区块标记重复或缺失'] };
  }
  const begin = source.indexOf(SPACES_BEGIN);
  const end = source.indexOf(SPACES_END);
  if (begin === -1 || end === -1 || end < begin) {
    return { found: true, valid: false, block: null, raw: rawSpan(), issues: ['受管区块标记顺序错误'] };
  }
  const raw = source.slice(begin, end + SPACES_END.length);
  return { found: true, valid: true, block: raw, raw, issues: [] };
}

/** 生成器追加的空区块；directory 及以上模式、无既有区块时使用。 */
export function emptySpacesBlock() {
  return `${SPACES_BEGIN}\n${SPACES_HEADING}\n\n（暂无子库）\n${SPACES_END}`;
}

/**
 * 由页面集合生成 index.md；按 tags 第一个标签分组，保证确定性。
 * 与 v1.0 §3.2 共存：既有受管区块原样回填到全文末尾；single 且无区块时不追加。
 * - existing：重建前的 index.md 原文（用于提取受管区块）；
 * - mode：`single` 时不自动追加空区块，保持 v0.9 字节不变；
 * - hasSubspaces：directory 模式下即使当前无子库也保留占位标题。
 */
export function buildIndexMarkdown(store, { existing = null, mode = 'single', hasSubspaces = false } = {}) {
  const groups = new Map();
  for (const page of store.contentPages) {
    const rawGroup = page.tags[0] ?? '未分类';
    // 保留名冲突时确定性改写分类标题，避免与受管区块标题重名。
    const group = rawGroup === SPACES_RESERVED_GROUP ? `分类：${SPACES_RESERVED_GROUP}` : rawGroup;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(page);
  }
  const orderedGroups = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  const lines = [
    '---',
    'id: index',
    'title: 知识库索引',
    'type: index',
    'aliases: []',
    'tags: []',
    'status: active',
    'confidence: high',
    'doc_version: 1',
    'valid_from: 2026-12-01',
    'valid_to:',
    'updated_at: 2026-12-10',
    'protected: true',
    'sources: []',
    'attributes: []',
    'conflicts: []',
    '---',
    '# 知识库索引',
    '',
  ];
  for (const group of orderedGroups) {
    lines.push(`## ${group}`);
    for (const page of groups.get(group).sort((a, b) => a.id.localeCompare(b.id))) {
      const firstLine = page.body.split('\n').find((l) => l.trim() && !l.startsWith('#')) ?? '';
      // 索引摘要必须去掉 wiki 链接语法，否则截断会把链接切成死链。
      const summary = firstLine
        .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, id, label) => label ?? id)
        .replace(/\s+/g, ' ')
        .trim();
      lines.push(`- [[${page.id}]] ${page.title}：${summary.slice(0, 60)}`);
    }
    lines.push('');
  }
  const body = lines.join('\n').trimEnd();
  const extracted = extractSpacesBlock(existing ?? '');
  // 即使标记异常也保留原始区块文本，交给 spaces verify 报问题，生成器不静默删除。
  let block = extracted.found ? (extracted.block ?? extracted.raw) : null;
  if (!block && (hasSubspaces || mode !== 'single')) block = emptySpacesBlock();
  return block ? `${body}\n\n${block}\n` : `${body}\n`;
}

export function rebuildIndexFile(workDir, store, options = {}) {
  const p = workPaths(workDir);
  const existing = fs.existsSync(p.indexPath) ? fs.readFileSync(p.indexPath, 'utf8') : null;
  const next = buildIndexMarkdown(store, { ...options, existing });
  fs.writeFileSync(p.indexPath, next, 'utf8');
  return next;
}
