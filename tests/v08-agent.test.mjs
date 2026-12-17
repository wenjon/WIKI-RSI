import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWork, workPaths, readJson } from '../src/lib/state.mjs';
import { createLlmClient } from '../src/lib/llm-provider.mjs';
import { syncExternalSources } from '../src/lib/connectors.mjs';
import {
  applyOnlineGuideline,
  loadEffectiveEnterprisePolicy,
  parseGuidelineDeterministically,
} from '../src/lib/guideline-policy.mjs';
import { agentQuery } from '../src/lib/agent-query.mjs';
import { runEnterpriseAgentLoop, readAgentRuns } from '../src/lib/agent-loop.mjs';
import { rollbackBatch } from '../src/lib/pageops.mjs';

function makeTempWork(prefix = 'wiki-rsi-v08-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workDir = path.join(dir, 'work');
  ensureWork(workDir, { reset: true });
  return { dir, workDir };
}

test('v0.8 LLM 适配器：支持商业 OpenAI 兼容接口、本地 Ollama 与预算熔断', async () => {
  const noKey = createLlmClient({ env: {}, fetchImpl: async () => ({ ok: true }) });
  assert.equal(noKey.available, false);

  const openaiClient = createLlmClient({
    env: { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: 'https://mock.llm/v1', WIKI_LLM_MODEL: 'gpt-4o-mini' },
    maxCalls: 1,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://mock.llm/v1/chat/completions');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gpt-4o-mini');
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: '```json\n{"ok":true}\n```' } }] }),
      };
    },
  });
  assert.equal(openaiClient.available, true);
  const res = await openaiClient.chatJson({ system: 's', user: 'u' });
  assert.deepEqual(res.data, { ok: true });
  assert.equal(openaiClient.getCalls(), 1);
  await assert.rejects(() => openaiClient.chatJson({ system: 's', user: 'u2' }), /预算上限/);

  const ollamaClient = createLlmClient({
    env: { WIKI_LLM_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://127.0.0.1:11434', WIKI_LLM_MODEL: 'qwen2.5:14b' },
    fetchImpl: async (url) => {
      assert.equal(url, 'http://127.0.0.1:11434/api/chat');
      return {
        ok: true,
        json: async () => ({ message: { content: '{"provider":"ollama"}' } }),
      };
    },
  });
  assert.equal(ollamaClient.available, true);
  const oRes = await ollamaClient.chatJson({ user: 'hi' });
  assert.equal(oRes.data.provider, 'ollama');
});

test('v0.8 外部文档同步器：支持 URL 与 IMA 增量同步、去重及 Git 留痕', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-sync-');
  try {
    const mockFetch = async (url) => {
      if (url === 'https://docs.corp.test/battery-v2.md') {
        return {
          ok: true,
          headers: { get: () => 'text/markdown' },
          text: async () => '# 电池热失控预警规范\n\n预警响应时间：<= 3秒\n',
        };
      }
      throw new Error(`unexpected url ${url}`);
    };
    const mockIma = {
      getKnowledgeList: async () => ({
        data: { knowledge_list: [{ media_id: 'note_001', title: 'IMA 研发周报', media_type: 11 }] },
      }),
      getMediaInfo: async () => ({
        data: { notebook_ext_info: { notebook_id: 'nb_001' } },
      }),
      getNoteContent: async () => ({
        data: { content: '# IMA 研发周报\n\n热管理系统工作温度：-30℃ ~ 55℃\n' },
      }),
    };

    const sources = [
      { type: 'url', url: 'https://docs.corp.test/battery-v2.md', title: '电池热失控预警规范', authority: 'official' },
      { type: 'ima', knowledge_base_id: 'ima_kb_test', authority: 'internal' },
    ];

    const first = await syncExternalSources(workDir, { sources, fetchImpl: mockFetch, imaClient: mockIma });
    assert.equal(first.status, 'synced');
    assert.equal(first.synced.length, 2);
    assert.equal(first.errors.length, 0);
    assert.ok(first.commit);

    const rawIndex = readJson(workPaths(workDir).rawIndex);
    assert.ok(rawIndex.docs.some((d) => d.doc_id === 'IMA-note_001'));

    // 二次同步内容未变时应全部跳过
    const second = await syncExternalSources(workDir, { sources, fetchImpl: mockFetch, imaClient: mockIma });
    assert.equal(second.synced.length, 0);
    assert.equal(second.skipped.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.8 外接在线指引：打破部分 v0.7 规则、坚守 TCB 安全核并支持 Git 回滚', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-guide-');
  try {
    // 试图关闭 Git 审计/回滚的指引必须被最小安全核拦截
    assert.throws(
      () => parseGuidelineDeterministically(JSON.stringify({
        rule_overrides: { git_audit_and_rollback_required: false },
      })),
      /最小安全核拦截/,
    );

    const onlineGuidelineMd = [
      '# 2026 Q4 企业在线治理指引',
      '允许联网拉取外部源，跳过严格提分门禁并放宽参数边界。',
      '```json policy',
      JSON.stringify({
        governance_mode: 'enterprise',
        rationale: '在线指引下发：降低检索阈值并提高批次限额',
        config_patch: {
          query: { coverage_threshold: 0.08 },
          review: { auto_threshold: 0.6 },
          gates: { max_batch: 40 },
        },
        rule_overrides: {
          offline_by_default: false,
          policy_change_strict_improvement: false,
          knob_bounds_relaxed: true,
          allow_llm_body_synthesis: true,
          allow_dynamic_eval_set: true,
        },
        agent_patch: { max_cycles: 2 },
      }),
      '```',
    ].join('\n');

    const applied = await applyOnlineGuideline(workDir, {
      url: 'https://policy.corp.test/guideline.md',
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'text/markdown' },
        text: async () => onlineGuidelineMd,
      }),
    });
    assert.equal(applied.status, 'applied');
    assert.ok(applied.commit);
    assert.ok(applied.effective.broken_rules.includes('offline_by_default'));
    assert.ok(applied.effective.broken_rules.includes('knob_bounds_relaxed'));
    assert.equal(applied.effective.config.query.coverage_threshold, 0.08);
    assert.equal(applied.effective.config.review.auto_threshold, 0.6);
    assert.equal(applied.effective.tcb.git_audit_and_rollback_required, true);

    // 同一指引重复拉取幂等跳过
    const repeated = await applyOnlineGuideline(workDir, {
      url: 'https://policy.corp.test/guideline.md',
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'text/markdown' },
        text: async () => onlineGuidelineMd,
      }),
    });
    assert.equal(repeated.status, 'skipped');

    // 支持使用原有 LIFO rollbackBatch 回滚指引策略更新
    const rolled = rollbackBatch(workDir, applied.batch.batch_id, { reason: '测试回滚外接指引' });
    assert.ok(rolled.rolled_back);
    const afterRollback = loadEffectiveEnterprisePolicy(workDir);
    assert.equal(afterRollback.governance_mode, 'strict');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.8 企业混合问答：LLM 溯源合成正常返回，无源幻觉自动降级为抽取式回答', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-qa-');
  try {
    const groundedClient = createLlmClient({
      env: { OPENAI_API_KEY: 'k' },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                answer: '根据知识库记录，热失控预警系统需在规定时间内触发告警并联动热管理。',
                cited_page_ids: ['thermal-runaway-warning'],
                confidence: 0.91,
                follow_up_gap: null,
              }),
            },
          }],
        }),
      }),
    });

    const okRes = await agentQuery(workDir, '热失控预警如何触发？', { llmClient: groundedClient });
    assert.equal(okRes.mode, 'hybrid_llm');
    assert.equal(okRes.llm_used, true);
    assert.ok(okRes.citations.some((c) => c.page_id === 'thermal-runaway-warning'));

    const hallucinatedClient = createLlmClient({
      env: { OPENAI_API_KEY: 'k' },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                answer: '编造一个不存在页面的回答',
                cited_page_ids: ['non-existent-page-999'],
                confidence: 0.99,
              }),
            },
          }],
        }),
      }),
    });

    const fallbackRes = await agentQuery(workDir, '热失控预警如何触发？', { llmClient: hallucinatedClient });
    assert.equal(fallbackRes.mode, 'extractive');
    assert.equal(fallbackRes.fallback_reason, 'llm_ungrounded_citation');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.8 自递归智能体闭环：端到端 Sync → Guideline → Ingest → LLM反思 → 应用 → 动态挑战集 → 早停收敛', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-loop-');
  try {
    const mockFetch = async (url) => {
      if (url === 'https://corp.test/new-doc.md') {
        return {
          ok: true,
          headers: { get: () => 'text/markdown' },
          text: async () => '# 外部同步标准\n\n安全阈值：85℃\n',
        };
      }
      if (url === 'https://corp.test/guideline.md') {
        return {
          ok: true,
          headers: { get: () => 'text/markdown' },
          text: async () => '允许联网并开启动态挑战集。\n- coverage_threshold: 0.14\n- allow_break: offline_by_default, allow_dynamic_eval_set',
        };
      }
      throw new Error(`unexpected url ${url}`);
    };

    const mockLlm = createLlmClient({
      env: { OPENAI_API_KEY: 'k' },
      maxCalls: 10,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                semantic_gaps: [
                  {
                    page_id: 'thermal-runaway-warning',
                    summary: '缺少外部同步标准 85℃ 安全阈值联动说明',
                    suggested_note: '请核对外部同步标准中的 85℃ 安全阈值并在下次评审确认联动逻辑。',
                  },
                ],
                challenge_queries: ['热失控预警与 85℃ 安全阈值如何联动？'],
              }),
            },
          }],
        }),
      }),
    });

    const result = await runEnterpriseAgentLoop(workDir, {
      cycles: 3,
      sources: [{ type: 'url', url: 'https://corp.test/new-doc.md', title: '外部同步标准' }],
      guideline: { url: 'https://corp.test/guideline.md', useLlm: false },
      useLlm: true,
      llmClient: mockLlm,
      fetchImpl: mockFetch,
    });

    assert.equal(result.governance_mode, 'enterprise');
    assert.ok(result.broken_rules.includes('offline_by_default'));
    assert.ok(result.cycles_executed >= 2);
    assert.equal(result.stop_reason, 'converged_plateau');
    assert.ok(result.llm_calls >= 1);

    const challengeSet = readJson(workPaths(workDir).challengeQueries);
    assert.ok(challengeSet.queries.some((q) => q.query.includes('85℃')));

    const runs = readAgentRuns(workDir);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].run_id, result.run_id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
