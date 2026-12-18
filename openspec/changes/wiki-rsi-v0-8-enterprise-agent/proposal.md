# Proposal

## Why

v0.5–v0.7 已经让知识库具备事实账本、可验证策略与派生结构视图，但它仍是**离线确定性沙箱**：文档只能来自本地 fixtures，策略只能被静态宪法约束，问答只能做 Top-1 抽取，整个治理循环需要人手动一步步执行。真实企业环境里，知识源是动态的（在线文档、知识库、共享目录），治理要求会随外接指引变化，工程师需要的是"能自己跑起来并持续收敛"的知识库智能体，而不是一台必须有人值守的演示机。

本变更把 v0.7 升级为**企业级自维护与外接指引驱动的自递归知识库智能体（v0.8）**：接入可选 LLM 统一适配层，从 IMA / 在线 URL / 本地目录同步真实文档，允许外接在线指引显式突破部分 v0.7 规则（同时死守不可改写的最小安全核 TCB），提供混合问答与防幻觉校验，并新增可收敛早停的多轮自递归闭环。全部能力在**完整保留 v0.7 的 76 项原有测试**之上新增，总计 81 项测试。

## What Changes

- 新增 `src/lib/llm-provider.mjs`：统一 LLM 适配层。支持 OpenAI 兼容接口（OpenAI / DeepSeek / 通义千问 / vLLM）与本地 Ollama（默认 `qwen2.5:14b`）；支持调用预算熔断（`LLM_BUDGET_EXCEEDED`）与无 Key 优雅降级（明确报错不写文件）；配置经 `.env`（`OPENAI_API_KEY` / `OLLAMA_BASE_URL` / `WIKI_LLM_*`）或显式参数解析。
- 新增 `src/lib/connectors.mjs` 与 `npm run sync`：外部文档同步器，支持三类来源——腾讯 IMA 知识库（复用 `tools/ima-mcp/ima-client.mjs`，可注入 mock 客户端测试）、在线 URL（Markdown/HTML/纯文本，HTML 自动转文本）、本地目录（Markdown/TXT）；按内容 SHA-256 去重并自动递增版本写入 `raw/index.json` 与 `raw/docs/`，全部变更走 Git 留痕。
- 新增 `src/lib/guideline-policy.mjs` 与 `npm run guideline`：外接在线指引（URL / 本地 Markdown / JSON）经规则确定性解析或 LLM 解析，动态更新企业策略（`coverage_threshold`、`auto_threshold`、`allow_break` 等指令行），可显式打破 6 条 v0.7 规则；同时死守 `IMMUTABLE_TCB` 最小安全核：Git 留痕与回滚、指引原文落盘 + SHA-256 校验、门禁执行与突破清单审计日志，均不可被任何指引关闭。
- 新增 `src/lib/agent-query.mjs` 与 `/api/query/agent`：企业混合问答。混合召回（BM25 + 别名 + 链接 + 活跃事实账本）→ LLM 严格溯源合成 → 确定性引文防幻觉校验；未命中真实召回页、LLM 不可用或预算熔断时自动降级为 v0.7 抽取式回答并给出 `fallback_reason`。
- 新增 `src/lib/agent-loop.mjs` 与 `npm run agent`：多轮自递归闭环。每轮执行「外部来源同步 → 外接指引更新策略 → 事实入账（ingest）→ 规则检测 + LLM 语义自反思 → 门禁审核与回归应用 → 结构视图重建 → 动态挑战集沉淀」，达到平台期（`converged_plateau`）或最大轮数（`max_cycles`，默认 2）早停收敛；运行记录持久化并可通过 `/api/agent/run` 触发。
- 动态挑战集：低置信度提问与 LLM 语义反思发现的盲区持续沉淀到 `.work/eval/challenge-queries.json`（`CH-*` 编号、来源、状态），打破 v0.7 冻结评测集上限，用于后续评测与知识补全。
- 服务端扩展：`/api/state` 增加 `enterprise_policy` 与 `agent_runs`；新增 `/api/agent/status`、`/api/agent/run`、`/api/sync`、`/api/guideline/apply`、`/api/query/agent` 五个接口；`/api/health` 返回 `version: 0.8.0`。
- 新增 `tests/v08-agent.test.mjs`（5 项）覆盖 LLM 适配、外部同步器、外接指引、企业混合问答与自递归闭环端到端。

## Capabilities

### New Capabilities

- `llm-provider`: 统一 LLM 适配层，OpenAI 兼容接口与本地 Ollama、预算熔断、无 Key 优雅降级与配置解析。
- `external-source-sync`: 从 IMA / 在线 URL / 本地目录同步外部文档，SHA-256 去重、版本递增、`raw/index.json` 登记与 Git 留痕。
- `guideline-policy`: 外接在线指引的确定性/LLM 解析、动态策略更新、显式突破规则清单与不可打破的最小安全核（TCB）。
- `agent-loop`: 多轮自递归闭环（同步→指引→入账→反思→应用→结构重建→挑战集）与收敛早停、运行记录。
- `agent-query`: 混合召回、LLM 严格溯源合成、引文防幻觉校验与抽取式降级的企业混合问答。

### Modified Capabilities

- `review-console`: 服务端扩展企业状态与智能体 API：`/api/state` 增加 `enterprise_policy`、`agent_runs`，新增 `/api/agent/status`、`/api/agent/run`、`/api/sync`、`/api/guideline/apply`、`/api/query/agent`，`/api/health` 报告版本号。

## Impact

- 代码：新增 `src/lib/llm-provider.mjs`、`connectors.mjs`、`guideline-policy.mjs`、`agent-query.mjs`、`agent-loop.mjs`，新增命令 `src/commands/sync.mjs`、`guideline.mjs`、`agent.mjs`；修改 `src/commands/serve.mjs`、`src/lib/state.mjs`、`package.json`（新增脚本与测试列表）、`.env.example`、`fixtures/enterprise-config.example.json`、`fixtures/online-guideline.example.md`；新增 `docs/V0.8.0_ENTERPRISE_AGENT.md` 与 `tests/v08-agent.test.mjs`。
- 数据：外部同步写入 `.work/raw/docs/` 与 `raw/index.json`；指引快照落盘 `.work/policy/guidelines/`（含 SHA-256）；动态挑战集 `.work/eval/challenge-queries.json`；智能体运行记录持久化到 `.work/state/`；全部变更可经现有 Git 批次 LIFO 回滚。
- 依赖：保持零 npm 运行时依赖；LLM 与外部网络为**可选**能力，未配置 Key/源时优雅降级，默认仍完全离线可用。
- 兼容性：v0.7 原有 76 项测试与能力全部保留；`schedule.mode` 默认仍为 `manual`；未配置 LLM 或外接源时，现有 ingest/scan/审核/回滚语义不变。
- 验证：新增 5 项 v0.8 测试，总测试 81 项；OpenSpec 新增本变更并全量校验；浏览器/服务端验证新 API 与降级路径。
*** End Patch
