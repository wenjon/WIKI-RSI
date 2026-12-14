# Tasks

## 1. 策略与状态

- [x] 1.1 `state.mjs` 初始化 `state/policy.json`（缺省不覆盖），包含 enabled、metrics、tolerance、require_baseline、directions。
- [x] 1.2 新增 `src/lib/regression.mjs`：`loadRegressionPolicy`、`detectRegression`，支持 higher/lower、容差、未知/缺失指标。
- [x] 1.3 单测覆盖默认策略、方向、容差、未知/缺失指标，以及“持平/改善放行、下降阻断”的判定。

## 2. 隔离预检

- [x] 2.1 实现 `previewRegression(workDir)`：复制工作区到临时目录，调用 `applyApprovedBatch` 与 `recomputeFinalReport`，读取临时 `reports/final.json`，compare 当前最新指标，finally 删除临时目录。
- [x] 2.2 参照指标读取顺序 `reports/final.json` → `reports/baseline.json`；缺失且 `require_baseline` 时抛可读错误。
- [x] 2.3 预检不得修改正式工作区、候选状态、批次与 Git HEAD；单测断言。

## 3. 应用入口

- [x] 3.1 新增 `applyWithRegressionGate(workDir, opts)`：预检通过后调用 `applyApprovedBatch`；失败抛出 `REGRESSION_BLOCKED` + `regression` 结构。
- [x] 3.2 `applyApprovedBatch` 批次记录支持 `regression` 字段；成功批次含预检策略与指标快照。
- [x] 3.3 `demo.mjs`、`commands/apply.mjs`、`serve.mjs` 的 apply 改为共用门禁；阻断事件 `regression_blocked`、放行事件 `regression_pass`。
- [x] 3.4 `POST /api/apply` 对 `REGRESSION_BLOCKED` 返回 409 + `regression`，其他错误仍 400。

## 4. 控制台

- [x] 4.1 `app.js` 的安全 API 错误读取结构化详情；应用 409 时 toast 展示下降指标。
- [x] 4.2 批次历史卡片展示“回归预检通过/未记录”与受检指标关键值。
- [x] 4.3 浏览器实测：预检通过的应用 toast、历史卡片；策略阻断时页面不变且提示可读。

## 5. 测试与文档

- [x] 5.1 新增 `tests/regression.test.mjs`：临时 demo 批准候选；自定义 `pending_count` 反方向策略制造阻断，断言页面 16、候选 approved、无批次、事件存在；默认策略放行，页面 17、报告 applied_count 13、批次含 regression。
- [x] 5.2 扩展 `tests/server.test.mjs`：apply 成功响应含 `regression.passed`；策略阻断时 API 409 且页面不变。
- [x] 5.3 README / DESIGN-NOTES 记录策略文件、预检行为、阻断语义与“单人本地”边界。
- [x] 5.4 全量 `npm test` 与 `openspec validate wiki-rsi-v0-2-regression-gate --strict`、`openspec validate --all --strict`。
- [x] 5.5 `npm run demo` 恢复干净 `.work`，浏览器检查最新 UI，必要时重截 `docs/screenshot-review.png`。

## Workflow follow-up

- 归档本变更需用户确认实现效果后执行。
