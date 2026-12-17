# Proposal

## Why

v0.1–v0.4 治理闭环已经能发现缺口、生成候选、门禁、审核、回归和回滚，但知识本身仍是 `fixtures/sandbox/wiki/` 里预生成的静态页面：`raw → wiki` 编译从未实现，事实没有独立账本，正文不能参与演进，也没有 claim 级的增量维护。系统因此是一个“Wiki 防腐烂治理台”，而不是能持续生长的事实递归知识库。

本变更按“事实 → 策略 → 结构”的第一步落地 **v0.5 事实递归**：把 `raw/` 源文档编译为可追溯、可演进、可回滚的 Claim / Evidence / Decision 账本，再由账本投影到 Wiki 页面（受管区块）、索引和查询引用。后续 v0.6 策略递归、v0.7 结构递归都建立在这一层之上。

## What Changes

- 新增事实账本存储 `claims/claims.json`、`claims/decisions.jsonl`、`claims/ingest-state.json`，由 `ensureWork` 初始化并随内部 Git 一起提交/回滚。
- 新增可插拔抽取器 `src/lib/extractor.mjs`：默认 `rule` 确定性适配器（消费 `raw/index.json` 结构化属性并在原文定位引文，兼容简单 `key: value` 行）；可选 `llm` OpenAI 兼容适配器（零依赖 `fetch`，环境变量配置，输出走同一套校验）。
- 新增摄入管线 `src/lib/claims.mjs`、`src/lib/ingest.mjs` 与 CLI `npm run ingest -- --doc <doc_id> [--all] [--dry-run] [--extractor rule|llm]`：
  - 源文档 SHA-256 幂等跳过；
  - 六类决策 `ADD / NOOP / COEXIST / UPDATE / DISPUTE / INVALIDATE`；
  - 确定性门禁：实体可解析、字段齐全、引文可在原文定位、版本 active 且已生效；
  - 事务式写入：账本/决策/状态 + 页面投影 + index/log + 一个 Git commit，并写 `kind: "ingest"` 批次记录复用现有回滚。
- 新增投影：在实体页 `## 变更记录` 前插入/替换 `## 事实清单（自动生成）` 受管区块（`<!-- claims:begin/end -->` 包裹），只改受管区块；缺页实体按 glossary 元数据创建 `draft` 页。
- 查询引用增强：`query()` 读取账本，在答案结果与 citation 中追加 `claims` 与 `claim_ids`，其余字段保持兼容。
- 不修改现有 demo、46 个测试、7 种 PageOps、检测器与评测口径；v0.5 不改页面 frontmatter 的 `attributes/sources`。

## Capabilities

### New Capabilities

- `claim-ledger`: Claim / Evidence / Decision 数据契约、状态机、证据优先与冲突决策规则、append-only 决策日志与 Git 回滚语义。
- `raw-ingest`: 可插拔抽取器接口、rule/llm 适配器、源哈希幂等、版本生效门禁、`ingest` 命令（`--doc/--all/--dry-run/--extractor`）与批次审计。
- `claim-projection`: 账本到 Wiki 页面受管区块、索引和查询引用的投影规则，人工正文保护与缺页草稿创建。

### Modified Capabilities

（无。现有 `wiki-kernel`、`gap-detection`、`candidate-review`、`retrieval-qa`、`eval-harness`、`review-console` 行为保持不变。）

## Impact

- 代码：新增 `src/lib/claims.mjs`、`src/lib/extractor.mjs`、`src/lib/ingest.mjs`、`src/commands/ingest.mjs`；修改 `src/lib/state.mjs`（路径与初始化）、`src/lib/query.mjs`（claim 引用）、`package.json`（`ingest` 脚本与版本）、`README.md`、`docs/DESIGN-NOTES.md`。
- 数据：`.work/claims/` 为新增运行时目录，可随 `npm run reset` 重建；`fixtures/sandbox/` 不预置账本，由 `--all` 或单文档摄入生成。
- 依赖：保持零运行时依赖；LLM 适配器仅在显式选择且配置环境变量时发起网络请求，默认 rule 适配器完全离线。
- 兼容性：现有 `npm run demo`、`npm test` 46 项、OpenSpec v0.1–v0.4 规格与 `.work` 既有状态不受影响。
