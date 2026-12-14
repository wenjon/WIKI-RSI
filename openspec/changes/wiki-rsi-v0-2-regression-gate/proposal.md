# Proposal

## Why

v0.1 在批次提交之后才计算终态指标，发现指标下降只能人工回滚；一条看似通过门禁的补丁仍可能悄悄降低查询命中率或修复率。v0.2 需要把“评测”提前到提交之前，让回归成为应用门禁的一部分，而不是事后报告。

## What Changes

- 新增回归策略 `state/policy.json`：默认检查查询命中率与缺陷修复率，允许配置指标、方向和容差。
- 新增应用前回归预检：在临时副本中实际应用候选、重算终态指标，再与当前最新指标比较；预检不触碰正式工作区、不产生正式 Git 提交。
- 指标下降（超过容差）时拒绝正式应用，候选保持“已通过”，返回逐项前后值、事件与可读原因；CLI、demo、HTTP 与 UI 都走同一预检。
- 预检通过后正常应用；批次 JSON 记录预检结果（指标、前后值、策略），控制台可审计。
- 基线缺失时按策略拒绝应用并提示先跑评测，避免“没有参照就放行”。
- 新增回归策略与预检的单测、HTTP/CLI E2E，并更新 README、设计说明与 OpenSpec。

## Capabilities

### New Capabilities

- `regression-gate`: 应用前的回归预检、策略配置、指标对比、阻断与审计证据；保证有害补丁不能进入正式 Wiki。

### Modified Capabilities

（无。v0.1 的主 specs 尚未同步；本变更以新增能力承载回归门禁的行为契约。）

## Impact

- 代码：新增 `src/lib/regression.mjs`；修改 `src/lib/state.mjs`（初始化策略）、`src/lib/pageops.mjs`（批次记录预检结果）、`src/lib/evaluate.mjs`（可复用的终态计算）、`src/commands/demo.mjs`、`apply.mjs`、`serve.mjs` 与 `src/ui/app.js`。
- 数据：`state/policy.json` 为可配置策略；临时预检目录用完即删，不进入 `.work` 审计链。
- 接口：`POST /api/apply` 在回归阻断时返回 409 与结构化 `regression` 证据；成功批次响应附带预检结果。
- 依赖：不新增依赖；临时副本使用 Node 内置 `fs.cpSync` 与 `mkdtemp`。
