import fs from 'node:fs';
import path from 'node:path';
import { Bm25Index } from './bm25.mjs';
import { tokenize, uniqueTokens, normalizeKey } from './tokenize.mjs';
import { getSection } from './frontmatter.mjs';
import { workPaths } from './state.mjs';
import { loadClaims } from './claims.mjs';
import { loadActivePolicyConfig } from './policy-config.mjs';

export function buildSearchIndex(store) {
  const index = new Bm25Index();
  for (const page of store.contentPages) {
    const conclusion = getSection(page.body, '核心结论');
    index.addDoc(page.id, {
      title: page.title,
      aliases: page.aliases,
      tags: page.tags,
      summary: conclusion.split('\n')[0] ?? '',
      body: page.body,
    });
  }
  index.finalize();
  return index;
}

function idfWeightedCoverage(queryTokens, docTokens, index) {
  const unique = [...new Set(queryTokens)];
  let total = 0;
  let matched = 0;
  for (const token of unique) {
    const weight = index.idf(token) > 0 ? index.idf(token) : 0.01;
    total += weight;
    if (docTokens.has(token)) matched += weight;
  }
  if (!total) return 0;
  return Math.min(1, matched / total);
}

/** 读取 index.md 的条目并做轻量路由（仅作为 trace 与召回补充）。 */
export function routeIndex(store, query) {
  const p = workPaths(store.workDir);
  if (!fs.existsSync(p.indexPath)) return [];
  const queryTokens = new Set(tokenize(query));
  const lines = fs.readFileSync(p.indexPath, 'utf8').split('\n');
  const hits = [];
  for (const line of lines) {
    const m = line.match(/^\s*-\s*\[\[([^\]]+)\]\]\s*(.*)$/);
    if (!m) continue;
    const id = m[1].trim();
    const title = (m[2].split('：')[0] ?? '').trim();
    const overlap = uniqueTokens(`${id} ${title}`).filter((t) => queryTokens.has(t));
    if (overlap.length) hits.push({ page_id: id, title, overlap });
  }
  return hits;
}

function splitSentences(text) {
  return text
    .replace(/\r/g, '')
    .split(/[。；;\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8);
}

function extractAnswer(page, queryTokens) {
  const conclusion = getSection(page.body, '核心结论');
  const evidence = getSection(page.body, '证据与适用条件');
  const sentences = [...splitSentences(conclusion), ...splitSentences(evidence)];
  if (!sentences.length) {
    return { answer: page.title, sentences: [] };
  }
  const scored = sentences.map((sentence, i) => {
    const tokens = uniqueTokens(sentence);
    let hits = 0;
    for (const t of tokens) if (queryTokens.includes(t)) hits++;
    return { sentence, score: hits / (tokens.length || 1) + (i < 3 ? 0.05 : 0), index: i };
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const picked = scored.slice(0, 3).sort((a, b) => a.index - b.index).map((s) => s.sentence);
  return { answer: `${picked.join('；')}。`, sentences: picked };
}

function ledgerClaimsFor(store) {
  try {
    return loadClaims(store.workDir).claims ?? [];
  } catch {
    return [];
  }
}

function claimSummary(claim) {
  return {
    claim_id: claim.claim_id,
    key: claim.key,
    value: claim.value,
    scope: claim.scope,
    state: claim.state,
    sources: (claim.sources ?? []).map((s) => ({
      doc_id: s.doc_id,
      version: s.version,
      locator: s.locator,
      effective: s.effective,
    })),
  };
}

/**
 * 查询：向量无关的混合检索（BM25 + 别名精确命中 + 链接扩展 + 索引路由）。
 */
export function query(store, glossary, searchIndex, question, options = {}) {
  const { k = 3 } = options;
  const policyConfig = options.policyConfig ?? loadActivePolicyConfig(store.workDir);
  const coverageThreshold = typeof options.coverageThreshold === 'number'
    ? options.coverageThreshold
    : policyConfig.query.coverage_threshold;
  const queryTokens = tokenize(question);
  const trace = { index_route: [], expanded: [], alias_boost: [] };
  if (!queryTokens.length) {
    return {
      query: question, answer: '问题中没有可检索的关键词。', citations: [], claims: [],
      pages: [], confidence: 0, coverage_gap: true, coverage_reason: 'empty_query', trace,
    };
  }

  const candidates = new Map();
  const addCandidate = (id, score) => {
    if (!store.get(id)) return;
    candidates.set(id, Math.max(candidates.get(id) ?? 0, score));
  };
  for (const hit of searchIndex.search(queryTokens, 8)) addCandidate(hit.id, hit.score);

  for (const route of routeIndex(store, question)) {
    addCandidate(route.page_id, (candidates.get(route.page_id) ?? 0) + 1.5);
    trace.index_route.push(route.page_id);
  }

  const baseTop = [...candidates.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  for (const [id, score] of baseTop) {
    const page = store.get(id);
    for (const link of page.links) {
      if (link.page_id) addCandidate(link.page_id, score * 0.45);
    }
    for (const from of store.backlinks.get(id) ?? []) addCandidate(from, score * 0.3);
  }

  const normalizedQuery = normalizeKey(question);
  for (const page of store.contentPages) {
    for (const name of [page.title, ...page.aliases]) {
      const key = normalizeKey(name);
      if (key.length >= 2 && normalizedQuery.includes(key)) {
        addCandidate(page.id, (candidates.get(page.id) ?? 0) + 2);
        trace.alias_boost.push(page.id);
        break;
      }
    }
  }

  const ranked = [...candidates.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const pages = [];
  for (const { id, score } of ranked) {
    const page = store.get(id);
    const docTokens = searchIndex.tokensOf(id);
    const evidence = idfWeightedCoverage(queryTokens, docTokens, searchIndex);
    pages.push({ id, title: page.title, score, evidence_score: evidence });
  }

  const top = pages[0] ?? null;
  const evidenceScore = top?.evidence_score ?? 0;
  // 默认 0.15 为 v0.1 标定阈值，现由版本化策略包提供并受宪法边界约束。
  const coverageGap = !top || evidenceScore < coverageThreshold;

  if (coverageGap) {
    return {
      query: question,
      answer: top
        ? `当前知识库没有足够证据回答该问题（最高证据覆盖 ${(evidenceScore * 100).toFixed(0)}%）。`
        : '当前知识库没有相关页面。',
      citations: [],
      claims: [],
      pages: pages.slice(0, k),
      confidence: Number((evidenceScore * 0.7).toFixed(3)),
      evidence_score: Number(evidenceScore.toFixed(3)),
      coverage_gap: true,
      coverage_reason: top ? 'low_evidence' : 'no_page',
      trace,
    };
  }

  const topPage = store.get(top.id);
  const { answer, sentences } = extractAnswer(topPage, queryTokens);
  const sourceDocs = [...new Set(topPage.sources.map((s) => s.doc_id))];
  const ledgerClaims = ledgerClaimsFor(store)
    .filter((c) => c.entity === topPage.id && (c.state === 'active' || c.state === 'disputed'));
  const citation = {
    page_id: top.id,
    page_title: topPage.title,
    section: '核心结论/证据与适用条件',
    source_doc_ids: sourceDocs,
    claim_ids: ledgerClaims.map((c) => c.claim_id),
  };
  const citations = sourceDocs.length ? [citation] : [{ ...citation, source_doc_ids: [] }];

  // 引用覆盖率：答案中的 token 能否在引用页/来源文档中找到。
  const evidenceText = `${topPage.body}\n${sourceDocs.map((id) => glossary.rawTexts.get(id) ?? '').join('\n')}`;
  const evidenceTokens = new Set(tokenize(evidenceText));
  const answerTokens = uniqueTokens(sentences.join('；'));
  const attribution = answerTokens.length
    ? answerTokens.filter((t) => evidenceTokens.has(t)).length / answerTokens.length
    : 0;
  const confidence = 0.6 * evidenceScore + 0.4 * attribution;

  return {
    query: question,
    answer,
    citations,
    claims: ledgerClaims.map(claimSummary),
    pages: pages.slice(0, k),
    confidence: Number(confidence.toFixed(3)),
    evidence_score: Number(evidenceScore.toFixed(3)),
    attribution_coverage: Number(attribution.toFixed(3)),
    coverage_gap: false,
    coverage_reason: null,
    trace,
  };
}

export function evaluateQueries(store, glossary, searchIndex, queries) {
  const results = queries.map((q) => {
    const result = query(store, glossary, searchIndex, q.query);
    const topIds = result.pages.map((p) => p.id).slice(0, 3);
    const hit = q.expected_pages.some((id) => topIds.includes(id));
    return {
      query_id: q.query_id,
      query: q.query,
      expected_pages: q.expected_pages,
      hit,
      top3: topIds,
      answer: result.answer,
      citations: result.citations,
      evidence_score: result.evidence_score ?? 0,
      confidence: result.confidence,
      coverage_gap: result.coverage_gap,
      coverage_reason: result.coverage_reason,
    };
  });
  const hits = results.filter((r) => r.hit).length;
  const answered = results.filter((r) => !r.coverage_gap).length;
  const answeredWithSource = results.filter((r) => !r.coverage_gap && r.citations.some((c) => c.source_doc_ids?.length)).length;
  return {
    results,
    totals: {
      queries: results.length,
      hits,
      hit_rate: results.length ? Number((hits / results.length).toFixed(3)) : 0,
      answered,
      answered_with_source: answeredWithSource,
      citation_coverage: answered ? Number((answeredWithSource / answered).toFixed(3)) : 0,
      coverage_gaps: results.filter((r) => r.coverage_gap).length,
    },
  };
}

/**
 * v1.0 B1：带空间目录契约的查询入口。
 * 动态导入 spaces-directory，避免 `spaces-directory → query` 的静态加载环；
 * mode=single 时内部直接返回 query() 的原对象（逐字段一致，不添加空间元信息）。
 */
export async function queryWithSpaces(workDir, question, options = {}) {
  const { queryWithSpaces: runDirectoryQuery } = await import('./spaces-directory.mjs');
  return runDirectoryQuery(workDir, question, options);
}
