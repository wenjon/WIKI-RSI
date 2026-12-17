# Proposal

## Why

v0.5 已把 `raw → claim → wiki` 的事实递归打通，但影响知识治理行为的参数——查询覆盖阈值、自动审核阈值与风险范围、置信度权重、候选上限、门禁限额——仍硬编码在 `query/review/candidates/gates/interactions` 中。系统能发现缺口并审核候选，却无法把审核结果、交互信号、账本状态与评测表现回流为可验证、可回滚的策略变更；直接改代码或手工改数值既没有验证基线，也没有审计与回滚路径。

本变更落地“事实 → 策略 → 结构”的第二层 **v0.6 策略递归**：把运行时参数收敛为版本化策略包，以不可改写的宪法层约束可调范围，用冻结验证集和严格提升门禁决定候选策略能否被接受；接受后仍走现有 Git 提交与批次回滚机制。

## What Changes

- 新增策略工作区 `.work/policy/`：
  - `constitution.json`：宪法层 `constitution-v1`，声明不变量与参数边界，带 checksum 篡改检测；
  - `validation-set.json`：冻结验证集，含 24 条查询用例与 14 条审核用例，带 checksum；
  - `active.json` 与 `versions/<policy_id>.json`：生效策略包与历史版本快照；
  - 候选策略存 `.work/state/policy-candidates/<policy_id>.json`，策略事件追加到 `.work/state/policy-events.jsonl`。
- 新增 `src/lib/policy-config.mjs`：默认策略配置与旧硬编码完全一致，提供 `loadActivePolicyConfig(workDir)` 读取生效策略，文件缺失时回退默认值。
- 新增 `src/lib/policy.mjs`：
  - 纯函数评估 `evaluatePolicyOnValidationSet` 与严格提升比较 `comparePolicyEvaluations`；
  - 生命周期 `proposePolicy → validatePolicyCandidate → acceptPolicy`，支持 `proposeAutoPolicy` 自动探索单参数变体并选择严格提升且改动最小的候选；
  - 信号聚合 `collectPolicySignals` 读取审核、交互、候选、账本与批次摘要作为提案证据；
  - 接受策略时写入 active/versions、追加 `wiki/log.md`、生成一个 Git commit 与 `kind: "policy"` 批次；旧版本标记 `superseded`；`rollbackBatch` 可回滚并恢复上一版本。
- 新增 CLI `npm run policy -- status|list|propose|validate|accept`，支持 `--changes`、`--auto`、`--candidate`、`--work`、`--json`，错误使用中文并返回非零。
- 运行期接入：
  - `query()` 使用策略的 `query.coverage_threshold`；
  - `autoReview()` 使用 `review.auto_threshold`、`review.auto_risks`，高风险候选始终必须人工审核；
  - `confidenceParts`/`buildCandidates` 使用策略置信度权重与候选上限；
  - `gateCandidate`/`gateCandidates` 使用策略门禁限额与备注最小长度；
  - 交互查询缺口与备注捕获使用策略阈值与最小长度。
- 默认策略行为与 v0.5 保持一致；现有测试、demo 指标、真实 `.work` 基线不被破坏。

## Capabilities

### New Capabilities

- `policy-constitution`: 宪法层不变量、参数 knob 边界、checksum 篡改检测与提案/接受时的硬拦截，高风险自动审核与危险配置不可通过策略修改。
- `policy-validation`: 冻结验证集构造与 checksum 防篡改、默认策略基线评估、严格提升规则（得分提升且无指标回退、无安全违规）、候选验证状态机。
- `policy-lifecycle`: 策略提案、自动探索、验证、接受、版本快照、Git 审计提交、`kind: "policy"` 批次与现有回滚机制复用。
- `policy-runtime`: 运行时查询、审核、候选、门禁与交互读取生效策略参数，且缺省回退与旧硬编码一致。

### Modified Capabilities

- `retrieval-qa`: 覆盖判定阈值从硬编码改为读取生效策略，默认值不变，查询结构不变。
- `candidate-review`: 自动审核阈值与风险范围从硬编码改为读取生效策略，高风险仍强制人工。
- `gap-detection` 相关候选/门禁限额与备注长度改为读取生效策略，默认阈值保持一致。

## Impact

- 代码：新增 `src/lib/policy-config.mjs`、`src/lib/policy.mjs`、`src/commands/policy.mjs`、`tests/policy.test.mjs`；修改 `src/lib/state.mjs`、`src/lib/query.mjs`、`src/lib/review.mjs`、`src/lib/candidates.mjs`、`src/lib/gates.mjs`、`src/lib/interactions.mjs`、`package.json`、`README.md`、`docs/DESIGN-NOTES.md`。
- 数据：`.work/policy/` 与 `.work/state/policy-candidates/` 为新增运行时目录；`ensureWork` 为新旧工作区初始化/补建策略工作区；`fixtures/sandbox/` 不预置策略候选。
- 依赖：保持零运行时依赖与离线默认；验证集由现有 fixtures 与查询评测确定性生成。
- 兼容性：默认策略配置与 v0.5 硬编码一致；现有 63 项测试与 demo 指标保持通过；未授权不修改真实 `.work`。
