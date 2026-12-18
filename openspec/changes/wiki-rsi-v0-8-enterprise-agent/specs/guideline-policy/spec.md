# Spec Delta

## Purpose

让企业在线指引（URL / 本地 Markdown / JSON）能够动态更新治理策略并显式突破部分 v0.7 规则，同时死守不可改写的最小安全核（TCB）：Git 留痕与回滚、指引原文落盘校验、门禁审计始终强制，防止任何指引把知识库变成不可审计、不可回滚的黑盒。

## ADDED Requirements

### Requirement: 外接指引解析与策略更新

系统 SHALL 从 URL、本地 Markdown 文件或直接文本解析外接指引，生成企业策略补丁：支持 `coverage_threshold`、`auto_threshold`（默认 `high_risk_auto_threshold: 0.92`）等数值指令行，以及 `allow_break: offline_by_default, knob_bounds_relaxed` 等突破声明；解析 SHALL 优先走确定性规则，LLM 解析仅在显式启用且可用时使用。更新后的策略 SHALL 持久化并影响后续门禁、审核与问答的运行时参数。

#### Scenario: 指令行更新阈值

- **WHEN** 指引文本包含 `- coverage_threshold: 0.10` 与 `- auto_threshold: 0.60`
- **THEN** 生效策略的检索覆盖阈值与自动审批阈值按指令更新，运行时读取新参数

#### Scenario: 显式声明打破离线约束

- **WHEN** 指引文本声明 `allow_break: offline_by_default`
- **THEN** `broken_rules` 增加 `offline_by_default`，允许连接外部源与 LLM，并记录突破清单

### Requirement: 显式突破规则清单

系统 SHALL 只允许打破 `OVERRIDABLE_V07_RULES` 中列出的 6 条规则：`offline_by_default`、`policy_change_strict_improvement`、`knob_bounds_relaxed`、`high_risk_auto_with_guideline`、`allow_llm_body_synthesis`、`allow_dynamic_eval_set`。不在清单中的规则或直接修改 TCB 的请求 SHALL 被拒绝；高风险自动审批 SHALL 仅在该突破被明确授权且置信度 ≥ `high_risk_auto_threshold` 时发生，并记录 `agent:guideline-override` 审计条目。

#### Scenario: 超出清单的突破被拒

- **WHEN** 指引尝试打破不在可突破清单中的规则
- **THEN** 该突破被忽略并记录警告，策略保持原值

#### Scenario: 高风险自动审批受阈值约束

- **WHEN** 已授权 `high_risk_auto_with_guideline` 且候选置信度低于 0.92
- **THEN** 候选仍进入人工审核，不自动审批；达到阈值时才自动审批并留审计痕迹

### Requirement: 最小安全核 TCB 不可打破

系统 SHALL 将以下三项设为 `IMMUTABLE_TCB`，任何指引、策略或配置变更都 MUST NOT 关闭：`git_audit_and_rollback_required`（所有同步、指引更新与页面修改生成可 LIFO 回滚的 Git 批次）、`guideline_checksum_required`（每次指引原文落盘 `.work/policy/guidelines/` 快照并记录 SHA-256）、`gate_audit_log_required`（所有门禁执行与突破规则清单写入事件日志与批次记录）。试图关闭 TCB 的请求 SHALL 被直接拦截。

#### Scenario: 指引无法关闭 Git 留痕

- **WHEN** 指引文本要求禁用 Git 审计或回滚
- **THEN** 该要求被拒绝，Git 留痕与回滚照常执行

#### Scenario: 指引原文落盘并校验

- **WHEN** 应用一份外接指引
- **THEN** 指引原文快照写入 `.work/policy/guidelines/` 并记录 SHA-256，后续可校验一致性
*** End Patch
