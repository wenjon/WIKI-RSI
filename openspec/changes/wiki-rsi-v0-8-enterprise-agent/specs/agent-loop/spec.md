# Spec Delta

## Purpose

把治理循环变成能自主运转的智能体：多轮执行「外部同步 → 指引更新策略 → 事实入账 → 规则+LLM 语义反思 → 门禁审核与回归应用 → 结构视图重建 → 动态挑战集沉淀」，在平台期或达到最大轮数时收敛早停，让知识库在真实使用中持续自我维护。

## ADDED Requirements

### Requirement: 多轮自递归循环

系统 SHALL 提供 `npm run agent` 与 `POST /api/agent/run` 执行多轮自递归循环。每轮 SHALL 依次执行：外部来源同步（`sync`）→ 外接指引更新策略（`guideline`）→ 事实入账（`ingest`）→ 规则检测 + LLM 语义自反思（`reflect`，LLM 可用且启用时）→ 门禁审核与回归应用 → 结构视图重建 → 挑战集沉淀。轮数上限为 `max_cycles`（默认 2，可经 `--cycles` 覆盖）；`--dry-run` 不写文件不提交。

#### Scenario: 端到端闭环运行

- **WHEN** 用户以 3 轮上限运行 agent
- **THEN** 每轮按上述顺序执行并生成运行记录，Git 历史与批次逐轮可追溯

#### Scenario: 未配置 LLM 时纯规则循环

- **WHEN** 未配置 LLM 或 `--llm` 未开启
- **THEN** 语义反思阶段跳过（记录 `llm_used: false`），规则检测、门禁、应用与结构重建照常执行

### Requirement: 收敛早停

系统 SHALL 在相邻轮次没有可应用变化（平台期）时以 `converged_plateau` 提前停止，不再跑满最大轮数；达到最大轮数时以 `max_cycles_reached` 停止。每轮运行记录 SHALL 包含轮次、执行步骤、生成候选/应用数量、LLM 使用与停止原因，并通过 `GET /api/agent/status` 与 `/api/state` 读取最近运行。

#### Scenario: 平台期早停

- **WHEN** 连续轮次未产生新的候选或页面变化
- **THEN** 循环以 `converged_plateau` 停止，剩余轮次不再执行

#### Scenario: 运行记录可读

- **WHEN** 查询 `/api/agent/status`
- **THEN** 返回最近运行记录（倒序）与当前企业策略状态

### Requirement: 动态挑战集沉淀

系统 SHALL 把低置信度提问与 LLM 语义反思发现的盲区问题沉淀到 `.work/eval/challenge-queries.json`：每条含 `challenge_id`（`CH-*` 编号）、query、来源（`interaction` / `semantic_reflect` / `llm_semantic_reflect`）与状态；同 query 去重合并。该集合 SHALL 参与后续评测与知识补全，不被 v0.7 冻结评测集上限约束（需 `allow_dynamic_eval_set` 授权或 LLM 反思产出）。

#### Scenario: 语义反思产出挑战问题

- **WHEN** LLM 反思返回新的盲区查询
- **THEN** 查询被追加到挑战集并去重，重复查询只累计不新增条目

#### Scenario: 低置信度提问进入挑战集

- **WHEN** 工程师提问被判定为低置信度覆盖
- **THEN** 该提问按来源 `interaction` 写入挑战集，可在后续评测中使用
*** End Patch
