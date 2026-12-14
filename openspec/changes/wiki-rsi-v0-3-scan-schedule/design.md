# Design

## Context

现有链路是人工触发的确定性全量扫描：读页面、术语表、来源，评测固定查询集，生成缺口和候选；不调用 LLM。控制台只读展示，应用仍走审核和回归门禁。演示数据 16 页 / 24 条查询，运行时零依赖。

用户需要“计划能力真实存在、测试通过，但测试结束后不真的启动定时任务，人手改配置后能立即投入运行”。因此默认配置必须是手动模式；调度器只在显式 `active` 时创建计时器，并且要能感知配置文件变化。

## Goals / Non-Goals

**Goals:**

- 声明式配置三层扫描：增量、夜间、周深度。
- 纯函数计划器：给配置和当前时间，返回下一次/未来运行，不产生副作用。
- 可选本地调度器：默认 `manual` 不创建执行计时器；`active` 时才运行。
- 配置热加载：人手动把 `mode` 改为 `active` 后，无需重启即可生效；改回 `manual` 立即停止。
- 真实扫描执行：生成缺口/候选、加锁、写运行记录、预算截断；不自动应用。
- CLI、HTTP 和只读计划面板可预览，不触发执行。
- 测试覆盖计划、默认不运行、激活、扫描、锁和预算；测试结束不留真实调度。

**Non-Goals:**

- 不实现 LLM 深度语义检查；`weekly` 默认关闭，启用但未配置 LLM 时只记录跳过。
- 不安装系统 cron、Windows 任务计划或常驻服务；外部调度器只作为可选调用方。
- 不改变候选审核、批次应用和回归门禁的语义。
- 不在测试或交付后把 `.work` 改成 `active`。

## Decisions

### D1. 计划与执行仍然分离，但执行可以是本地调度器

```text
state/schedule.json
        │
        ├─ planSchedule(config, now) ──► CLI / GET /api/schedule / UI 计划面板
        │
        └─ scheduler（仅 active）
              ├─ 每 15 秒检查到期任务
              └─ runScan(tier, trigger)
                    ├─ 锁
                    ├─ 检测 / 缺口 / 候选
                    └─ scan-runs.jsonl
```

计划器不写文件；调度器只负责“何时触发”，扫描器只负责“做什么”。两者可以分别测试。

**替代方案：** 只做外部 cron，不做本地调度器。这样无法在控制台运行中热加载配置，不能满足“手动改完立即可用”，不选。

### D2. 默认 `manual`，`active` 是显式选择

`state/schedule.json` 顶层：

```json
{
  "schedule": {
    "mode": "manual",
    "timezone": "Asia/Shanghai",
    "preview_count": 3,
    "jobs": [
      {
        "id": "incremental",
        "tier": "quick",
        "trigger": "on_change",
        "debounce_minutes": 10,
        "enabled": true,
        "scope": "dirty-pages",
        "requires_llm": false,
        "budget": { "max_pages": 50, "max_minutes": 5, "max_llm_calls": 0 }
      },
      {
        "id": "nightly",
        "tier": "nightly",
        "trigger": "daily",
        "local_time": "02:30",
        "enabled": true,
        "scope": "deterministic-full",
        "requires_llm": false,
        "budget": { "max_pages": 2000, "max_minutes": 10, "max_llm_calls": 0 }
      },
      {
        "id": "weekly",
        "tier": "deep",
        "trigger": "weekly",
        "by_day": "SUN",
        "local_time": "03:30",
        "enabled": false,
        "scope": "deep-semantic",
        "requires_llm": true,
        "budget": { "max_pages": 100, "max_minutes": 30, "max_llm_calls": 100 }
      }
    ]
  }
}
```

- `manual`：不创建执行扫描的计时器；允许 `fs.watch` 监听配置，以便改 `active` 后立即加载。
- `active`：创建调度计时器；只对启用且带固定时间的任务触发，事件驱动任务仍需外部/人工触发。
- `enabled` 只表示任务可进入计划/可被触发，不表示已经运行。
- 配置校验拒绝非法 `mode`、未知层级、缺失 `local_time`、负数预算、非法 `preview_count` 和非法时区。

**替代方案：** `enabled: true` 即自动运行。这会重演“默认后台常驻”，不选。

### D3. 三层任务与预算

| 任务 | 触发 | 范围 | 默认预算 | LLM |
| --- | --- | --- | --- | --- |
| `incremental` | `on_change`（由外部变更事件或人工触发） | 上次成功扫描后的变更页 + 反链 | 50 页 / 5 分钟 | 否 |
| `nightly` | 每日 02:30 | 确定性全量 | 2000 页 / 10 分钟 | 否 |
| `weekly` | 每周日 03:30，默认关闭 | 深度检查（当前未接 LLM） | 100 页 / 30 分钟 / 100 次 LLM | 是 |

夜间不做昂贵分析、不调用 LLM；增量按脏页；深度默认关闭，避免默认成本。

### D4. 配置热加载

`serve` 启动 `createScheduler` 后：

1. 读取配置；`manual` 不创建计时器。
2. `fs.watch` 监听 `state/` 目录，只对 `schedule.json` 的变更去抖 150 ms 重载；避免单文件 watch 在部分平台失败。
3. 加载成功：更新内存配置；若 `active` 则创建/重置计时器，并立即检查一次到期任务；若 `manual` 则清除计时器。
4. 加载失败：保留上一份有效配置，记录 `last_error`，不启动坏配置。
5. 计时器每 15 秒检查一次；同一任务同一到期时间只触发一次（内存记录已触发的到期时间），锁再兜底跨进程重叠。

因此“人手动改定时”在控制台运行中会被自动发现，不需要重启。若控制台没运行，下次启动时按配置直接生效。

### D5. 扫描执行

`runScan(workDir, { tier, trigger, now })`：

- 读取任务并检查 `requires_llm`；未配置 LLM 的深度任务返回 `skipped`，不伪造成功。
- 获取 `state/scan.lock`：原子创建，含运行 id、pid、过期时间；已存在且未过期则返回 `skipped` 并记录。
- 加载 store/glossary/index/query；执行现有检测器。
- `quick` 用上次成功运行记录的 `head_after` 取 `git diff`，得到变更页面和反链；无历史时退回全量。
- `nightly` 全量；按 `max_pages` 截断范围，记录 `truncated`。`pages_scanned` 只计本次实际检查的页面，未变化页面计入 `pages_skipped`。
- 生成候选时跳过已有 `gap_id` 的候选，避免覆盖人工待审；新候选分配不冲突的 `cand-N`，全部保持 `pending`，不自动审核/应用。
- 合并缺口和候选，写运行记录 `state/scan-runs.jsonl`；记录包含 `run_id`、`tier`、`trigger`、`status`、`started_at`、`ended_at`、`pages_scanned`、`pages_skipped`、`candidates_created`、`truncated`、`budget`、`error` 和前后 Git HEAD；失败也写 `failed` 并保留错误。
- 释放锁；不修改页面，不提交 Git。

### D6. 预览与触发入口

- `npm run schedule:plan`：打印 JSON/表格，只读。
- `npm run scan -- --tier nightly --trigger manual`：显式执行一次，不创建计时器。
- `GET /api/schedule`：返回配置、计划、运行状态和最近运行记录，只读。
- `POST /api/scan`：显式触发一次；供脚本/测试使用，不自动重复。
- 控制台新增只读“扫描计划”页：展示模式、计时器状态、下一次运行、预算、最近运行；不提供编辑或激活控件，避免误操作。

### D7. 时间计算

- 用 `Intl.DateTimeFormat` 获取 IANA 时区的本地年月日时分，再用偏移修正得到 UTC 时间，不依赖 cron 库。
- 支持每日和每周固定本地时间；`on_change` 不伪造时间。计划器以纯函数接收 `now`，不读取隐式系统时钟。
- 每日/每周按目标时区的本地日期和时间计算；当前测试覆盖 `Asia/Shanghai`（无夏令时）。DST 边界的“不存在本地时间”采用偏移归一化，不额外伪造一次运行。

## Implementation Map

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 默认计划 | `src/lib/schedule-defaults.mjs` | 三层任务、预算、手动模式和时间区默认值 |
| 配置/计划 | `src/lib/schedule.mjs` | 读取、校验、`planSchedule` 与每日/每周下一次运行 |
| 调度 | `src/lib/scheduler.mjs` | manual/active、15 秒计时器、`fired` 去重、热加载、`stop` |
| 扫描 | `src/lib/scanner.mjs` | 锁、运行记录、检测、候选合并、预算、增量 diff |
| 命令 | `src/commands/schedule-plan.mjs`、`src/commands/scan.mjs` | 只读预览、显式执行 |
| 服务/UI | `src/commands/serve.mjs`、`src/ui/app.js`、`src/ui/index.html` | `/api/schedule`、`/api/scan`、只读计划页 |
| 测试 | `tests/schedule.test.mjs` | 计划、配置、扫描、锁、预算、热加载、CLI、HTTP |

验证命令：

```bash
npm test
openspec validate wiki-rsi-v0-3-scan-schedule --strict
```

最终验证：`npm test` 38/38 通过；`openspec validate --all --strict` 3/3 通过；`.work` 保持 `mode: manual`，无扫描锁和运行记录。

## Risks / Trade-offs

| 风险 | 缓解 |
| --- | --- |
| 测试或交付后留下真实定时器 | 默认 `manual`；测试每个 scheduler 都在 `finally` 中 `stop()`；静态检查无 cron 依赖 |
| 人改配置后不生效 | `fs.watch` + 去抖重载；加载成功后立即检查一次到期任务 |
| 坏配置导致控制台崩溃 | 保留上一份有效配置，记录错误，继续提供只读状态 |
| 重复扫描/重叠运行 | 调度器任务级 in-flight 标记 + 文件锁 + 运行记录 |
| 扫描覆盖人工待审候选 | 按 `gap_id` 去重，只追加新候选，不删除 pending/approved |
| 预算截断被误认为扫完 | 运行记录写 `truncated=true` 和预算消耗，计划页明确显示 |
| 夜间仍被 LLM 成本拖累 | 夜间 `requires_llm=false` 且扫描器不调用 LLM；深度默认关闭 |
| 配置页误触自动运行 | 计划页只读；`active` 只能通过配置文件或显式触发改变 |

## Migration Plan

- `ensureWork` 为旧工作区补 `state/schedule.json`，默认 `mode: manual`；不改页面、候选和批次。
- `serve` 启动调度器但默认不创建计时器；现有演示行为不变。
- 测试使用临时工作区并显式 `stop()`，不会把 `.work` 切到 `active`。
- 回滚：删除计划配置/命令即可回到纯手动 `demo`/`detect`；没有数据迁移。

## Open Questions

- 真实部署时本地调度器还是外部 cron 承担夜间任务？两者共用同一扫描命令和记录，可在部署前决定。
- 深度任务接入 LLM 后按调用次数还是 token 计费？先保留 `max_llm_calls`，后续可加 token 上限。
