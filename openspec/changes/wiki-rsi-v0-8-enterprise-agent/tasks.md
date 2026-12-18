# Tasks

## 1. LLM 适配层

- [x] 1.1 实现 `src/lib/llm-provider.mjs`：`resolveLlmConfig` 解析 OpenAI 兼容与 Ollama 配置（默认 `http://127.0.0.1:11434` / `qwen2.5:14b`），`createLlmClient` 归一 provider 差异；验证无 Key 时返回明确不可用原因
- [x] 1.2 实现调用预算熔断：累计超限抛 `LLM_BUDGET_EXCEEDED` 并停止；验证超预算后调用方降级、离线路径不受影响
- [x] 1.3 增加 `.env.example` 与示例配置；验证 `LLM 缺失密钥时 ingest 明确报错且不写文件` 的既有测试继续通过

## 2. 外部来源同步

- [x] 2.1 实现 `src/lib/connectors.mjs`：`fetchLocalDocuments`（本地目录）、`fetchUrlDocument`（HTML 转文本）、`fetchImaDocuments`（复用 `tools/ima-mcp/ima-client.mjs`，支持注入 mock）；验证三类来源各自产出文档与来源元数据
- [x] 2.2 实现 `syncExternalSources`：SHA-256 内容去重、版本递增、写 `raw/docs/` 并更新 `raw/index.json`；验证内容未变跳过、变化递增版本
- [x] 2.3 实现 `src/commands/sync.mjs`（`npm run sync`）与 `POST /api/sync`：`--config`、`--dry-run`、`--save`；验证 dry-run 不落盘、同步产生可回滚 Git 批次
- [x] 2.4 增加 `fixtures/enterprise-config.example.json`；验证空来源返回空结果不报错

## 3. 外接指引与策略更新

- [x] 3.1 实现 `src/lib/guideline-policy.mjs`：`parseGuidelineDeterministically` 识别 `coverage_threshold` / `auto_threshold` / `allow_break` 指令行与中文语义；验证指令行更新阈值、`allow_break` 声明进入 `broken_rules`
- [x] 3.2 定义 `IMMUTABLE_TCB`（Git 留痕回滚 / 指引落盘校验 / 门禁审计）与 `OVERRIDABLE_V07_RULES`（6 条白名单）；验证 TCB 不可关闭、白名单外突破被拒、高风险自动审批受 `high_risk_auto_threshold`（默认 0.92）约束并记录 `agent:guideline-override`
- [x] 3.3 实现指引快照落盘 `.work/policy/guidelines/`（原文 + SHA-256）与 `loadEffectiveEnterprisePolicy`；验证 `npm run guideline -- apply|status`、`POST /api/guideline/apply` 与 Git 回滚
- [x] 3.4 增加 `fixtures/online-guideline.example.md`；验证示例指引可应用并留痕

## 4. 企业混合问答

- [x] 4.1 实现 `src/lib/agent-query.mjs` 混合召回（BM25 + 别名 + 链接 + 活跃 Claim）；验证召回结果含页面与证据
- [x] 4.2 实现 LLM 溯源合成与引文防幻觉校验：任一引文未命中真实召回页判定 `llm_ungrounded_citation` 并整体降级；验证有源合成正常返回、无源自动降级
- [x] 4.3 实现无 LLM 降级路径（`llm_unavailable` / `llm_budget_exceeded` / `synthesis_not_allowed`）；验证 `npm run agent -- query` 与 `GET /api/query/agent`（`llm=0`）离线可用

## 5. 自递归闭环

- [x] 5.1 实现 `src/lib/agent-loop.mjs`：每轮固定步骤（同步 → 指引 → ingest → 反思 → 门禁应用 → 结构重建 → 挑战集），每轮独立批次与运行记录；验证 `npm run agent -- run --cycles N`
- [x] 5.2 实现 LLM 语义反思（`reflect`）与 `updateChallengeQueries`（去重、`CH-*` 编号、来源）；验证挑战集沉淀且重复查询去重
- [x] 5.3 实现收敛早停：无可应用变化时 `converged_plateau` 提前停止，`max_cycles_reached` 兜底；验证 `readAgentRuns` 记录停止原因
- [x] 5.4 在 `serve.mjs` 暴露 `GET /api/agent/status`、`POST /api/agent/run`，`/api/state` 增加 `enterprise_policy` 与 `agent_runs`，`/api/health` 返回 `version: "0.8.0"`；验证接口契约与 400 错误处理

## 6. 测试、文档与交付

- [x] 6.1 新增 `tests/v08-agent.test.mjs` 覆盖 LLM 适配/预算、外部同步（mock IMA）、指引与 TCB、混合问答降级、自递归闭环端到端；验证 5 项全部通过
- [x] 6.2 更新 `package.json`（`sync`/`guideline`/`agent` 脚本、`test` 列表、版本 0.8.0）；验证 `npm test` 81/81 通过
- [x] 6.3 更新 `README.md`、`docs/DESIGN-NOTES.md` 与本 OpenSpec 变更、`docs/V0.8.0_ENTERPRISE_AGENT.md`；验证 `openspec validate --all --strict` 全量通过
- [x] 6.4 复核 `.work` 基线：智能体/同步测试产物不残留，`schedule.mode` 保持 `manual`，Git HEAD 与远端同步后提交推送

## Workflow follow-up

- 归档时把五个新能力的增量需求合并到主规格（`openspec sync`）。
- 归档前确认 `.work` 没有遗留外部同步文档、指引快照、挑战集或非 `manual` 调度配置。
*** End Patch
