/**
 * 企业级外部文档同步连接器（v0.8.0）
 * 支持三类外部文档源：
 *   1. ima   — 腾讯 IMA 知识库（复用 tools/ima-mcp/ima-client.mjs，支持注入 mock 客户端测试）
 *   2. url   — 在线 HTTP/HTTPS 文档（Markdown / HTML / 纯文本，自动 HTML 转文本与去重）
 *   3. local — 企业共享目录 / Git 子模块本地 Markdown/TXT 文档
 *
 * 所有同步内容写入 .work/raw/docs/ 并更新 .work/raw/index.json，
 * 按 SHA-256 增量去重并自动递增版本号，供后续 ingestDoc / 事实账本无缝消费。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workPaths, readJson, writeJson, appendEvent, todayISO, nowStamp } from './state.mjs';
import * as git from './git.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function slugify(text, fallback = 'doc') {
  const s = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return s || fallback;
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

export function htmlToPlainText(html) {
  const withoutScripts = String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  const text = withoutScripts
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|section|article|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(text)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function bumpMinorVersion(prevVersion) {
  const m = String(prevVersion ?? '').match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!m) return '1.0';
  return `${m[1]}.${Number(m[2]) + 1}`;
}

async function fetchUrlDocument(source, { fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境缺少 fetch 实现');
  const res = await fetchImpl(source.url, {
    method: 'GET',
    headers: {
      accept: 'text/markdown, text/plain, text/html;q=0.9, */*;q=0.8',
      ...(source.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res || !res.ok) {
    throw new Error(`抓取在线文档失败 (${source.url}): HTTP ${res?.status ?? 'unknown'}`);
  }
  const contentType = res.headers?.get?.('content-type') || '';
  const raw = await res.text();
  const content = contentType.includes('html') ? htmlToPlainText(raw) : raw;
  return [{
    doc_id: source.doc_id || `URL-${slugify(source.title || source.url, 'web')}`,
    title: source.title || source.url,
    authority: source.authority || 'internal',
    mentions: Array.isArray(source.mentions) ? source.mentions : [],
    content,
    origin: { kind: 'url', url: source.url, content_type: contentType },
  }];
}

function fetchLocalDocuments(source) {
  const dir = path.resolve(source.path);
  if (!fs.existsSync(dir)) throw new Error(`本地同步路径不存在: ${dir}`);
  const stat = fs.statSync(dir);
  const files = [];
  if (stat.isFile()) {
    files.push(dir);
  } else {
    const exts = new Set(source.extensions ?? ['.md', '.txt']);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
        files.push(path.join(dir, entry.name));
      }
    }
  }
  return files.sort().map((file) => {
    const base = path.basename(file, path.extname(file));
    const content = fs.readFileSync(file, 'utf8');
    return {
      doc_id: source.doc_id && files.length === 1
        ? source.doc_id
        : `LOCAL-${slugify(base, 'doc')}`,
      title: (source.title && files.length === 1) ? source.title : base,
      authority: source.authority || 'internal',
      mentions: Array.isArray(source.mentions) ? source.mentions : [],
      content,
      origin: { kind: 'local', path: file },
    };
  });
}

async function fetchImaDocuments(source, { imaClient = null, fetchImpl = globalThis.fetch } = {}) {
  const client = imaClient ?? await import('../../tools/ima-mcp/ima-client.mjs');
  const kbId = source.knowledge_base_id || source.kb_id;
  if (!kbId) throw new Error('IMA 连接器缺少 knowledge_base_id');

  const rootRes = await client.getKnowledgeList(kbId, '', '', source.limit ?? 50);
  const rootItems = rootRes?.data?.knowledge_list ?? [];
  const folders = rootItems.filter((item) => item.media_type === 99);
  const entries = rootItems.filter((item) => item.media_type !== 99);

  for (const folder of folders) {
    const childRes = await client.getKnowledgeList(kbId, folder.media_id, '', source.limit ?? 50);
    for (const child of childRes?.data?.knowledge_list ?? []) {
      if (child.media_type !== 99) entries.push(child);
    }
  }

  const docs = [];
  for (const entry of entries) {
    const info = (await client.getMediaInfo(entry.media_id))?.data ?? {};
    let content = '';
    if (entry.media_type === 11 && info.notebook_ext_info?.notebook_id) {
      const note = await client.getNoteContent(info.notebook_ext_info.notebook_id);
      content = note?.data?.content ?? '';
    } else if (info.url_info?.url) {
      const res = await fetchImpl(info.url_info.url, {
        headers: info.url_info?.headers ?? {},
        signal: AbortSignal.timeout(30_000),
      });
      if (!res || !res.ok) continue;
      const contentType = res.headers?.get?.('content-type') || '';
      const raw = await res.text();
      content = contentType.includes('html') ? htmlToPlainText(raw) : raw;
    } else {
      continue;
    }
    if (!content.trim()) continue;
    docs.push({
      doc_id: `IMA-${slugify(entry.media_id, 'item')}`,
      title: entry.title || entry.media_id,
      authority: source.authority || 'internal',
      mentions: Array.isArray(source.mentions) ? source.mentions : [],
      content,
      origin: { kind: 'ima', knowledge_base_id: kbId, media_id: entry.media_id, media_type: entry.media_type },
    });
  }
  return docs;
}

export function loadConnectorsConfig(workDir) {
  const file = workPaths(workDir).connectorsConfig;
  const data = readJson(file, null);
  if (!data || !Array.isArray(data.sources)) return { version: 1, sources: [] };
  return data;
}

export function saveConnectorsConfig(workDir, config) {
  const file = workPaths(workDir).connectorsConfig;
  writeJson(file, { version: 1, updated_at: new Date().toISOString(), sources: config.sources ?? [] });
}

/**
 * 同步外部文档源到工作区 raw/docs/ 与 raw/index.json。
 */
export async function syncExternalSources(workDir, {
  sources = null,
  dryRun = false,
  commit = true,
  today = todayISO(),
  now = new Date().toISOString(),
  fetchImpl = globalThis.fetch,
  imaClient = null,
} = {}) {
  const p = workPaths(workDir);
  const configured = Array.isArray(sources) ? sources : loadConnectorsConfig(workDir).sources;
  const rawIndex = readJson(p.rawIndex, { docs: [] });
  const docsById = new Map((rawIndex.docs ?? []).map((d) => [d.doc_id, d]));

  const fetched = [];
  const errors = [];

  for (const src of configured) {
    if (src?.enabled === false) continue;
    try {
      const type = String(src?.type ?? '').toLowerCase();
      if (type === 'url') {
        fetched.push(...(await fetchUrlDocument(src, { fetchImpl })));
      } else if (type === 'local') {
        fetched.push(...fetchLocalDocuments(src));
      } else if (type === 'ima') {
        fetched.push(...(await fetchImaDocuments(src, { imaClient, fetchImpl })));
      } else {
        throw new Error(`不支持的连接器类型: ${src?.type}`);
      }
    } catch (error) {
      errors.push({ source: src?.name ?? src?.url ?? src?.path ?? src?.knowledge_base_id ?? 'unknown', error: error.message });
    }
  }

  const synced = [];
  const skipped = [];
  const changedPaths = [];

  for (const item of fetched) {
    const contentHash = sha256(item.content);
    const relPath = `raw/docs/${item.doc_id}.md`;
    const absPath = path.join(workDir, relPath);
    const existing = docsById.get(item.doc_id);
    const prevHash = existing?.sync_sha256 ?? (fs.existsSync(absPath) ? sha256(fs.readFileSync(absPath, 'utf8')) : null);

    if (prevHash === contentHash) {
      skipped.push({ doc_id: item.doc_id, title: item.title, reason: 'unchanged' });
      continue;
    }

    const prevLatest = existing?.versions?.at(-1)?.version ?? null;
    const nextVersion = prevLatest ? bumpMinorVersion(prevLatest) : '1.0';
    const nextVersions = existing?.versions
      ? [
        ...existing.versions.map((v) => (v.status === 'active' ? { ...v, status: 'superseded' } : v)),
        { version: nextVersion, status: 'active', effective: today },
      ]
      : [{ version: nextVersion, status: 'active', effective: today }];

    const nextDoc = {
      doc_id: item.doc_id,
      title: item.title,
      authority: item.authority,
      path: relPath,
      mentions: item.mentions.length ? item.mentions : (existing?.mentions ?? []),
      versions: nextVersions,
      attributes: existing?.attributes ?? [],
      origin: item.origin,
      sync_sha256: contentHash,
      synced_at: now,
    };

    synced.push({
      doc_id: item.doc_id,
      title: item.title,
      version: nextVersion,
      path: relPath,
      origin: item.origin,
      sha256: contentHash,
      is_new: !existing,
    });

    if (!dryRun) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, item.content, 'utf8');
      docsById.set(item.doc_id, nextDoc);
      changedPaths.push(relPath);
    }
  }

  let gitCommit = null;
  let batchRecord = null;
  if (!dryRun && synced.length > 0) {
    const updatedIndex = { ...rawIndex, docs: [...docsById.values()] };
    writeJson(p.rawIndex, updatedIndex);
    changedPaths.push('raw/index.json');

    const logLine = `- ${now} 外部同步 ${synced.length} 篇文档：${synced.map((d) => `${d.doc_id}@${d.version}`).join(', ')}`;
    if (fs.existsSync(p.log)) {
      fs.writeFileSync(p.log, `${fs.readFileSync(p.log, 'utf8').trimEnd()}\n${logLine}\n`, 'utf8');
      changedPaths.push('wiki/log.md');
    }

    if (commit) {
      gitCommit = git.commitPaths(
        workDir,
        changedPaths,
        `sync: 同步 ${synced.length} 篇外部文档 (${synced.map((d) => d.doc_id).slice(0, 3).join(', ')})`,
      );
      const batchId = `batch-${nowStamp()}-sync`;
      batchRecord = {
        batch_id: batchId,
        kind: 'sync',
        applied_at: now,
        reviewer: 'connector:sync',
        candidate_ids: [],
        changed_pages: [],
        synced_docs: synced.map((d) => ({ doc_id: d.doc_id, version: d.version, origin: d.origin })),
        changed_files: changedPaths,
        commit: gitCommit,
        gate: { total: synced.length, passed: synced.length, failed: errors.length },
        regression: null,
        rolled_back: null,
      };
      writeJson(path.join(p.batches, `${batchId}.json`), batchRecord);
    }

    appendEvent(workDir, {
      type: 'external_sync',
      synced: synced.length,
      skipped: skipped.length,
      errors: errors.length,
      doc_ids: synced.map((d) => d.doc_id),
      commit: gitCommit,
    });
  }

  return {
    status: dryRun ? 'dry-run' : 'synced',
    synced,
    skipped,
    errors,
    commit: gitCommit,
    batch: batchRecord,
  };
}
