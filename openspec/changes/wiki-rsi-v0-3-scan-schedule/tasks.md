# Tasks

## 1. 计划配置与默认值

- [x] 1.1 在 `state.mjs` 增加 `schedule.json`、`scan-runs.jsonl`、`scan.lock` 路径，并由 `ensureWork` 生成默认 `mode: manual` 配置；验证新工作区有 incremental/nightly/weekly 三任务且 weekly 关闭
- [x] 1.2 实现计划配置读取与校验：拒绝非法 mode、未知 tier、缺失触发时间、负数预算和非法时区；验证坏配置保留上一份有效配置并返回明确错误
- [x] 1.3 在 README 记录 `state/schedule.json` 字段、manual/active 语义和手动修改方式；验证文档示例与默认配置一致

## 2. 纯函数计划器

- [x] 2.1 实现 `planSchedule(config, now, count)` 与每日下一次运行计算；验证 01:00 返回当天 02:30、03:00 返回次日 02:30（Asia/Shanghai）
- [x] 2.2 实现每周任务、`on_change` 事件任务、关闭任务和 `preview_count` 处理；验证周任务按周日计算、事件任务 `next_run=null`、关闭任务不出现
- [x] 2.3 为计划器补固定时间单测并验证纯只读：连续调用不改变文件、Git HEAD 或候选状态

## 3. 扫描执行

- [x] 3.1 实现 `state/scan.lock` 原子获取/释放与 `scan-runs.jsonl` 运行记录；验证成功/失败/锁冲突都写入记录，且锁冲突不执行检测
- [x] 3.2 实现夜间确定性扫描：加载上下文、检测缺口、生成候选并合并已有候选；验证不覆盖人工待审、不自动应用、页面数和 HEAD 不变
- [x] 3.3 实现增量扫描的脏页与反链范围：以最近成功运行的 `head_after` 做 Git diff，无历史时退回全量；验证只处理变更页相关缺口
- [x] 3.4 实现页数预算、截断标记和未变化页面跳过计数；验证超预算记录 `truncated=true`，未变化页面计入跳过
- [x] 3.5 新增 `npm run scan -- --tier ...` 显式执行命令，不创建计时器；验证 CLI 退出码、记录和候选结果

## 4. 本地调度器与热加载

- [x] 4.1 实现 `createScheduler`：manual 不创建执行计时器，active 创建；验证 `isRunning()`/计时器状态符合模式
- [x] 4.2 实现到期任务检查与执行：固定当前时间下夜间任务到期触发一次，同一任务不重复；验证扫描函数被调用且运行记录只有一条
- [x] 4.3 实现 `fs.watch` 配置热加载：运行中把配置从 manual 改为 active 后不重启即可启动，并立即检查到期任务；改回 manual 立即停止；验证坏配置保留旧配置
- [x] 4.4 在 `serve` 中集成调度器、`GET /api/schedule` 与 `POST /api/scan`，并在控制台新增只读“计划”页；验证默认 manual 时启动无执行计时器、API 只读、计划页可展示
- [x] 4.5 新增 `npm run schedule:plan` 只读预览命令；验证输出计划、预算和模式，且不写运行记录或候选

## 5. 集成与交付边界

- [x] 5.1 验证测试和演示结束后 `.work/state/schedule.json` 仍为 `manual`，`serve` 默认无扫描运行记录，进程内无执行计时器
- [x] 5.2 运行 `npm test` 与 `openspec validate wiki-rsi-v0-3-scan-schedule --strict`；验证全部通过且无新增依赖
- [x] 5.3 更新 README、设计说明和页面版本到 v0.3，说明默认手动、手动激活即时生效、测试后不保留真实调度；验证文档链接和命令可运行

## Workflow follow-up

- 实现完成并通过验证后，按项目流程归档本变更。
- 归档前确认 `.work` 没有被切到 `active`，也没有遗留扫描锁。
