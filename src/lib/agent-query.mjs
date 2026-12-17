/**
 * 企业级混合问答引擎（v0.8.0）
 * 在 v0.7.0 确定性混合检索（BM25 + 别名 + 链接扩展）的基础上：
 *   1. 读取企业级生效策略（含外接指引覆盖的 coverage_threshold 与 allow_llm_body_synthesis）
 *   2. 当 LLM 可用且策略允许时，基于 Top-K 召回页面与活跃事实账本（Claims）进行严格溯源合成
 *   3. 对 LLM 输出执行确定性引用校验（引用的 page_id 必须属于召回集合），防止无源幻觉；
 *      若校验失败或 LLM 不可用，自动无缝降级为 v0.7 抽取式回答，保证生产可用性。
 */
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, query as baseQuery } from './query.mjs';
import { loadEffectiveEnterprisePolicy } from './guideline-policy.mjs';
import { createLlmClient } from './llm-provider.mjs';

export async function agentQuery(workDir, question, options = {}) {
  const {
    k = 3,
    useLlm = true,
    llmClient = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
  } = options;

  const store = options.store ?? loadStore(workDir);
  const glossary = options.glossary ?? loadGlossary(workDir);
  const index = options.index ?? buildSearchIndex(store);
  const effective = loadEffectiveEnterprisePolicy(workDir);

  const baseResult = baseQuery(store, glossary, index, question, {
    k,
    policyConfig: effective.config,
  });

  const synthesisAllowed = useLlm && (
    effective.agent?.llm_query_synthesis !== false
    || effective.rule_overrides?.allow_llm_body_synthesis === true
  );

  if (!synthesisAllowed || baseResult.coverage_gap || baseResult.pages.length === 0) {
    return {
      ...baseResult,
      mode: 'extractive',
      governance_mode: effective.governance_mode,
      llm_used: false,
      fallback_reason: !synthesisAllowed
        ? 'policy_disabled'
        : (baseResult.coverage_gap ? 'coverage_gap' : 'no_pages'),
    };
  }

  const client = llmClient ?? createLlmClient({ env, fetchImpl });
  if (!client.available) {
    return {
      ...baseResult,
      mode: 'extractive',
      governance_mode: effective.governance_mode,
      llm_used: false,
      fallback_reason: 'llm_unavailable',
    };
  }

  const allowedPageIds = new Set(baseResult.pages.map((p) => p.id));
  const contextBlocks = baseResult.pages.map((hit) => {
    const page = store.get(hit.id);
    return [
      `[页面 ID: ${hit.id} | 标题: ${page?.title ?? hit.title} | 证据覆盖: ${(hit.evidence_score * 100).toFixed(0)}%]`,
      String(page?.body ?? '').slice(0, 2400),
    ].join('\n');
  }).join('\n\n---\n\n');

  const claimsBlock = baseResult.claims.length
    ? `\n\n已核验事实账本：\n${baseResult.claims.map((c) => `- [${c.state}] ${c.key}=${c.value} (scope:${c.scope})`).join('\n')}`
    : '';

  const system = [
    '你是企业知识库严谨问答智能体。只能依据给定知识库页面和事实账本回答，禁止编造。',
    '输出严格 JSON：{"answer":"中文精炼准确回答","cited_page_ids":["page_id"],"confidence":0.85,"follow_up_gap":null}',
    '要求：cited_page_ids 必须全部来自给定页面 ID；若发现知识库信息冲突或缺失，请在 follow_up_gap 中用一句话说明缺口，否则为 null。',
  ].join('\n');

  try {
    const res = await client.chatJson({
      system,
      user: `用户问题：${question}\n\n召回页面：\n${contextBlocks}${claimsBlock}`,
      temperature: 0,
    });
    const data = res.data ?? {};
    const answerText = String(data.answer ?? '').trim();
    const citedIds = Array.isArray(data.cited_page_ids)
      ? data.cited_page_ids.map((id) => String(id).trim()).filter((id) => allowedPageIds.has(id))
      : [];

    // 确定性防幻觉门禁：必须给出非空回答且至少命中 1 个真实召回页面
    if (!answerText || citedIds.length === 0) {
      return {
        ...baseResult,
        mode: 'extractive',
        governance_mode: effective.governance_mode,
        llm_used: true,
        fallback_reason: 'llm_ungrounded_citation',
      };
    }

    const enrichedCitations = citedIds.map((pageId) => {
      const page = store.get(pageId);
      const sourceDocIds = [...new Set((page?.sources ?? []).map((s) => s.doc_id))];
      return {
        page_id: pageId,
        page_title: page?.title ?? pageId,
        section: 'LLM 溯源合成',
        source_doc_ids: sourceDocIds,
        claim_ids: baseResult.claims.map((c) => c.claim_id),
      };
    });

    const llmConfidence = typeof data.confidence === 'number' && Number.isFinite(data.confidence)
      ? Math.max(0, Math.min(1, data.confidence))
      : baseResult.confidence;

    return {
      ...baseResult,
      answer: answerText,
      extractive_answer: baseResult.answer,
      citations: enrichedCitations,
      confidence: Number((0.5 * baseResult.confidence + 0.5 * llmConfidence).toFixed(3)),
      follow_up_gap: data.follow_up_gap ? String(data.follow_up_gap).trim() : null,
      mode: 'hybrid_llm',
      governance_mode: effective.governance_mode,
      llm_used: true,
      llm_provider: res.provider,
      llm_model: res.model,
    };
  } catch (error) {
    return {
      ...baseResult,
      mode: 'extractive',
      governance_mode: effective.governance_mode,
      llm_used: false,
      fallback_reason: `llm_error:${error.message}`,
    };
  }
}
