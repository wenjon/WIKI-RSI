# Design

## Context

v0.5–v0.7 已把系统变成"事实账本 + 可验证策略 + 派生结构"的离线确定性沙箱：`ingest` 从本地 `raw/` 抽取事实、`policy` 维护宪法与验证集、`structure` 派生视图，全部零运行时依赖、纯规则、无外部网络。v0.8 的目标是在不破坏这 76 项既有能力的前提下，把系统升级为可落地的企业智能体：真实文档来源、动态策略、可选 LLM、自递归闭环。关键约束：LLM 与外部网络是**可选**能力，未配置时一切照旧；安全底线（Git 留痕/回滚、指引校验、门禁审计）不可被任何外接内容关闭。

## Goals / Non-Goals

**Goals:**

- 一个 LLM 适配层同时服务 ingest 抽取、agent 反思、agent 问答，带预算熔断与降级。
- 三类外部来源（IMA / URL / Local）同步进 `raw/`，与现有 ingest 版本生效校验无缝衔接。
- 外接指引可更新策略并显式突破 6 条 v0.7 规则，但 TCB 三项永远不可打破。
- 多轮自递归闭环能自主运行并在平台期早停；运行与挑战集全部持久化可审计。
- 新增 5 项测试，总测试 81 项；保持零 npm 运行时依赖。

**Non-Goals:**

- 不改变 v0.7 的既有语义：冻结评测集、宪法层、受管视图边界、`schedule.mode=manual` 默认。
- 不实现多租户、远程 Git、外部聊天渠道或生产级模型网关（沿用架构图的演进方向，本轮不做）。
- 不强制联网：无 Key、无来源、无 Ollama 时所有离线路径照常可用。

## Decisions

### 1. LLM 适配层做成薄封装 + 调用方降级

`llm-provider.mjs` 只负责"配置解析 + 统一客户端契约 + 预算熔断"，不内置业务逻辑；`createLlmClient` 返回带 `complete` 的客户端，provider 差异（OpenAI 兼容 vs Ollama 的 `/api/chat`）在内部归一。所有调用方（`extractor`、`agent-loop`、`agent-query`）用 `try/catch` + `available` 检查降级。选薄封装而非抽象接口框架，是因为只有两类 provider 且零依赖约束下不值得引入抽象层；预算熔断放在客户端层可被所有调用方共享，避免各业务各自计费。

### 2. 同步器统一产出"raw 文档 + index 登记"，复用 ingest

`connectors.mjs` 把三类来源归一为「{doc_id, title, text, origin} → 写 `raw/docs/` → 更新 `raw/index.json`（版本递增 + SHA-256）」；不自己抽取事实——抽取仍由现有 `ingest` 负责。这样 v0.5 的版本生效校验、证据定位、Claim 入账全部复用于外部文档，同步器只解决"文档到达 raw/"这一段（正是上一轮讨论的导入机制缺口）。IMA 客户端通过参数注入 mock，测试不依赖真实网络。

### 3. 指引解析确定性优先，LLM 只做补充

`guideline-policy.mjs` 的 `parseGuidelineDeterministically` 用正则识别 `coverage_threshold` / `auto_threshold` / `allow_break` 指令行与"允许联网/高风险自动"等中文语义，产出 `configPatch + brokenRules`；LLM 解析仅当显式启用且可用时用于补全。策略更新后持久化到 `.work/policy/guidelines/`（原文快照 + SHA-256），生效策略经 `loadEffectiveEnterprisePolicy` 提供给 serve 与 agent-loop。突破清单白名单化（`OVERRIDABLE_V07_RULES`），TCB 用 `Object.freeze` 常量并在解析与运行时双重校验。

### 4. 自递归闭环做成"每轮一个批次"的可审计流水

`agent-loop.mjs` 每轮执行固定步骤序列，每轮产出独立的 Git 批次与运行记录（`readAgentRuns` 读取）；`updateChallengeQueries` 以 query 去重维护挑战集。早停判据是"本轮无可应用变化"（平台期），而不是固定轮数——避免无谓的重复扫描与提交。闭环复用现有 `applyWithRegressionGate` 与 `rollbackBatch`，因此新增能力不会绕过门禁、回归与回滚。

### 5. 问答走"先召回、再合成、最后校验"三段

`agent-query.mjs` 固定流程：混合召回（BM25 + 别名 + 链接 + 活跃 Claim）→ 若允许合成则 LLM 基于召回页生成带引文答案 → 确定性校验每个引文是否落在真实召回页，任一引文无源即整体降级。把"防幻觉"做成确定性校验而不是依赖模型自觉，是生产可用性的关键；降级原因全部显式返回（`fallback_reason`），前端/调用方可据此提示用户。

## Risks / Trade-offs

- **LLM 输出不稳定** → 引文必须过确定性校验，无源即降级；预算熔断防失控；所有 LLM 失败都有 fallback 路径。
- **外部源内容不可信** → 同步文档仍需走 ingest 的版本生效、证据定位与门禁；指引只能突破白名单规则，TCB 恒定。
- **agent 循环写操作增多** → 每轮独立批次、平台期早停、dry-run 只读；`schedule.mode` 默认 manual，agent 不自动启动。
- **双语义源（规则 vs LLM 解析指引）** → 确定性解析优先并记录来源，LLM 结果仅补充，避免同一指引产生漂移。
- **测试依赖网络/LLM** → IMA 用注入 mock、LLM 用可注入 fetch 与固定响应、URL 抓取用本地 stub，全部离线可跑。
*** End Patch
