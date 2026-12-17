/**
 * 外接在线文档指引驱动的动态策略引擎（v0.8.0）
 *
 * 相比 v0.7.0 固定宪法（constitution-v1）与静态验证集严格提分的约束，
 * 本模块允许企业通过外部在线文档（URL / IMA / 本地 Markdown 或 JSON 指引）动态下发治理策略，
 * 并显式“打破部分原有规则”（如 offline_by_default、KNOB_BOUNDS、policy_change_strict_improvement、
 * high_risk_requires_human 的条件豁免等），同时坚守最小不可变安全核（TCB）：
 *   - git_audit_and_rollback_required: 永远不可关闭（所有策略与内容变更必须 Git 留痕且可 LIFO 回滚）
 *   - guideline_checksum_required: 外接指引原文必须落盘并记录 SHA-256 哈希
 *   - gate_audit_log_required: 门禁执行记录与规则豁免清单必须可审计
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workPaths, readJson, writeJson, appendEvent, nowStamp } from './state.mjs';
import { DEFAULT_POLICY_CONFIG, clonePolicyConfig, mergePolicyConfig, loadActivePolicyConfig } from './policy-config.mjs';
import { createLlmClient } from './llm-provider.mjs';
import { htmlToPlainText } from './connectors.mjs';
import * as git from './git.mjs';

export const IMMUTABLE_TCB = Object.freeze({
  git_audit_and_rollback_required: true,
  guideline_checksum_required: true,
  gate_audit_log_required: true,
});

export const OVERRIDABLE_V07_RULES = Object.freeze([
  'offline_by_default',
  'policy_change_strict_improvement',
  'knob_bounds_relaxed',
  'high_risk_auto_with_guideline',
  'allow_llm_body_synthesis',
  'allow_dynamic_eval_set',
]);

export const DEFAULT_ENTERPRISE_POLICY = Object.freeze({
  governance_mode: 'strict', // 'strict' (兼容 v0.7) | 'enterprise' (外接指引驱动)
  broken_rules: [],
  rule_overrides: {
    offline_by_default: true,
    policy_change_strict_improvement: true,
    knob_bounds_relaxed: false,
    high_risk_auto_with_guideline: false,
    allow_llm_body_synthesis: false,
    allow_dynamic_eval_set: false,
  },
  agent: {
    max_cycles: 3,
    max_llm_calls: 30,
    semantic_detect_enabled: true,
    llm_query_synthesis: true,
    auto_apply_enabled: true,
    high_risk_auto_threshold: 0.92,
    stop_on_plateau: true,
  },
  guideline_source: null,
});

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 从 Markdown / 纯文本 / JSON 指引中提取结构化策略指令（无需 LLM 也可工作，作为确定性解析器或回退）。
 * 支持：
 *   1. 纯 JSON 指引
 *   2. Markdown 中的 ```json policy ... ``` 或 ```json ... ``` 代码块
 *   3. Markdown 关键指令行（如 `- coverage_threshold: 0.10`、`- auto_threshold: 0.60`、`- allow_break: offline_by_default, knob_bounds_relaxed`）
 */
export function parseGuidelineDeterministically(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) throw new Error('外接指引内容为空');

  // 1. 尝试直接解析 JSON
  if (text.startsWith('{')) {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (isPlainObject(parsed)) return normalizeParsedGuideline(parsed, 'json');
  }

  // 2. 提取 Markdown 中的 json 策略代码块
  const fenceMatch = text.match(/```(?:json(?:\s+policy)?)\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (fenceMatch) {
    let parsed = null;
    try {
      parsed = JSON.parse(fenceMatch[1].trim());
    } catch {
      parsed = null;
    }
    if (isPlainObject(parsed)) return normalizeParsedGuideline(parsed, 'markdown_json_block');
  }

  // 3. 行级 Markdown 键值对解析
  const configPatch = {};
  const ruleOverrides = {};
  const agentPatch = {};
  const brokenRules = new Set();

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = line.trim().match(/^(?:[-*]\s+)?([a-z0-9_.-]+)\s*[:：]\s*(.+)$/i);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();

    if (key === 'coverage_threshold' || key === 'query.coverage_threshold') {
      const n = Number(val);
      if (Number.isFinite(n)) configPatch.query = { ...(configPatch.query ?? {}), coverage_threshold: n };
    } else if (key === 'auto_threshold' || key === 'review.auto_threshold') {
      const n = Number(val);
      if (Number.isFinite(n)) configPatch.review = { ...(configPatch.review ?? {}), auto_threshold: n };
    } else if (key === 'max_batch' || key === 'gates.max_batch') {
      const n = Number(val);
      if (Number.isInteger(n)) configPatch.gates = { ...(configPatch.gates ?? {}), max_batch: n };
    } else if (key === 'max_per_page' || key === 'gates.max_per_page') {
      const n = Number(val);
      if (Number.isInteger(n)) configPatch.gates = { ...(configPatch.gates ?? {}), max_per_page: n };
    } else if (key === 'max_cycles' || key === 'agent.max_cycles') {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 1) agentPatch.max_cycles = n;
    } else if (key === 'allow_break' || key === 'break_rules') {
      for (const token of val.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)) {
        if (OVERRIDABLE_V07_RULES.includes(token)) brokenRules.add(token);
      }
    }
  }

  // 语义关键词兜底识别
  if (/允许联网|外接在线|关闭离线限制|offline_by_default\s*[:=]\s*false/i.test(text)) {
    brokenRules.add('offline_by_default');
    ruleOverrides.offline_by_default = false;
  }
  if (/跳过严格提分|放宽验证集|外接指引优先|policy_change_strict_improvement\s*[:=]\s*false/i.test(text)) {
    brokenRules.add('policy_change_strict_improvement');
    ruleOverrides.policy_change_strict_improvement = false;
  }
  if (/放宽参数边界|突破参数上限|knob_bounds_relaxed\s*[:=]\s*true/i.test(text)) {
    brokenRules.add('knob_bounds_relaxed');
    ruleOverrides.knob_bounds_relaxed = true;
  }
  if (/高风险自动|允许自动审批高风险|high_risk_auto_with_guideline\s*[:=]\s*true/i.test(text)) {
    brokenRules.add('high_risk_auto_with_guideline');
    ruleOverrides.high_risk_auto_with_guideline = true;
  }
  if (/LLM\s*合成|允许大模型回答|allow_llm_body_synthesis\s*[:=]\s*true/i.test(text)) {
    brokenRules.add('allow_llm_body_synthesis');
    ruleOverrides.allow_llm_body_synthesis = true;
  }
  if (/动态评测集|挑战集|allow_dynamic_eval_set\s*[:=]\s*true/i.test(text)) {
    brokenRules.add('allow_dynamic_eval_set');
    ruleOverrides.allow_dynamic_eval_set = true;
  }

  for (const rule of brokenRules) {
    if (rule === 'offline_by_default' || rule === 'policy_change_strict_improvement') {
      ruleOverrides[rule] = false;
    } else {
      ruleOverrides[rule] = true;
    }
  }

  return normalizeParsedGuideline({
    governance_mode: 'enterprise',
    rationale: '由外接在线指引文档（确定性解析）生成策略更新',
    config_patch: configPatch,
    rule_overrides: ruleOverrides,
    agent_patch: agentPatch,
    broken_rules: [...brokenRules],
  }, 'markdown_rules');
}

function normalizeParsedGuideline(raw, parserMode) {
  const broken = new Set(Array.isArray(raw.broken_rules) ? raw.broken_rules.filter((r) => OVERRIDABLE_V07_RULES.includes(r)) : []);
  const overrides = { ...DEFAULT_ENTERPRISE_POLICY.rule_overrides, ...(isPlainObject(raw.rule_overrides) ? raw.rule_overrides : {}) };

  if (overrides.offline_by_default === false) broken.add('offline_by_default');
  if (overrides.policy_change_strict_improvement === false) broken.add('policy_change_strict_improvement');
  if (overrides.knob_bounds_relaxed === true) broken.add('knob_bounds_relaxed');
  if (overrides.high_risk_auto_with_guideline === true) broken.add('high_risk_auto_with_guideline');
  if (overrides.allow_llm_body_synthesis === true) broken.add('allow_llm_body_synthesis');
  if (overrides.allow_dynamic_eval_set === true) broken.add('allow_dynamic_eval_set');

  // 强制守护不可变安全核 TCB：禁止任何指引试图关闭 Git 审计/回滚
  if (raw.rule_overrides?.git_audit_and_rollback_required === false) {
    throw new Error('最小安全核拦截：外接指引不得关闭 git_audit_and_rollback_required（Git 审计与回滚）');
  }

  return {
    governance_mode: raw.governance_mode === 'strict' ? 'strict' : 'enterprise',
    rationale: String(raw.rationale ?? '由外接在线指引更新策略').trim(),
    config_patch: isPlainObject(raw.config_patch) ? raw.config_patch : {},
    rule_overrides: overrides,
    agent_patch: isPlainObject(raw.agent_patch) ? raw.agent_patch : {},
    broken_rules: [...broken].sort(),
    parser: parserMode,
  };
}

/**
 * 使用 LLM 将自然语言在线指引编译为策略补丁；LLM 不可用时自动降级为确定性解析。
 */
export async function compileGuidelineWithLlm(rawText, { llmClient = null, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const client = llmClient ?? createLlmClient({ env, fetchImpl });
  if (!client.available) {
    return parseGuidelineDeterministically(rawText);
  }
  const system = [
    '你是企业知识库治理策略编译器。请将用户提供的在线运维/治理指引文档编译为严格 JSON：',
    '{',
    '  "governance_mode": "enterprise",',
    '  "rationale": "一句中文总结本次策略调整意图",',
    '  "config_patch": { "query": {"coverage_threshold": 0.12}, "review": {"auto_threshold": 0.65}, "gates": {"max_batch": 30} },',
    '  "rule_overrides": { "offline_by_default": false, "policy_change_strict_improvement": false, "knob_bounds_relaxed": true, "high_risk_auto_with_guideline": false, "allow_llm_body_synthesis": true, "allow_dynamic_eval_set": true },',
    '  "agent_patch": { "max_cycles": 3, "semantic_detect_enabled": true, "llm_query_synthesis": true }',
    '}',
    '只输出指引中明确要求变更的字段，不要编造未提及的参数。绝不允许关闭 Git 审计或回滚。',
  ].join('\n');

  const res = await client.chatJson({
    system,
    user: `在线指引文档原文：\n${String(rawText).slice(0, 12000)}`,
    temperature: 0,
  });
  return normalizeParsedGuideline(res.data, `llm:${client.provider}/${client.model}`);
}

export async function fetchGuidelineContent({ url = null, file = null, text = null, headers = {}, fetchImpl = globalThis.fetch } = {}) {
  if (typeof text === 'string' && text.trim()) {
    return { content: text, origin: { kind: 'inline' } };
  }
  if (file) {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error(`本地指引文件不存在: ${abs}`);
    return { content: fs.readFileSync(abs, 'utf8'), origin: { kind: 'file', path: abs } };
  }
  if (url) {
    if (typeof fetchImpl !== 'function') throw new Error('缺少 fetch 实现，无法拉取在线指引');
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'text/markdown, text/plain, application/json, text/html;q=0.8', ...headers },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res || !res.ok) throw new Error(`拉取在线指引失败 (${url}): HTTP ${res?.status ?? 'unknown'}`);
    const contentType = res.headers?.get?.('content-type') || '';
    const raw = await res.text();
    const content = contentType.includes('html') ? htmlToPlainText(raw) : raw;
    return { content, origin: { kind: 'url', url, content_type: contentType } };
  }
  throw new Error('必须提供 url、file 或 text 之一作为外接指引来源');
}

export function loadEffectiveEnterprisePolicy(workDir) {
  const baseConfig = loadActivePolicyConfig(workDir);
  const overrideFile = workPaths(workDir).policyOverridesFile;
  const overrides = readJson(overrideFile, null);
  if (!overrides) {
    return {
      governance_mode: 'strict',
      config: baseConfig,
      rule_overrides: { ...DEFAULT_ENTERPRISE_POLICY.rule_overrides },
      broken_rules: [],
      agent: { ...DEFAULT_ENTERPRISE_POLICY.agent },
      guideline_source: null,
      tcb: IMMUTABLE_TCB,
    };
  }
  const mergedConfig = mergePolicyConfig(baseConfig, overrides.config_patch ?? {});
  return {
    governance_mode: overrides.governance_mode ?? 'enterprise',
    revision: overrides.revision ?? 1,
    guideline_id: overrides.guideline_id ?? null,
    config: mergedConfig,
    rule_overrides: { ...DEFAULT_ENTERPRISE_POLICY.rule_overrides, ...(overrides.rule_overrides ?? {}) },
    broken_rules: overrides.broken_rules ?? [],
    agent: { ...DEFAULT_ENTERPRISE_POLICY.agent, ...(overrides.agent_patch ?? {}) },
    guideline_source: overrides.guideline_source ?? null,
    updated_at: overrides.updated_at ?? null,
    tcb: IMMUTABLE_TCB,
  };
}

/**
 * 拉取外接在线指引、编译策略补丁与规则豁免、落盘快照并提交 Git（可回滚）。
 */
export async function applyOnlineGuideline(workDir, {
  url = null,
  file = null,
  text = null,
  headers = {},
  useLlm = false,
  llmClient = null,
  author = 'guideline:online',
  dryRun = false,
  now = new Date().toISOString(),
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const p = workPaths(workDir);
  const fetched = await fetchGuidelineContent({ url, file, text, headers, fetchImpl });
  const contentHash = sha256(fetched.content);

  const existing = readJson(p.policyOverridesFile, null);
  if (existing?.guideline_source?.sha256 === contentHash) {
    return {
      status: 'skipped',
      reason: 'guideline_unchanged',
      guideline_id: existing.guideline_id,
      sha256: contentHash,
      effective: loadEffectiveEnterprisePolicy(workDir),
    };
  }

  const compiled = useLlm
    ? await compileGuidelineWithLlm(fetched.content, { llmClient, env, fetchImpl })
    : parseGuidelineDeterministically(fetched.content);

  const guidelineId = `guide-${contentHash.slice(0, 12)}`;
  const nextRevision = (existing?.revision ?? 0) + 1;
  const baseConfig = loadActivePolicyConfig(workDir);
  const effectiveConfig = mergePolicyConfig(baseConfig, compiled.config_patch);

  // 基础合理性安全检查（即便放宽了 v0.7 KNOB_BOUNDS，依然拦截 NaN/负数/越界崩溃值）
  if (typeof effectiveConfig.query?.coverage_threshold !== 'number'
    || effectiveConfig.query.coverage_threshold < 0
    || effectiveConfig.query.coverage_threshold > 1) {
    throw new Error(`策略参数非法：query.coverage_threshold 必须在 [0, 1] 之间`);
  }
  if (typeof effectiveConfig.review?.auto_threshold !== 'number'
    || effectiveConfig.review.auto_threshold < 0
    || effectiveConfig.review.auto_threshold > 1) {
    throw new Error(`策略参数非法：review.auto_threshold 必须在 [0, 1] 之间`);
  }

  const overrideRecord = {
    guideline_id: guidelineId,
    revision: nextRevision,
    governance_mode: compiled.governance_mode,
    author,
    rationale: compiled.rationale,
    parser: compiled.parser,
    updated_at: now,
    tcb: IMMUTABLE_TCB,
    broken_rules: compiled.broken_rules,
    rule_overrides: compiled.rule_overrides,
    config_patch: compiled.config_patch,
    agent_patch: compiled.agent_patch,
    guideline_source: {
      ...fetched.origin,
      sha256: contentHash,
      fetched_at: now,
      snapshot_file: `policy/guidelines/${guidelineId}.md`,
    },
  };

  if (dryRun) {
    return {
      status: 'dry-run',
      guideline_id: guidelineId,
      sha256: contentHash,
      compiled,
      override_record: overrideRecord,
      effective_preview: {
        ...overrideRecord,
        config: effectiveConfig,
        agent: { ...DEFAULT_ENTERPRISE_POLICY.agent, ...compiled.agent_patch },
      },
    };
  }

  fs.mkdirSync(p.guidelinesDir, { recursive: true });
  const snapshotRel = `policy/guidelines/${guidelineId}.md`;
  const snapshotAbs = path.join(workDir, snapshotRel);
  fs.writeFileSync(snapshotAbs, fetched.content, 'utf8');
  writeJson(p.policyOverridesFile, overrideRecord);

  const logLine = `- ${now} 外接指引更新策略 ${guidelineId}（修订 ${nextRevision}，突破规则：${compiled.broken_rules.join(', ') || '无'}，解析器：${compiled.parser}）`;
  if (fs.existsSync(p.log)) {
    fs.writeFileSync(p.log, `${fs.readFileSync(p.log, 'utf8').trimEnd()}\n${logLine}\n`, 'utf8');
  }

  const changedFiles = [snapshotRel, 'policy/enterprise-overrides.json', 'wiki/log.md'];
  const commit = git.commitPaths(
    workDir,
    changedFiles,
    `guideline(${guidelineId}): 外接指引策略更新 rev ${nextRevision}`,
  );
  const batchId = `batch-${nowStamp()}-guideline`;
  const batchRecord = {
    batch_id: batchId,
    kind: 'guideline_policy',
    applied_at: now,
    reviewer: author,
    candidate_ids: [],
    changed_pages: [],
    guideline_id: guidelineId,
    broken_rules: compiled.broken_rules,
    changed_files: changedFiles,
    commit,
    gate: { total: 1, passed: 1, failed: 0 },
    regression: null,
    rolled_back: null,
  };
  writeJson(path.join(p.batches, `${batchId}.json`), batchRecord);
  appendEvent(workDir, {
    type: 'guideline_policy_apply',
    guideline_id: guidelineId,
    revision: nextRevision,
    broken_rules: compiled.broken_rules,
    commit,
  });

  return {
    status: 'applied',
    guideline_id: guidelineId,
    sha256: contentHash,
    compiled,
    commit,
    batch: batchRecord,
    effective: loadEffectiveEnterprisePolicy(workDir),
  };
}
