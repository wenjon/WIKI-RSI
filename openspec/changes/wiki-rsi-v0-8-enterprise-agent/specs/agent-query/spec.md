# Spec Delta

## Purpose

在 v0.7 确定性混合检索（BM25 + 别名 + 链接扩展 + 事实账本）之上提供企业混合问答：LLM 可用且策略允许时基于 Top-K 召回与活跃 Claim 做严格溯源合成，并做确定性引文防幻觉校验；校验失败、LLM 不可用或预算熔断时自动无缝降级为抽取式回答，保证生产可用性。

## ADDED Requirements

### Requirement: 混合召回与 LLM 溯源合成

系统 SHALL 通过 `agentQuery(workDir, question, { useLlm })` 提供问答：先执行混合召回（BM25 + 别名 + 链接 + 活跃事实账本），LLM 启用且策略允许合成时，基于召回页面与 Claim 生成带引文的合成回答；回答 SHALL 携带 `citations`（召回页/证据）与 `llm_used` 标记。

#### Scenario: LLM 溯源合成正常返回

- **WHEN** LLM 可用、策略允许合成且引文通过校验
- **THEN** 返回 `llm_used: true` 的合成答案，引文指向真实召回页面

#### Scenario: 无源问题直接降级

- **WHEN** LLM 可用但回答的引文无法在召回页中定位
- **THEN** 判定 `llm_ungrounded_citation`，丢弃该合成答案并降级为抽取式回答

### Requirement: 无 LLM 抽取式降级

当 LLM 不可用、未配置、预算熔断或策略不允许合成时，系统 SHALL 自动降级为 v0.7 抽取式回答并返回 `fallback_reason`（如 `llm_unavailable`、`llm_budget_exceeded`、`synthesis_not_allowed`）；降级路径 SHALL 不依赖任何网络或外部服务，保证离线可用。

#### Scenario: 未配置 LLM 降级

- **WHEN** 用户以默认设置提问且没有 LLM 配置
- **THEN** 返回抽取式回答与 `fallback_reason: llm_unavailable`，不报错

#### Scenario: 预算熔断降级

- **WHEN** LLM 调用触发预算熔断
- **THEN** 该次问答降级为抽取式回答并记录 `fallback_reason` 为预算原因
*** End Patch
