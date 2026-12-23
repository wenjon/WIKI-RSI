/**
 * 企业级自递归知识库智能体核心闭环引擎（v0.8.0）
 *
 * 将外部同步、外接在线指引策略更新、事实抽取入账、规则+LLM语义缺口检测、
 * 受控自动审批与沙箱回归应用、结构视图重建、以及动态挑战集沉淀串成可预算控制、
 * 可早停收敛、全链路 Git 审计回滚的多轮自递归闭环：
 *
 *   Cycle k:
 *     1. External Sync（IMA / URL / Local 增量同步）
 *     2. Online Guideline Policy Update（外接指引动态更新策略并显式记录打破的规则）
 *     3. Fact Ingest（规则/LLM 事实抽取 + 确定性溯源校验 + Claim 账本投影）
 *     4. Rule + Semantic Detect（6 类确定性检测器 + LLM 语义盲区/交互复盘检测）
 *     5. Governed Review & Regression Apply（按生效企业策略审核、沙箱回归预检、写入与 Git 提交）
 *     6. Structure Rebuild & Dynamic Challenge Eval（派生视图重建 + 动态挑战集沉淀 + 收敛判定）
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureWork, workPaths, readJson, writeJson, appendEvent, nowStamp, todayISO,
} from './state.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, evaluateQueries } from './query.mjs';
import { loadQueries } from './metrics.mjs';
import { detectAll } from './detectors.mjs';
import { buildCandidates, readCandidates } from './candidates.mjs';
import { gateCandidates } from './gates.mjs';
import { recordReview } from './review.mjs';
import { applyWithRegressionGate } from './regression.mjs';
import { ingestAll } from './ingest.mjs';
import { buildStructureViews } from './structure.mjs';
import { readInteractions, readLiveGaps } from './interactions.mjs';
import { syncExternalSources } from './connectors.mjs';
import { applyOnlineGuideline, loadEffectiveEnterprisePolicy } from './guideline-policy.mjs';
import { createLlmClient } from './llm-provider.mjs';
import { notifyAutoUpdated } from './notify.mjs';
import { recordUsage, usageEnabled } from './usage-events.mjs';

function appendAgentRun(workDir, record) {
  const file = workPaths(workDir).agentRuns;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

export function readAgentRuns(workDir) {
  const file = workPaths(workDir).agentRuns;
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
 * 动态挑战集沉淀（v0.8.0）：
 * 将实时交互中的低置信度查询与 LLM 语义复盘发现的盲区问题沉淀至 .work/eval/challenge-queries.json，
 * 打破冻结 24 题沙箱的天花板，形成持续演化的动态评测集。
 */
export function updateChallengeQueries(workDir, extraQueries = [], { now = new Date().toISOString() } = {}) {
  const file = workPaths(workDir).challengeQueries;
  const existing = readJson(file, { version: 1, updated_at: null, queries: [] });
  const byQuery = new Map((existing.queries ?? []).map((item) => [item.query, item]));
  let added = 0;

  const liveGaps = readLiveGaps(workDir);
  for (const gap of liveGaps) {
    const q = String(gap.query ?? '').trim();
    if (!q || byQuery.has(q)) continue;
    byQuery.set(q, {
      challenge_id: `CH-${String(byQuery.size + 1).padStart(3, '0')}`,
      query: q,
      source: 'live_interaction_gap',
      evidence_score: gap.evidence_score ?? 0,
      created_at: now,
    });
    added += 1;
  }

  for (const item of extraQueries) {
    const q = String(item?.query ?? item ?? '').trim();
    if (!q || byQuery.has(q)) continue;
    byQuery.set(q, {
      challenge_id: `CH-${String(byQuery.size + 1).padStart(3, '0')}`,
      query: q,
      source: item?.source ?? 'semantic_reflect',
      note: item?.note ?? null,
      created_at: now,
    });
    added += 1;
  }

  const next = {
    version: 1,
    updated_at: now,
    queries: [...byQuery.values()],
  };
  writeJson(file, next);
  return { total: next.queries.length, added, file };
}

/**
 * LLM 语义审校与自反思：
 * 基于当前 Wiki 页面摘要、残差缺口与近期交互日志，识别规则检测器看不到的隐性语义缺口和挑战问题。
 */
async function runSemanticReflection({ store, interactions, gaps, llmClient }) {
  if (!llmClient || !llmClient.available) {
    return { semantic_gaps: [], challenge_queries: [], llm_used: false };
  }
  const pageSummaries = store.contentPages.slice(0, 12).map((p) => (
    `- ${p.id}（${p.title}，status=${p.status}，updated=${p.updated_at}）：${String(p.body).replace(/\s+/g, ' ').slice(0, 180)}`
  )).join('\n');
  const recentLowConfidence = interactions
    .filter((i) => i.type !== 'note' && i.result?.coverage_gap)
    .slice(-8)
    .map((i) => `- 问题：${i.text}（证据分：${i.result?.evidence_score ?? 0}）`)
    .join('\n');

  const system = [
    '你是企业知识库自递归审校智能体。请分析当前知识库页面摘要和低置信度用户提问，输出严格 JSON：',
    '{"semantic_gaps":[{"page_id":"已有页面id","summary":"发现的隐性语义缺口或过时风险","suggested_note":"建议追加的核查备注（至少10字）"}],"challenge_queries":["用于检验知识库盲区的新评测问题"]}',
    '若没有明确发现，返回空数组。不要编造不存在的 page_id。',
  ].join('\n');

  try {
    const res = await llmClient.chatJson({
      system,
      user: `现有页面：\n${pageSummaries}\n\n规则已发现缺口数：${gaps.length}\n\n近期低置信度提问：\n${recentLowConfidence || '无'}`,
      temperature: 0,
    });
    const validIds = new Set(store.contentPages.map((p) => p.id));
    const semanticGaps = (Array.isArray(res.data?.semantic_gaps) ? res.data.semantic_gaps : [])
      .filter((item) => item && validIds.has(item.page_id) && String(item.suggested_note ?? '').trim().length >= 8)
      .slice(0, 5);
    const challengeQueries = (Array.isArray(res.data?.challenge_queries) ? res.data.challenge_queries : [])
      .map((q) => ({ query: String(q ?? '').trim(), source: 'llm_semantic_reflect' }))
      .filter((item) => item.query.length >= 4)
      .slice(0, 5);
    return { semantic_gaps: semanticGaps, challenge_queries: challengeQueries, llm_used: true };
  } catch (error) {
    return { semantic_gaps: [], challenge_queries: [], llm_used: false, error: error.message };
  }
}

function nextCandidateIndex(existing) {
  let max = 0;
  for (const c of existing) {
    const m = String(c.candidate_id ?? '').match(/cand-(\d+)/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/**
 * 企业级策略感知的自动审核：
 * - 默认遵守 v0.7 规则（高风险必须人工）；
 * - 若外接在线指引显式开启 `high_risk_auto_with_guideline: true`，
 *   则允许对门禁通过且置信度 >= high_risk_auto_threshold（默认 0.92）的高风险项自动审批并留痕。
 */
function enterpriseAutoReview(workDir, candidates, effectivePolicy) {
  const reviewCfg = effectivePolicy.config.review;
  const allowHighRiskAuto = effectivePolicy.rule_overrides?.high_risk_auto_with_guideline === true;
  const highRiskThreshold = effectivePolicy.agent?.high_risk_auto_threshold ?? 0.92;
  const decisions = [];

  for (const cand of candidates) {
    if (cand.status !== 'pending') continue;
    if (!cand.gate?.passed) {
      if (reviewCfg.reject_gate_failed) {
        decisions.push(recordReview(workDir, cand.candidate_id, {
          verdict: 'reject',
          reason: 'gate_failed',
          reviewer: 'agent:auto',
        }));
      }
      continue;
    }
    if (cand.risk === 'high') {
      if (allowHighRiskAuto && cand.confidence >= highRiskThreshold) {
        decisions.push(recordReview(workDir, cand.candidate_id, {
          verdict: 'approve',
          reason: '外接指引授权高风险自动审批',
          reviewer: 'agent:guideline-override',
        }));
      }
      continue;
    }
    if (reviewCfg.auto_risks.includes(cand.risk) && cand.confidence >= reviewCfg.auto_threshold) {
      decisions.push(recordReview(workDir, cand.candidate_id, {
        verdict: 'approve',
        reviewer: 'agent:auto',
      }));
    }
  }
  return decisions;
}

/**
 * 执行企业级自递归智能体多轮闭环。
 */
export async function runEnterpriseAgentLoop(workDir, options = {}) {
  const {
    cycles = null,
    sources = null,
    guideline = null, // { url, file, text, useLlm }
    extractor = 'rule',
    useLlm = false,
    llmClient = null,
    imaClient = null,
    fetchImpl = globalThis.fetch,
    dryRun = false,
    rebuildStructure = true,
    env = process.env,
    today = todayISO(),
  } = options;

  ensureWork(workDir, { reset: false });
  const p = workPaths(workDir);
  const startedAt = new Date().toISOString();
  const runId = `agent-${nowStamp()}`;

  const initialPolicy = loadEffectiveEnterprisePolicy(workDir);
  const maxCycles = Math.max(1, Number(cycles ?? initialPolicy.agent?.max_cycles ?? 2));
  const maxLlmCalls = Math.max(1, Number(options.maxLlmCalls ?? initialPolicy.agent?.max_llm_calls ?? 30));
  const client = llmClient ?? (useLlm ? createLlmClient({ env, fetchImpl, maxCalls: maxLlmCalls }) : null);

  const cycleLogs = [];
  let stopReason = 'max_cycles_reached';

  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    const cycleNow = new Date().toISOString();
    const log = {
      cycle,
      started_at: cycleNow,
      sync: null,
      guideline: null,
      ingest: null,
      detect: null,
      review: null,
      apply: null,
      structure: null,
      challenge_eval: null,
      metrics: null,
    };

    // 1. 外部源同步（仅在第 1 轮或有外部配置时执行，避免重复拉取无变化源）
    if (Array.isArray(sources) && sources.length > 0) {
      log.sync = await syncExternalSources(workDir, {
        sources,
        dryRun,
        today,
        now: cycleNow,
        fetchImpl,
        imaClient,
      });
    }

    // 2. 外接在线指引动态更新策略
    if (guideline && (guideline.url || guideline.file || guideline.text)) {
      log.guideline = await applyOnlineGuideline(workDir, {
        ...guideline,
        useLlm: guideline.useLlm ?? Boolean(client?.available),
        llmClient: client,
        dryRun,
        now: cycleNow,
        env,
        fetchImpl,
      });
    }

    const effectivePolicy = loadEffectiveEnterprisePolicy(workDir);

    // 3. 事实抽取与账本投影
    const resolvedExtractor = extractor === 'llm' && !client?.available ? 'rule' : extractor;
    log.ingest = await ingestAll(workDir, {
      extractor: resolvedExtractor,
      dryRun,
      today,
      now: cycleNow,
      env,
      fetchImpl,
    });

    // 4. 规则检测 + LLM 语义自反思
    const store = loadStore(workDir);
    const glossary = loadGlossary(workDir);
    const search = buildSearchIndex(store);
    const evalQueries = loadQueries(workDir);
    const queryEval = evaluateQueries(store, glossary, search, evalQueries);
    const ruleGaps = detectAll(store, glossary, queryEval);
    const interactions = readInteractions(workDir);

    const semantic = effectivePolicy.agent?.semantic_detect_enabled !== false && client?.available
      ? await runSemanticReflection({ store, interactions, gaps: ruleGaps, llmClient: client })
      : { semantic_gaps: [], challenge_queries: [], llm_used: false };

    const existingCandidates = readCandidates(workDir);
    const existingGapIds = new Set(existingCandidates.map((c) => c.gap_id));
    const freshGaps = ruleGaps.filter((g) => !existingGapIds.has(g.gap_id));
    const newCandidates = buildCandidates(freshGaps, store, glossary);

    // 将 LLM 语义发现的隐性缺口转为受限 APPEND_SECTION 候选（依然走确定性门禁）
    let nextNum = nextCandidateIndex(existingCandidates);
    for (const c of newCandidates) {
      c.candidate_id = `cand-${String(nextNum++).padStart(2, '0')}`;
    }
    for (const sg of semantic.semantic_gaps) {
      const gapId = `gap-sem-${sg.page_id}-${cycle}`;
      if (existingGapIds.has(gapId)) continue;
      newCandidates.push({
        candidate_id: `cand-${String(nextNum++).padStart(2, '0')}`,
        gap_id: gapId,
        gap_type: 'semantic_gap',
        page_id: sg.page_id,
        operation: 'APPEND_SECTION',
        risk: 'low',
        confidence: 0.82,
        proposed_value: {
          heading: '## 智能体语义审校备注',
          content: `${sg.summary}：${sg.suggested_note}`,
        },
        evidence: { source: 'llm_semantic_reflect' },
        status: 'pending',
      });
    }

    const gates = gateCandidates(newCandidates, { store, glossary });
    for (let i = 0; i < newCandidates.length; i++) {
      newCandidates[i].gate = gates[i];
      newCandidates[i].status = 'pending';
    }

    if (!dryRun && newCandidates.length > 0) {
      for (const c of newCandidates) {
        writeJson(path.join(p.staging, `${c.candidate_id}.json`), c);
      }
      const mergedCands = readCandidates(workDir);
      writeJson(path.join(p.state, 'candidates.json'), {
        generated_at: cycleNow,
        candidates: mergedCands,
      });
    }

    log.detect = {
      rule_gaps: ruleGaps.length,
      semantic_gaps: semantic.semantic_gaps.length,
      new_candidates: newCandidates.length,
      llm_used: semantic.llm_used,
    };

    // 5. 企业策略自动审核 + 沙箱回归预检应用
    if (!dryRun && effectivePolicy.agent?.auto_apply_enabled !== false) {
      const pendingCands = readCandidates(workDir).filter((c) => c.status === 'pending');
      const reviewDecisions = enterpriseAutoReview(workDir, pendingCands, effectivePolicy);
      log.review = {
        reviewed: reviewDecisions.length,
        approved: reviewDecisions.filter((d) => d.verdict === 'approve').length,
        rejected: reviewDecisions.filter((d) => d.verdict === 'reject').length,
      };

      const approvedCount = readCandidates(workDir).filter((c) => c.status === 'approved').length;
      if (approvedCount > 0) {
        try {
          const batch = applyWithRegressionGate(workDir, { reviewer: 'agent:loop' });
          log.apply = { status: 'applied', batch_id: batch.batch_id, commit: batch.commit, changed_pages: batch.changed_pages };
          // 5.2 自动更新后只告知：自动写入的更新通知系统用户，不要求逐条批准。
          try {
            const notice = notifyAutoUpdated(workDir, { now: cycleNow });
            log.auto_notified = notice.notified.length;
          } catch (error) {
            log.auto_notified = 0;
            log.auto_notify_error = error.message;
          }
        } catch (error) {
          log.apply = { status: 'blocked', code: error.code ?? null, error: error.message };
        }
      } else {
        log.apply = { status: 'noop', reason: 'no_approved_candidates' };
      }
    } else {
      log.review = { reviewed: 0, approved: 0, rejected: 0 };
      log.apply = { status: dryRun ? 'dry-run' : 'disabled' };
    }

    // 6. 重建派生结构视图 + 沉淀动态挑战集 + 复算指标
    if (!dryRun && rebuildStructure) {
      try {
        const structRes = buildStructureViews(workDir, { reviewer: 'agent:loop', now: cycleNow });
        log.structure = { status: structRes.status, changed: structRes.changed ?? false };
      } catch (error) {
        log.structure = { status: 'error', error: error.message };
      }
    }

    if (!dryRun && (effectivePolicy.rule_overrides?.allow_dynamic_eval_set !== false || semantic.challenge_queries.length > 0)) {
      log.challenge_eval = updateChallengeQueries(workDir, semantic.challenge_queries, { now: cycleNow });
    }

    const postStore = loadStore(workDir);
    const postGlossary = loadGlossary(workDir);
    const postIndex = buildSearchIndex(postStore);
    const postEval = evaluateQueries(postStore, postGlossary, postIndex, evalQueries);
    log.metrics = {
      query_hit_rate: postEval.totals.hit_rate,
      citation_coverage: postEval.totals.citation_coverage,
      coverage_gaps: postEval.totals.coverage_gaps,
      pages: postStore.contentPages.length,
    };
    log.ended_at = new Date().toISOString();
    cycleLogs.push(log);

    // 收敛/早停判定：若本轮无新同步、无新指引、无新入账、无新应用页面，则提前收敛
    const progressed = Boolean(
      (log.sync?.synced?.length ?? 0) > 0
      || log.guideline?.status === 'applied'
      || (log.ingest?.summary?.ingested ?? 0) > 0
      || log.apply?.status === 'applied',
    );
    if (effectivePolicy.agent?.stop_on_plateau !== false && !progressed) {
      stopReason = 'converged_plateau';
      break;
    }
  }

  const finalPolicy = loadEffectiveEnterprisePolicy(workDir);
  const summaryRecord = {
    run_id: runId,
    started_at: startedAt,
    ended_at: new Date().toISOString(),
    dry_run: dryRun,
    governance_mode: finalPolicy.governance_mode,
    broken_rules: finalPolicy.broken_rules,
    cycles_executed: cycleLogs.length,
    max_cycles: maxCycles,
    stop_reason: stopReason,
    llm_calls: client ? client.getCalls() : 0,
    cycles: cycleLogs,
  };

  if (!dryRun) {
    appendAgentRun(workDir, summaryRecord);
    appendEvent(workDir, {
      type: 'agent_loop',
      run_id: runId,
      cycles: cycleLogs.length,
      stop_reason: stopReason,
      governance_mode: finalPolicy.governance_mode,
      broken_rules: finalPolicy.broken_rules,
      llm_calls: summaryRecord.llm_calls,
    });
  }

  // v1.0 B1：智能体闭环出口埋点（默认关闭；关闭时零文件）。
  try {
    if (usageEnabled(workDir)) {
      const durationMs = Math.max(0, new Date(summaryRecord.ended_at).getTime() - new Date(startedAt).getTime());
      const toolSequence = cycleLogs.length > 0
        ? Object.keys(cycleLogs[0]).filter((key) => !['cycle', 'started_at', 'metrics'].includes(key))
        : [];
      recordUsage({
        event_type: 'agent_step',
        occurred_at: summaryRecord.ended_at,
        space_id: 'root',
        actor_key: 'agent-loop',
        role: null,
        channel: 'agent',
        agent_id: 'agent-loop',
        tool_sequence: toolSequence,
        duration_ms: durationMs,
        llm_ungrounded_citation: false,
        external_degraded: false,
      }, { workDir });
      recordUsage({
        event_type: 'task_outcome',
        occurred_at: summaryRecord.ended_at,
        space_id: 'root',
        actor_key: 'agent-loop',
        role: null,
        channel: 'agent',
        agent_id: 'agent-loop',
        success: true,
        status: 'success',
        duration_ms: durationMs,
        stop_reason: stopReason,
      }, { workDir });
    }
  } catch {
    // 埋点失败不影响闭环结果。
  }

  return summaryRecord;
}
