# Spec Delta

## Purpose

让知识库按声明式节奏安排增量、夜间和深度扫描；默认手动模式不自动运行，人手改配置后无需重启即可激活，测试和演示结束后也不会留下真实调度。

## ADDED Requirements

### Requirement: 计划与执行分离

系统 SHALL 将扫描计划与扫描执行分成两个步骤。计划步骤 SHALL 只读取配置和调用方传入的当前时间，返回未来运行，不得执行扫描、写入页面或生成候选。执行 SHALL 由本地调度器、外部调度器或人工显式触发。

#### Scenario: 只读预览计划

- **WHEN** 用户请求未来若干次扫描计划
- **THEN** 系统返回计划条目和预算信息，且不执行扫描、不修改任何工作区文件

#### Scenario: 执行不被计划预览触发

- **WHEN** 用户只运行计划预览命令
- **THEN** 不产生扫描运行记录、锁文件、缺口或候选

### Requirement: 声明式扫描计划

系统 SHALL 从 `state/schedule.json` 读取扫描计划。配置 SHALL 包含 `mode`、IANA 时区、预览数量和任务列表；`mode` SHALL 只能是 `manual` 或 `active`，默认 `manual`。每个任务 SHALL 包含唯一 `id`、层级（`quick`/`nightly`/`deep`）、触发方式（`on_change`/`daily`/`weekly`）、启用状态、扫描范围、成本预算和是否需要 LLM；每日或每周任务 SHALL 包含 `local_time`，每周任务 SHALL 包含 `by_day`。默认计划 SHALL 包含增量、夜间全量和深度检查三层，其中增量默认 `50` 页、夜间默认 `2000` 页、深度默认关闭并声明 `max_llm_calls`。

系统 SHALL 拒绝非法 `mode`、未知层级、缺失固定触发时间、负数预算、非法预览数量和非法 IANA 时区。加载失败时 SHALL 保留上一份有效配置并报告错误，不得用坏配置启动扫描。

#### Scenario: 默认计划为手动模式

- **WHEN** 工作区没有自定义计划配置
- **THEN** 系统生成 `mode: manual`、`timezone: Asia/Shanghai`、`preview_count: 3` 的默认配置，包含 `incremental`、`nightly`、`weekly` 三个任务，且 `weekly.enabled=false`

#### Scenario: 关闭的任务不进入计划

- **WHEN** 用户将 `weekly` 的 `enabled` 设为 `false`
- **THEN** 预览结果不包含 `weekly` 的未来运行，其他任务不受影响

#### Scenario: 坏配置被拒绝

- **WHEN** 配置包含未知层级、负数页数预算或非法时区
- **THEN** 校验失败并报告具体字段，不把该配置用于调度

### Requirement: 计划计算与预览

系统 SHALL 使用配置中的 IANA 时区和调用方传入的当前时间计算每日或每周任务的下一次运行；预览结果 SHALL 包含下一次运行时间、层级、扫描范围、预算和是否需要 LLM。按变更触发的任务 SHALL 显示为事件驱动，不伪造固定时间。计划计算 SHALL 不依赖隐式系统时钟，以便用固定时间验证。

#### Scenario: 夜间任务落到下一个本地时间

- **WHEN** 当前时间为 2026-12-14 01:00（Asia/Shanghai），夜间任务配置为每日 02:30
- **THEN** 预览显示夜间任务的下一次运行是 2026-12-14 02:30（Asia/Shanghai）

#### Scenario: 周任务按周计算

- **WHEN** 周任务配置为每周日 03:30，当前时间为 2026-12-18 12:00（Asia/Shanghai）
- **THEN** 预览显示下一次运行是 2026-12-20 03:30（Asia/Shanghai）

#### Scenario: 变更任务不显示固定时间

- **WHEN** `incremental` 任务配置为 `trigger: on_change`
- **THEN** 计划显示该任务为事件驱动，`next_run` 为空

### Requirement: 默认不自动运行

在 `mode: manual` 时，系统 SHALL NOT 创建用于执行扫描的计时器或调度循环。`serve`、`demo`、测试和普通命令 SHALL NOT 自动运行扫描。允许监听配置文件变化以支持手动激活，但监听本身不得触发扫描。`enabled` 只表示任务可进入计划或被显式触发，不表示已经自动运行。

#### Scenario: 控制台默认不启动扫描

- **WHEN** 用户启动 `serve` 且配置为 `mode: manual`
- **THEN** 控制台只读取现有状态和计划，不启动扫描，也不创建执行扫描的计时器

#### Scenario: 默认模式不自动扫描

- **WHEN** 工作区保持默认 `manual` 配置且没有任何显式触发
- **THEN** 不写扫描运行记录、页面、候选或批次

### Requirement: 手动激活即时生效

运行中的调度器 SHALL 监听 `state/schedule.json` 的变化。配置改为 `mode: active` 后，系统 SHALL 在不重启进程的情况下重新加载配置并启动调度；已经到期的任务 SHALL 在下一次调度检查时执行。配置改回 `manual` 后，系统 SHALL 立即停止执行扫描的计时器，但保留已完成记录。无效配置 SHALL 保留上一份有效配置并报告错误。

#### Scenario: 改为 active 后无需重启

- **WHEN** 控制台以 `manual` 启动后，用户把配置改为 `mode: active` 且夜间任务已到期
- **THEN** 不重启控制台，调度器在下一次检查时启动并执行一次夜间扫描

#### Scenario: 改回 manual 停止执行

- **WHEN** 调度器处于 `active`，用户把配置改回 `mode: manual`
- **THEN** 系统停止后续自动扫描，但已经写入的运行记录保留

#### Scenario: 无效配置不生效

- **WHEN** 用户写入缺少时区或包含非法层级的计划配置
- **THEN** 系统保留上一份有效配置并报告错误，不用坏配置启动扫描

### Requirement: 只读预览与显式触发入口

系统 SHALL 提供只读计划入口 `npm run schedule:plan` 和 `GET /api/schedule`；两者 SHALL 只返回配置、计划、运行状态和最近运行记录，不得执行扫描、写运行记录或修改页面。系统 SHALL 提供显式执行入口 `npm run scan -- --tier <tier> --trigger <source>` 和 `POST /api/scan`；显式执行 SHALL 只运行一次，不创建或启用计时器。

控制台 SHALL 提供只读“扫描计划”页，展示模式、计时器状态、下一次运行、预算和最近运行；该页 SHALL NOT 提供切换 `active` 或编辑配置的控件，避免误触自动运行。

#### Scenario: 计划命令不产生记录

- **WHEN** 用户运行 `npm run schedule:plan`
- **THEN** 输出计划与预算，且不新增 `scan-runs.jsonl`、锁、缺口或候选

#### Scenario: 显式扫描只运行一次

- **WHEN** 用户运行 `npm run scan -- --tier nightly --trigger manual`
- **THEN** 系统执行一次扫描并写入一条运行记录，不创建计时器

#### Scenario: 控制台计划页只读

- **WHEN** 用户打开控制台“扫描计划”页
- **THEN** 页面展示当前配置和最近运行，不提供激活或编辑配置的控件

### Requirement: 运行锁与执行记录

系统 SHALL 在每次扫描启动前获取独占锁，并在 `.work/state/scan-runs.jsonl` 追加运行记录。运行记录 SHALL 包含运行 id、层级、触发来源、计划/开始/结束时间、状态、扫描计数、预算消耗、截断标记和错误。已有未过期锁时，新的触发 SHALL 被跳过或拒绝并记录；失败 SHALL NOT 标记为成功，扫描 SHALL NOT 自动应用候选。

#### Scenario: 成功扫描留下记录

- **WHEN** 夜间扫描成功完成
- **THEN** 运行记录包含 `status=success`、层级、结束时间和扫描计数，页面和候选可被审核但不会自动应用

#### Scenario: 重叠触发被跳过

- **WHEN** 上一次扫描仍持有锁，第二次触发同一层级
- **THEN** 系统不启动第二次扫描，并追加一条跳过或拒绝记录

#### Scenario: 失败不会静默成功

- **WHEN** 扫描中途失败
- **THEN** 运行记录状态为失败并保留错误信息，不得标记为成功或自动应用候选

### Requirement: 分层成本预算

扫描计划 SHALL 为每个层级声明成本预算。增量任务 SHALL 只处理变更页面及其反链，单次默认不超过 50 页；夜间全量任务 SHALL 只做确定性检查且不调用 LLM；深度任务 SHALL 默认关闭，启用时必须声明 LLM 调用上限。系统 SHALL 跳过内容哈希未变化的页面，并在达到页数预算时停止并记录截断状态。

#### Scenario: 夜间任务不调用 LLM

- **WHEN** 夜间全量任务执行
- **THEN** 本次运行不产生任何 LLM 调用费用

#### Scenario: 超出预算停止

- **WHEN** 可用页面数超过该任务单次页数预算
- **THEN** 系统在预算处停止扩展扫描范围，记录已扫描数量和截断状态

#### Scenario: 未变化页面跳过

- **WHEN** 页面内容自上次成功扫描后未变化
- **THEN** 系统在运行记录中计入跳过数量，避免重复深度检查

#### Scenario: 增量扫描收窄范围

- **WHEN** 增量任务存在上次成功运行的 `head_after`，且自该提交以来只有部分页面变化
- **THEN** 系统只处理变更页面及其反链；没有成功运行历史时退回全量
