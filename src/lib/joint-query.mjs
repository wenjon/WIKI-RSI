/**
 * v0.9 联合知识库查询（7.x）：远程 RAG 召回 + 本地 SAG 检索
 *
 * 本地侧完全复用 agent-query.mjs 的 agentQuery（useLlm=false 时为纯本地抽取式回答）；
 * 远程侧在 RAG 配置可用时通过连接器召回。远程不可用（未配置接口、连接器不支持、
 * 调用失败或没有返回结果）时降级为只用本地结果，并在回答里明确说明
 * “本次只有本库结果”，同时返回 degraded=true 与 fallback_reason。
 *
 * 两侧引用统一成同一结构：来源（remote/local）、标题、链接、页面 ID、文档 ID、摘要。
 * 引用先按相关度排序，再去重并截断到最多 8 条。
 *
 * 查询日志固定写入 `.work/state/joint-queries.jsonl`，且严格脱敏：
 * 只记录时间、问题哈希（SHA-256）、问题长度、两侧引用计数、是否降级、
 * 降级原因与引用来源标签，绝不写入原始问题文本。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workPaths } from './state.mjs';
import { agentQuery } from './agent-query.mjs';
import { loadStore } from './store.mjs';
import { loadRagConfig, createRagApiConnector } from './rag-connector.mjs';

const MAX_CITATIONS = 8;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function cleanSnippet(text, max = 160) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function pageSnippet(store, pageId) {
  const page = store?.get?.(pageId);
  if (!page) return null;
  return cleanSnippet(String(page.body ?? '').replace(/^#.*$/gm, ''), 160);
}

/**
 * 远程侧连接器选择：优先使用调用方注入（便于测试），否则按 RAG 配置构造 HTTP 连接器。
 */
function resolveRemoteConnector(workDir, injected) {
  if (injected && (typeof injected.search === 'function' || typeof injected.recall === 'function')) {
    return injected;
  }
  const config = loadRagConfig(workDir);
  if (!config.api?.endpoint || config.api.enabled === false) return null;
  return createRagApiConnector(workDir);
}

function remoteAvailable(connector) {
  if (!connector) return false;
  if (typeof connector.supports === 'function' && connector.supports() === false) return false;
  return typeof connector.search === 'function' || typeof connector.recall === 'function';
}

function normalizeRemoteResults(raw) {
  const list = Array.isArray(raw) ? raw
    : (Array.isArray(raw?.results) ? raw.results
      : (Array.isArray(raw?.items) ? raw.items : []));
  return list.map((item) => ({
    title: String(item?.title ?? item?.page_title ?? item?.url ?? '远程知识库内容').trim(),
    url: item?.url ? String(item.url) : null,
    page_id: item?.page_id ? String(item.page_id) : null,
    doc_id: item?.doc_id ? String(item.doc_id) : null,
    snippet: cleanSnippet(item?.snippet ?? item?.content ?? item?.body ?? ''),
    score: typeof item?.score === 'number' && Number.isFinite(item.score) ? item.score : 0.5,
  }));
}

function buildLocalCitations(localResult, store) {
  const pages = Array.isArray(localResult?.pages) ? localResult.pages : [];
  const evidenceById = new Map(pages.map((page) => [page.id, Number(page.evidence_score ?? 0)]));
  const citations = localResult?.citations ?? [];
  const seen = new Set();
  const output = [];
  for (const citation of citations) {
    const pageId = String(citation?.page_id ?? '').trim();
    if (!pageId || seen.has(pageId)) continue;
    seen.add(pageId);
    output.push({
      source: 'local',
      title: String(citation?.page_title ?? pageId),
      url: null,
      page_id: pageId,
      doc_id: citation?.source_doc_ids?.[0] ?? null,
      snippet: pageSnippet(store, pageId),
      score: evidenceById.get(pageId) ?? Number(localResult?.confidence ?? 0.5),
    });
  }
  return output;
}

function buildRemoteCitations(remoteResults) {
  const seen = new Set();
  const output = [];
  for (const item of remoteResults) {
    const key = item.url ?? item.doc_id ?? item.page_id ?? item.title;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push({
      source: 'remote',
      title: item.title,
      url: item.url,
      page_id: item.page_id,
      doc_id: item.doc_id,
      snippet: item.snippet || null,
      score: item.score,
    });
  }
  return output;
}

function finalizeCitations(localCitations, remoteCitations) {
  const merged = [...localCitations, ...remoteCitations]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CITATIONS);
  return merged.map(({ score, ...rest }) => rest);
}

/**
 * 记录一次联合查询日志（脱敏）。
 * 传入记录里的原始 question 只用于现场计算哈希与长度，不会落盘。
 */
export function logJointQuery(workDir, record = {}) {
  const p = workPaths(workDir);
  const question = typeof record?.question === 'string' ? record.question : null;
  const citations = Array.isArray(record?.citations) ? record.citations : [];
  const counts = record?.counts ?? {};
  const entry = {
    at: toIso(record?.at ?? new Date()),
    question_hash: record?.question_hash ? String(record.question_hash) : (question ? sha256(question) : null),
    question_length: Number.isFinite(Number(record?.question_length))
      ? Number(record.question_length)
      : (question ? question.length : 0),
    counts: {
      remote: Number(counts.remote ?? 0),
      local: Number(counts.local ?? 0),
    },
    degraded: Boolean(record?.degraded),
    fallback_reason: record?.fallback_reason ? String(record.fallback_reason) : null,
    citation_sources: Array.isArray(record?.citation_sources)
      ? record.citation_sources.map((item) => String(item)).slice(0, MAX_CITATIONS)
      : citations.map((item) => String(item?.source ?? 'unknown')).slice(0, MAX_CITATIONS),
  };
  fs.mkdirSync(path.dirname(p.jointQueries), { recursive: true });
  fs.appendFileSync(p.jointQueries, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

/** 读取联合查询日志；文件缺失或单行损坏时安全跳过。 */
export function readJointQueries(workDir) {
  const file = workPaths(workDir).jointQueries;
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

/**
 * 联合查询：本地结果 +（可用时）远程召回结果。
 * 第三个参数是查询选项；为兼容旧调用，第四个参数会被合并进来
 * （这样 options.remoteConnector 放在第三或第四个参数都能生效）。
 */
export async function jointQuery(workDir, question, options = {}, extra = {}) {
  const merged = { ...(options ?? {}), ...(extra ?? {}) };
  const {
    useLlm = true,
    now = new Date(),
    remoteConnector = null,
    k = 3,
    llmClient = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
    store = null,
  } = merged;
  const at = toIso(now);
  const atDate = new Date(at);

  const localResult = await agentQuery(workDir, question, {
    useLlm,
    k,
    ...(llmClient ? { llmClient } : {}),
    ...(env ? { env } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(store ? { store } : {}),
  });
  const localStore = store ?? loadStore(workDir);
  const localCitations = buildLocalCitations(localResult, localStore);

  let remoteCitations = [];
  let degraded = false;
  let fallbackReason = null;
  const connector = resolveRemoteConnector(workDir, remoteConnector);

  if (!remoteAvailable(connector)) {
    degraded = true;
    fallbackReason = 'remote_unavailable';
  } else {
    try {
      const recall = typeof connector.search === 'function' ? connector.search : connector.recall;
      const rawResults = await recall.call(connector, { question, query: question, k: MAX_CITATIONS });
      remoteCitations = buildRemoteCitations(normalizeRemoteResults(rawResults));
      if (remoteCitations.length === 0) {
        degraded = true;
        fallbackReason = 'remote_empty';
      }
    } catch (error) {
      remoteCitations = [];
      degraded = true;
      fallbackReason = `remote_error:${error?.message ?? 'unknown'}`;
    }
  }

  const citations = finalizeCitations(localCitations, remoteCitations);
  const counts = {
    remote: citations.filter((item) => item.source === 'remote').length,
    local: citations.filter((item) => item.source === 'local').length,
  };

  const localAnswer = String(localResult?.answer ?? '').trim();
  const remoteSnippets = citations
    .filter((item) => item.source === 'remote' && item.snippet)
    .map((item) => item.snippet);
  let answer = localAnswer;
  if (remoteSnippets.length > 0) {
    answer = `${localAnswer}${localAnswer ? '\n\n' : ''}远程知识库补充：${remoteSnippets.join('；')}。`;
  }
  if (degraded) {
    answer = `${answer}${answer ? ' ' : ''}（本次只有本库结果，远程知识库暂未接入。）`;
  }

  const result = {
    question,
    answer,
    citations,
    degraded,
    fallback_reason: fallbackReason,
    counts,
  };

  // 每次联合查询都自动记录脱敏日志。
  logJointQuery(workDir, {
    at: atDate,
    question,
    counts,
    degraded,
    fallback_reason: fallbackReason,
    citations,
  });

  return result;
}
