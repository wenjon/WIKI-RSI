# 阶段 B 任务清单

> 约定：每个任务组完成即跑 `npm test`，组末提交；B1 全绿后才开 B2。默认状态全部未完成，实现后回勾并在提交说明写明验收命令。

## 1. B1：空间配置与 CLI（D1–D2）

- [x] 1.1 新增 `src/lib/spaces-config.mjs`：读写/校验 `state/spaces.json`，`version/mode/external_roots/spaces` schema，`kind` 与路径一致性、`realpath` 防环、外部根锚点；默认不创建文件。
- [x] 1.2 模式解析：`spaces.mode` 缺省 `single`；`auto` 只用于推荐；`aggregated/full` 报 `SPACE_MODE_UNSUPPORTED`；`single` 下不创建 spaces.json。
- [x] 1.3 新增 `src/commands/spaces.mjs` + `package.json` 脚本：`status`、`advise`、`init/register`、`audit --json`、`verify`、`repair`（只生成候选）；`--json` 输出固定结构。
- [x] 1.4 `spaces status` 输出生效模式、预算、外部挂载与降级；`advise` 只给推荐与理由，不写配置。
- [x] 1.5 测试 `tests/spaces-config.test.mjs`：默认零文件、schema 校验、越界/外部根、auto 不生效、单测 CLI JSON。

## 2. B1：契约审计与修复（D3）

- [x] 2.1 新增 `src/lib/spaces-audit.mjs`：解析 index 受管区块（复用 `extractSpacesBlock`），枚举文件系统子空间，双向比对，输出 `code/path/message/fix`；只读。
- [x] 2.2 实现 B1 错误码：BARE_INDEX / INVALID_ENTRY / PATH_ESCAPE / DUPLICATE / STALE / MISSING / CROSS_BOUNDARY / UNREGISTERED_MOUNT / ATTRIBUTE_INVALID / CYCLE_OR_ALIAS / EXTERNAL_UNHEALTHY / UNREADABLE / TOO_SMALL。
- [ ] 2.3 `spaces repair` 把审计差异生成为受管区块修复候选，复用白名单门禁与批次；审计零写入断言。→ **B1 降级完成**：候选写入 `state/spaces-repair/<candidate>.json` 且 `applied:false`、`integration:"pending_gate_and_batch"`，未接批次/回滚，不写 `index.md`；该项保持未勾。
- [x] 2.4 测试 `tests/spaces-audit.test.mjs`：正常子库、缺条目、重复、越界、坏标记、外部挂载未登记、修复候选可回滚。→ 已覆盖前六类与候选生成/零写入；回滚随 2.3 降级。

## 3. B1：目录递归查询与根投影（D4–D5）

- [x] 3.1 `query.mjs` 增加 `directory` 路由：根优先、有界 best-first 下钻直接子空间，现场确定性摘要，不落盘；`single` 旧路径不变。
- [x] 3.2 结果附 `space_id`、路由 trace（访问节点数/截断/stop_reason）；外部空间默认不进入，显式开启附 `external_degraded`。
- [x] 3.3 根投影：决策窗口/门户合并各空间只读投影，前缀去重，缺失空间 `partial=true`；`spaces scan --all` 串行 + 双锁 + `skipped_locked`。
- [x] 3.4 测试 `tests/spaces-directory.test.mjs`：单空间基线不变、下钻命中、预算截断、外部降级、根投影 partial、scan 扇出锁跳过。

## 4. B1：使用事件与检测器（D6–D7）

- [x] 4.1 新增 `src/lib/usage-events.mjs`：`recordUsage(event)` 白名单校验、脱敏/哈希、`event_id` 确定性生成与去重、只追加、失败隔离；`usage.enabled=false` 零文件。
- [x] 4.2 新增 `state/usage-config.json` schema（enabled、retention_days、sample_rate、min_support、空间范围）；未显式开启不创建。
- [x] 4.3 新增 `src/lib/usage-detectors.mjs`：覆盖缺口/内容错误/系统问题/元反馈分流，确定性聚类与阈值，输出 `views/usage/` 三类文件 + 合并 gaps-live。
- [x] 4.4 埋点接入 `/api/query/agent`、`/api/query/joint`、`/portal`（经 `/api/query`）、`agent-loop`、CLI 查询出口；关闭时零行为变化。
- [x] 4.5 测试 `tests/usage-events.test.mjs`：零文件、7 类字段白名单、敏感字段不落盘、event_id 去重、失败隔离、夹具回放逐字节一致。

## 5. B1：最小运营大盘（D8）

- [x] 5.1 新增 `src/lib/ops-metrics.mjs`：8 个指标计算，复用 G9 采纳率与 `computeDecisionAdoption`；每个指标带分子/分母/窗口/定义版本/insufficient_data。
- [x] 5.2 输出 `views/ops/manifest.json/adoption.json/quality.json/summary.md`，checksum、`data_cutoff`、`partial`、幂等与 stale；`ops.min_cohort=5` 抑制。
- [x] 5.3 新增 `dashboard` 命令（`src/commands/dashboard.mjs`）与 `usage report/mine`；`GET /api/dashboard` 只读 + ACL；无视图返回 `built:false`。
- [x] 5.4 测试 `tests/ops-dashboard.test.mjs`：分母 0 为 null、小样本抑制、ACL 过滤、幂等重建、按事件去重防刷。

## 6. B1：演示开关、文档与验收

- [ ] 6.1 `demo:profile` 写入 demo/judge 显式配置并建夹具子空间，不改默认基线；关闭配置删除/恢复零文件路径。→ **B1 部分完成**：写入 `state/demo-profile.json`（嵌套 spaces/usage/evolution 开关）、`state/evolution-config.json=assist`、`spaces.json` 与 `thermal-demo` 子空间；`--judge` 记录固定时钟与固定夹具说明，但未强制全链路逐字节回放（回放由 `tests/usage-events.test.mjs` 夹具覆盖）；仍缺“关闭配置删除/恢复零文件”专用命令。
- [x] 6.2 文档：README 命令与状态、v1.0 §15 B1 实施状态、§11 状态标注、§12 验收场景；不得把未实现命令写为已提供。
- [x] 6.3 验收：`npm test` 全绿、`npm run demo` 基线不变、`npm run demo:profile` 可跑、`openspec validate --all --strict`、B1 提交推送。→ 已完成并推送 `b86cbb4`；`npm test` 266/266、demo 16 页/22÷24/2 pending、profile 可跑、validate 13/13。
- [x] 6.4 代码评审自检：检查默认路径零额外文件、错误码与文档一致、敏感字段不落盘、无新增依赖。

## 7. B2：L2/L3 模板与业务成品（后续，B1 验收后）

- [ ] 7.1 L2 结构化偏好模板 1–2 个（profile JSON + 校验），L3 工作流配方模板 1–2 个（步骤/预算/停止条件），带 schema 与单测。
- [ ] 7.2 三类业务成品派生视图（案例分析报告/处理方案草案/技能或工作流包）到 `.work/views/deliverables/`，带 `deliverable_id` 与显式 `deliverable_feedback`。
- [ ] 7.3 影子/A-B 预登记：`eval/evolution-plans/` 固定对象、窗口、样本与护栏；样本不足显示 `insufficient_data`。
- [ ] 7.4 技能包末段：导出知识包/技能包（复用 A2 `knowledge-pack`），不承诺离线安装可观测。
