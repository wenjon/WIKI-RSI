# Proposal

## Why

当前低风险检测、候选生成和应用都靠人手动触发（`demo` / `detect` / `propose` / `apply`），没有可预期的刷新节奏。真实知识库需要“过夜巡检、按变更补扫”的能力，但如果演示默认就启动定时器，会让本地环境变成后台常驻服务，增加资源占用、并发和不可控的副作用。

因此需要一套**默认不自动运行、显式激活即可工作**的扫描调度：计划可预览；人手改配置后无需重启即可生效；演示默认保持手动模式，不留下真实定时任务。真实部署可以继续由本地调度器或外部调度器触发。

## What Changes

- 新增声明式扫描计划 `state/schedule.json`：按层级声明 `incremental`、`nightly`、`weekly` 任务的触发方式、扫描范围、预算和启用状态；默认 `mode: manual`。
- 新增纯函数计划器：根据固定时区和当前时间计算未来若干次运行，只读、无副作用、可单测；不依赖 cron 解析库。
- 新增只读计划预览入口：CLI 与控制台能展示“下一次何时扫、扫什么、最多花多少、是否需要 LLM”，预览本身不执行扫描、不写页面。
- 新增可选本地调度器：默认 `manual` 不创建计时器；人手把配置改为 `mode: active` 后，运行中的控制台会通过 `fs.watch` 重新读取配置并启动调度，无需重启；改回 `manual` 立即停止。
- 新增扫描执行层：按层级执行检测、生成候选、写运行记录；运行前加锁，失败/截断/跳过都有记录；扫描不自动应用候选。
- 明确**默认不在进程内启动定时器**：`serve`、`demo`、测试和普通命令在 `manual` 模式下不创建调度循环；`active` 是显式选择，且不改变演示默认值。
- 定义外部执行边界：外部调度器（系统 cron、Windows 任务计划、CI、服务端 job）也可以调用扫描命令；本地 `active` 与外部触发共用同一套锁和运行记录。
- 定义分层成本预算：夜间只做确定性全量巡检、不调用 LLM；增量按脏页和反链范围；深度语义检查默认关闭、按周或按需启用。
- 新增计划、调度器、扫描执行、成本预算和手动激活的规格、设计、测试任务；测试完成后不把真实调度留在运行状态。

## Capabilities

### New Capabilities

- `scan-scheduling`: 声明式扫描节奏、纯函数计划计算、计划预览、可选本地调度器、外部触发边界、运行记录与成本预算；核心约束是“默认不自动运行、手动激活即可工作”。

### Modified Capabilities

（无。v0.1 的主 specs 尚未同步；本变更以新增能力承载扫描调度的行为契约。）

## Impact

- 代码：新增 `src/lib/schedule-defaults.mjs`（默认三层计划）、`src/lib/schedule.mjs`（配置、校验与纯函数计划）、`src/lib/scheduler.mjs`（可选调度器与热加载）、`src/lib/scanner.mjs`（扫描执行）、`src/commands/schedule-plan.mjs`、`src/commands/scan.mjs`；修改 `src/lib/state.mjs`、`src/commands/serve.mjs`、控制台、README 与测试。
- 数据：新增 `state/schedule.json`（计划配置）、`state/scan-runs.jsonl`（执行记录）与 `state/scan.lock`（短时锁）；计划预览不写任何文件。
- 运行时：不新增依赖；默认 `manual` 不创建计时器，`active` 时由本地调度器按 15 秒检查运行，可随时改回 `manual`。
- 接口：新增只读 `GET /api/schedule`、显式 `POST /api/scan`；CLI 提供 `schedule:plan` 与 `scan`。现有审核/应用/回归接口不变。
- 验证：`npm test` 覆盖计划、默认不运行、热加载、扫描锁/预算/增量、CLI 和 HTTP 接口，共 38 项；测试使用临时工作区并在 `finally` 中停止调度器。
