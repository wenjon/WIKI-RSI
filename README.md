# Wiki RSI v0.4 交互捕获与实时缺口

**让知识库自己发现缺口，但改不改由人决定。**

这是一个可以本地跑起来的演示版：给它一个存在缺陷的小型汽车知识库，它会自己找出断链、缺失别名、过期来源、缺页术语、跨页冲突和覆盖不足，生成带证据的修改候选；低风险项按策略自动通过，高风险项停在治理控制台等人决定；通过后写入页面、生成 Git 提交和评测报告，一次点击就能回滚。v0.3 增加了默认手动的扫描计划；v0.4 再把工程师的真实提问、追问和备注接进闭环：低置信度提问自动生成实时缺口，备注先生成暂存候选，仍然要过门禁、人工审核和 Git。

> 说明：v0.1 用的是**合成沙箱数据**，不是真实量产知识库。它的目的不是证明"AI 能替人改 Wiki"，而是先把一条可审计的闭环跑通：**发现问题 → 生成提案 → 门禁校验 → 人工决策 → 写入 → 复测 → 回滚**。

公开仓库：<https://github.com/wenjon/WIKI-RSI>

---

## 1. 先看效果

```bash
# 1) 跑一遍完整闭环（约 1 秒，会重置沙箱）
npm run demo

# 2) 打开治理控制台
npm run serve
# 浏览器访问 http://127.0.0.1:8787

# 3) 只看扫描计划，不执行扫描
npm run schedule:plan

# 4) 显式跑一次夜间扫描（不创建计时器）
npm run scan -- --tier nightly --trigger manual

# 5) 直接看缺口报告（只读 API）
curl http://127.0.0.1:8787/api/gap-report
```

`npm run demo` 会依次做：

```text
重置沙箱 → 冻结真值（含校验和）→ 基线评测 → 六类缺口检测 → 生成候选
→ 九类门禁 → 自动/人工三态审核 → 回归预检（临时副本先演一遍）
→ 应用通过项（写页面 + Git commit）→ 终态复检 → 前后对比 → 写报告
```

一次标准运行的关键数字（每次重置后的基线提交会不同，指标不变）：

| 指标 | 基线 | 终态 |
| --- | --- | --- |
| 页面数 | 14 | 16 |
| 检出缺口 | 15 条 | 残差 5 条 |
| 候选提案 | 15 条 | — |
| 门禁拦截 | — | 1 条（未来版本提醒） |
| 自动通过 | — | 12 条 |
| 待人工审核 | — | 2 条（两个无来源缺页） |
| 查询 Top-3 命中率 | 20/24 = 83.3% | 22/24 = 91.7% |
| 缺陷召回率 | 100% | 100% |
| 缺陷修复率 | 0% | 10/14 = 71.4% |
| 过期页面已标记 | 0 | 2 |
| 回答引用覆盖率 | 100% | 100% |

报告会写到：

- `.work/reports/summary.md`：人看的总结
- `.work/reports/baseline.json` / `final.json` / `compare.json`：机读快照
- `.work/state/summary.json`、`gaps.json`、`gaps-final.json`：流程状态

![治理控制台：知识库盘点、治理漏斗与审核工作台](docs/screenshot-console-review.png)

---

## 2. 治理控制台

启动 `npm run serve` 后，控制台采用**左侧分组导航 + 右侧吸顶顶栏**：侧栏按「知识库盘点 / 治理工作台 / 知识资产树 / 缺口与交互 / 演进与评测」分组，所有计数和徽标都来自真实 `/api/state`、`/api/gap-report` 与 Git 状态；顶栏显示当前路径面包屑和扫描、应用操作。

### 2.1 首屏：先看清资产健康，再看治理流水线

- **知识库资产盘点**：活跃页、查询命中率、缺陷修复率、提案精确率四个指标；一条按健康状态着色的资产条；MOC、Playbooks、Domains、`_staging`、`_archive` 五层资产清单。点击目录会过滤审核队列。
- **防腐烂治理流水线**：从「扫描发现缺口」到「生成修订候选」「低风险自动通过」「待人工审核」的四段漏斗，并附复检命中、未覆盖查询、门禁通过、候选采纳率。下方常驻增量扫描与全量体检的调度状态；手动模式下明确显示「手动调度模式」。

### 2.2 分组导航与工作视图

| 导航分组 | 能做什么 |
| --- | --- |
| **知识库盘点** | 首屏展示资产健康与治理漏斗；MOC、Playbooks、Domains 三个目录入口可直接联动审核队列，选中层级后侧栏与面包屑同步高亮。 |
| **治理工作台** | 默认进入全部待审提案；「规则冲突 / 信息过期 / 暂存晋升」按真实候选 `operation` 过滤（标记冲突、标记过期或更新来源、新建页面）。左侧按风险分组队列：高风险待裁决、过期修订、暂存转正、常规修订、已处理记录；右侧是真实的 Markdown 红绿 Diff、门禁逐条结果、触发证据和引用影响面。操作有「批准并写入 Git」「修改后通过」「驳回并归档」；已写入项显示批次与提交，可跳到演进视图回滚。 |
| **知识资产树** | 左侧是带状态圆点的 MOC / Playbooks / Domains / `_staging` 文件树和搜索框；右侧是渲染后的 Wiki 正文与页面体检档案（更新时间、版本、被引用次数、检索命中、来源属性、最近修订）。`[[wiki-link]]` 可直接跳页。 |
| **演进与评测** | 左侧 Git 提交时间轴，右侧是基线 → 终态指标对比、只读扫描计划、批次回滚入口和检索验证。指标条同时标出基线位置和变化量，不只展示终值。 |
| **缺口与交互** | 左侧是合并扫描缺口与实时缺口的报告：总数/待补/已挂候选/已写入/来自交互统计，按状态和来源筛选，选中后展示“缺什么、为什么缺、建议从哪补”、证据与关联候选。右侧上方是提问/追问沙箱和备注捕获表单，下方是最近交互日志；文档入口显示 `state/interactions.jsonl`。 |

控制台只监听 `127.0.0.1:8787`，不对外网开放；所有写操作都走同一个本地 Git 沙箱，不接触真实仓库。

![知识库全景：文件树、Markdown 正文与页面体检档案](docs/screenshot-console-atlas.png)

![缺口与交互：缺口报告、诊断详情与工程师交互](docs/screenshot-console-gaps.png)

![评测与演进：Git 时间轴、指标趋势、扫描计划与检索验证](docs/screenshot-console-evolution.png)

### 2.3 交互捕获与缺口报告（v0.4）

“缺口与交互”分组把工程师现场信号接进治理流程，闭环是：

```text
工程师提问/追问 ──► interactions.jsonl
        │                   │
        │ coverage_gap      └─► 实时缺口 gaps-live.json
        ▼                            │
   缺口报告（扫描 + 实时）◄───────────┘
        │
        └─► 备注捕获 ──► 暂存候选 ──► 门禁 ──► 人工审核 ──► 追加章节 / 新建页 ──► Git
```

- **提问不会只停在沙箱里。** 每次提问都写入 `.work/state/interactions.jsonl`，保存原始文本、实际检索问题、置信度、证据覆盖、Top 页面和时间；追问会继承父问题，避免上下文丢失。
- **低置信度自动生成缺口。** 当查询返回 `coverage_gap=true`，系统创建实时缺口并合并重复提问：同一归一化问题只保留一个缺口，累计出现次数和关联交互。
- **缺口报告回答三个问题。** 每条缺口都有“缺什么 / 为什么缺 / 建议从哪补”，并展示证据、Top 页面、关联候选及其状态；报告是扫描缺口 + 实时缺口的只读投影，不缓存、不自动改状态。
- **备注不直接写 wiki。** 未选页面时生成高风险 `CREATE_PAGE` 草稿候选；选择已有页面时生成中风险 `APPEND_SECTION` 候选。候选保持 `pending`，先过白名单/目标页/保护页/备注内容/备注去重门禁，再进人工审核。
- **审核后仍然走 Git。** `APPEND_SECTION` 只向目标页正文末尾追加“工程师备注”章节和变更记录，不覆盖 frontmatter 或现有正文；批准后由现有批次应用流程写页面、回归检查并提交。

交互 API：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/interactions` | 记录 `query` / `followup` / `note`；备注返回候选和缺口 |
| `GET` | `/api/interactions` | 最近交互与实时缺口 |
| `GET` | `/api/gap-report` | 统一缺口报告，只读 |

```json
POST /api/interactions
{ "type": "query", "text": "12V 蓄电池亏电怎么排查" }
```

返回 `ok=true`、`interaction`、`result` 和可选的 `gap`。备注请求同理，只生成候选，不写页面。`GET /api/state` 也会带最近交互、实时缺口和 `gap_report`，控制台一次加载。

---

## 3. 它到底怎么工作

参考架构图：[docs/llm-wiki-architecture.png](docs/llm-wiki-architecture.png)（源文件 [.svg](docs/llm-wiki-architecture.svg)）。

```text
原始文档/术语表（fixtures，只读）
        │
        ▼
┌──────────────────────┐
│ 1. Wiki Kernel        │  页面 frontmatter、链接、别名、来源、版本状态
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 2. 检索问答           │  中文 bigram + 字段加权 BM25 + 引用抽取
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 3. 缺口检测           │  断链 / 别名 / 过期 / 缺页 / 冲突 / 覆盖不足
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 4. 候选生成           │  只允许 6 类白名单操作，禁止自由改写正文
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 5. 门禁校验           │  白名单、结构、目标页、来源、版本、保护页、备注…
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 6. 审核               │  通过 / 驳回 / 修改后通过（驳回必须给原因）
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 7. 回归预检           │  临时副本演一遍，指标下降就不让提交
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 8. 批次应用           │  写页面 + 重建索引 + log + 一个 Git commit
└──────────┬───────────┘
           ▼
┌──────────────────────┐
│ 9. 评测与回滚         │  冻结真值时序对比；git revert 一键回滚
└──────────────────────┘
```

### 九个关键设计决定

1. **先冻结真值，再检测。** `fixtures/sandbox/eval/defects.json` 有 14 条预埋缺陷和 SHA-256 校验和。检测器只能读页面/来源，不能读答案；评测时再加载真值，避免"对着答案写检测器"。
2. **禁止自由改写。** 候选操作只有 `ADD_ALIAS`、`REPLACE_LINK`、`UPDATE_SOURCE`、`MARK_STALE`、`ADD_CONFLICT`、`CREATE_PAGE` 和 v0.4 新增的 `APPEND_SECTION` 七种；自由正文改写不在白名单里，必须人来。`APPEND_SECTION` 只追加带交互来源的工程师备注章节，仍需审核。
3. **过期只标记，不自动改正文。** 来源过期时把页面标成 `stale` 并记录原因，正文修订留给人工，避免自动生成错误内容。
4. **未来版本提醒会被门禁拦住。** 沙箱里有一条 2027 年才生效的来源，检测器会提示"未来版本"，但 `effective` 门禁不会让它在 2026 年被应用，这是故意保留的误报，用来说明门禁不是摆设。
5. **回答必须带引用，证据不足就说不知道。** 证据覆盖率低于校准阈值（0.15）时返回 `coverage_gap`，而不是硬编一个答案。
6. **每批一个 Git commit，回滚就是 revert。** 应用与回滚都留痕，事件流、批次 JSON、页面 diff 都能审计。
7. **先预检，再提交。** v0.2 把待应用候选放到临时副本里真实演一遍并复算终态；查询命中率或修复率下降就阻断，正式工作区、候选状态和 Git 历史都不动。详见 [v0.2 提案](openspec/changes/wiki-rsi-v0-2-regression-gate/proposal.md)。
8. **扫描默认不自动跑，手动激活才生效。** v0.3 的计划配置默认 `mode: manual`，`serve`/`demo`/测试不会创建执行扫描的计时器；把 `state/schedule.json` 改成 `mode: active` 后，运行中的控制台会自动重载并在下一次检查时启动，改回 `manual` 立即停止。详见 [v0.3 提案](openspec/changes/wiki-rsi-v0-3-scan-schedule/proposal.md)。
9. **交互先记录，备注先提案。** v0.4 把提问、追问和备注当作使用信号，而不是直接写库：低置信度提问自动进缺口报告，备注转成待审核候选；所有正式写入仍走门禁、人工和 Git。详见 [v0.4 提案](openspec/changes/wiki-rsi-v0-4-interaction-capture/proposal.md)。

### 扫描计划（v0.3）

计划配置在 `.work/state/schedule.json`，默认三层：

| 任务 | 触发 | 范围 | 页数/时长预算 | LLM |
| --- | --- | --- | --- | --- |
| `incremental` | 内容变更事件或人工触发 | 变更页 + 反链 | 50 页 / 5 分钟 | 否 |
| `nightly` | 每日 02:30（Asia/Shanghai） | 确定性全量 | 2000 页 / 10 分钟 | 否 |
| `weekly` | 每周日 03:30，默认关闭 | 深度检查 | 100 页 / 30 分钟 / 100 次 | 是 |

工作方式：

- **计划可预览，预览不执行。** `npm run schedule:plan` 只读配置和当前时间，计算下一次运行；不写运行记录、缺口或候选。
- **默认手动。** `manual` 模式只保留配置监听，不创建扫描计时器；`serve` 启动时也不会自动扫描。
- **手动激活即时生效。** 控制台运行中把配置改为 `active`，调度器会重新加载并检查到期任务，无需重启；改回 `manual` 立刻停止后续自动扫描。
- **执行有锁和记录。** 每次扫描写 `.work/state/scan-runs.jsonl`，包含层级、触发来源、起止时间、扫描页数、候选数、截断和错误；重叠触发会被锁跳过。
- **只生成候选，不自动应用。** 扫描产生的候选保持待审，仍走人工审核、回归预检和 Git 批次流程。
- **测试结束不留下调度。** 测试使用临时工作区并显式停止调度器；交付时 `.work` 仍为 `manual`，没有真实定时任务。

配置字段（`.work/state/schedule.json`）：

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
        "enabled": true,
        "scope": "dirty-pages",
        "requires_llm": false,
        "debounce_minutes": 10,
        "budget": { "max_pages": 50, "max_minutes": 5, "max_llm_calls": 0 }
      }
    ]
  }
}
```

`mode` 只能是 `manual` 或 `active`；`timezone` 是 IANA 时区（默认 `Asia/Shanghai`）；`preview_count` 控制预览条数；每个 job 必须有唯一 `id`、已知 `tier`（`quick`/`nightly`/`deep`）、触发方式（`on_change`/`daily`/`weekly`）、`enabled`、`scope`、`requires_llm` 和正数预算。每日/每周任务还要 `local_time`，每周任务还要 `by_day`（`SUN`..`SAT`）。

### 置信度与审核策略

候选置信度由三个可复算分量合成：

```text
confidence = 0.45 × 证据强度 + 0.35 × 归因覆盖率 + 0.20 × 自洽性
```

演示策略（`src/lib/review.mjs`）：

- 门禁失败 → 直接驳回（原因 `gate_failed`）
- 高风险（例如"无来源新建页面"）→ 留在待人工队列
- 其余置信度 ≥ 0.70 → 自动通过，审核人记为 `auto-demo`
- 人工可驳回、可通过、可改 `proposed_value` 后通过

> **重要**：自动通过只用于演示闭环。真实环境应逐条人工确认，或把自动阈值、风险类型做成可配置策略。

### 回归预检（v0.2）

默认策略在 `.work/state/policy.json`：

```json
{
  "regression": {
    "enabled": true,
    "metrics": ["query_hit_rate", "repair_rate"],
    "tolerance": 0,
    "require_baseline": true
  }
}
```

- 每次应用前，系统把整个 `.work` 复制到临时目录，在副本里应用候选、复算终态；正式目录不动。
- 与当前最新终态比较（首次应用时与基线比较）；任一指标下降超过 `tolerance` 就拒绝提交，候选保持“已通过”，事件流记录 `regression_blocked`。
- 通过后正常应用，批次 JSON 记录 `regression.passed`、`metrics` 与策略快照；控制台历史卡片可见。
- 修改策略后重启 `npm run serve` 生效；没有基线报告时默认拒绝应用，先跑 `npm run demo` 或 `npm run eval`。

---

## 4. 常用命令

```bash
npm run demo                  # 重置 + 完整闭环 + 报告
npm run reset                 # 只重置沙箱到基线
npm run serve                 # 启动控制台（127.0.0.1:8787）
npm run query -- "颠簸路面底盘异响怎么排查？"
npm run eval                  # 只跑评测（需要已有状态）
npm run detect                # 只跑缺口检测
npm run propose               # 只生成候选 + 门禁
npm run apply -- --reviewer demo
npm run rollback -- --batch <batch-id>
npm run schedule:plan         # 只读查看未来扫描计划
npm run scan -- --tier nightly --trigger manual   # 显式扫描一次，不创建计时器
npm test                      # 46 个测试，含回归门禁、HTTP 控制台、扫描调度和交互捕获测试
```

运行环境：Node.js ≥ 20（本机验证为 v25.7.0），**零运行时依赖**，不需要 `npm install` 安装业务包。

应用/回滚会自动刷新终态报告；应用先过回归预检，指标下降会返回 409 并保持候选可审；回滚采用倒序（LIFO），越序请求会提示先回滚最新批次，回滚后的候选回到“已通过”可再次应用。

---

## 5. 目录结构

```text
.
├─ src/
│  ├─ lib/                核心库（无框架、可直接单测）
│  │  ├─ frontmatter.mjs  YAML 子集解析/序列化
│  │  ├─ store.mjs        页面加载、校验、链接/别名索引
│  │  ├─ glossary.mjs     来源与术语表、版本状态
│  │  ├─ tokenize.mjs     中文 bigram + 英文词
│  │  ├─ bm25.mjs         字段加权 BM25
│  │  ├─ query.mjs        检索、抽取式回答、覆盖率
│  │  ├─ detectors.mjs    六类缺口检测
│  │  ├─ candidates.mjs   候选生成、置信度
│  │  ├─ gates.mjs        门禁校验（白名单、结构、目标页、备注等）
│  │  ├─ review.mjs       三态审核
│  │  ├─ pageops.mjs      应用批次、Git、回滚
│  │  ├─ regression.mjs   回归策略、隔离预检、阻断
│  │  ├─ metrics.mjs      冻结真值、指标、报告
│  │  ├─ schedule.mjs     扫描计划配置、校验、纯函数计划器
│  │  ├─ scheduler.mjs    可选本地调度器、配置热加载
│  │  ├─ scanner.mjs      扫描执行、锁、运行记录、候选合并
│  │  └─ interactions.mjs 交互日志、实时缺口、备注候选、缺口报告
│  ├─ commands/           demo / serve / query / eval / detect / propose / apply / rollback / reset / scan / schedule-plan
│  └─ ui/                 控制台（原生 HTML/CSS/JS，无构建步骤）
├─ fixtures/sandbox/      合成知识库、来源、术语表、冻结真值、24 条查询
├─ tests/                 46 个 node:test 测试
├─ openspec/              OpenSpec 设计文档（变更 + 能力规格）
├─ docs/                  架构图、设计速读
└─ .work/                 运行时沙箱（自动生成，内含独立 Git 仓库）
```

---

## 6. 设计文档（OpenSpec）

所有设计思路都在 OpenSpec 里，代码只实现文档：

- [变更提案](openspec/changes/wiki-rsi-v0-1/proposal.md)
- [设计决策](openspec/changes/wiki-rsi-v0-1/design.md)
- [任务与验证](openspec/changes/wiki-rsi-v0-1/tasks.md)
- 能力规格：
  - [wiki-kernel](openspec/changes/wiki-rsi-v0-1/specs/wiki-kernel/spec.md)
  - [gap-detection](openspec/changes/wiki-rsi-v0-1/specs/gap-detection/spec.md)
  - [candidate-review](openspec/changes/wiki-rsi-v0-1/specs/candidate-review/spec.md)
  - [retrieval-qa](openspec/changes/wiki-rsi-v0-1/specs/retrieval-qa/spec.md)
  - [eval-harness](openspec/changes/wiki-rsi-v0-1/specs/eval-harness/spec.md)
  - [review-console](openspec/changes/wiki-rsi-v0-1/specs/review-console/spec.md)
- [设计速读（中文）](docs/DESIGN-NOTES.md)
- [v0.2 回归预检提案](openspec/changes/wiki-rsi-v0-2-regression-gate/proposal.md)
- [v0.2 设计](openspec/changes/wiki-rsi-v0-2-regression-gate/design.md)
- [回归门禁规格](openspec/changes/wiki-rsi-v0-2-regression-gate/specs/regression-gate/spec.md)
- [v0.3 扫描计划提案](openspec/changes/wiki-rsi-v0-3-scan-schedule/proposal.md)
- [v0.3 设计](openspec/changes/wiki-rsi-v0-3-scan-schedule/design.md)
- [扫描调度规格](openspec/changes/wiki-rsi-v0-3-scan-schedule/specs/scan-scheduling/spec.md)
- [v0.4 交互捕获提案](openspec/changes/wiki-rsi-v0-4-interaction-capture/proposal.md)
- [v0.4 设计](openspec/changes/wiki-rsi-v0-4-interaction-capture/design.md)
- [交互捕获规格](openspec/changes/wiki-rsi-v0-4-interaction-capture/specs/interaction-capture/spec.md)
- [缺口报告规格](openspec/changes/wiki-rsi-v0-4-interaction-capture/specs/gap-report/spec.md)
- [控制台侧栏界面提案](openspec/changes/wiki-rsi-console-sidebar/proposal.md)
- [控制台侧栏设计](openspec/changes/wiki-rsi-console-sidebar/design.md)
- [控制台导航规格](openspec/changes/wiki-rsi-console-sidebar/specs/review-console/spec.md)

校验命令：

```bash
openspec validate wiki-rsi-v0-1 --strict
openspec validate wiki-rsi-v0-2-regression-gate --strict
openspec validate wiki-rsi-v0-3-scan-schedule --strict
openspec validate wiki-rsi-v0-4-interaction-capture --strict
openspec validate wiki-rsi-console-sidebar --strict
openspec validate --all --strict
```

---

## 7. 边界与没做的部分

这不是生产系统，以下都是刻意留到后续版本：

- 知识库是**合成数据**（14 个页面、14 份来源文档），不是真实项目文档。
- 候选**不调用大模型生成正文**；只做结构化操作，所以不会出现"模型瞎编一段话"。
- UI 是本地单进程控制台，没有账号、权限、多人并发和 CSRF 防护；只适合本机演示。
- 自动通过策略是**演示用**，不能直接搬到真实审核流程。
- 回归预检以“当前最新终态”为参照，复制整个 `.work` 再评测；本地单人使用，没有并发锁、队列和强制绕过。
- "修复率 71.4%"不是 100%：2 条覆盖不足需要补来源/补页面，2 条过期只标记、正文等人工，1 条未来版本被门禁挡住。
- v0.4 已补交互日志、实时缺口和备注候选；未实现反馈自适应（用缺口自动扩查询集）、外部聊天渠道接入、50–80 页扩展、手动 Markdown 编辑器、远程 Git、多人协作、权限模型和生产级评测集。交互日志只追加不清理，备注候选也不会自动补正式来源。

## 8. 安全与隐私

- 不包含、不打印任何 API Key；演示不访问外部网络。
- 所有页面写入只发生在 `.work/wiki/`，并有独立 Git 历史；主仓库不受影响。
- 控制台只绑定 `127.0.0.1`，静态资源限制在 `src/ui/`，请求体限制 1 MB。
- 评测真值只在评测阶段读取，检测器代码不读真值文件。

## 9. 常见问题

**端口被占用？**

```bash
npm run serve -- --port 8788
```

**想从头再来？**

```bash
npm run reset
```

**怎么让扫描按计划自动跑？**

编辑 `.work/state/schedule.json`，把 `"mode": "manual"` 改成 `"mode": "active"`。如果控制台正在运行，它会自动发现配置变化并启动调度；不需要重启。改回 `"manual"` 即停止后续自动扫描。也可以用 `npm run scan -- --tier nightly --trigger manual` 手动执行一次，这种方式始终不创建计时器。

**测试结束会不会留下定时任务？**

不会。默认配置是 `manual`，测试使用临时工作区并在结束时停止调度器；`.work` 不会被自动切到 `active`。结束后可用 `npm run schedule:plan` 确认模式仍是 `manual`。

**为什么终态还有 5 条缺口？**

2 条覆盖不足（缺来源/缺页面，留人工）、2 条过期（只标记不改正文）、1 条未来版本（门禁拦截）。这是设计上的"诚实残差"，不是没跑完。

**工程师备注会直接写进 wiki 吗？**

不会。备注先写交互日志，再生成 `CREATE_PAGE` 或 `APPEND_SECTION` 暂存候选；候选保持 `pending`，必须通过门禁和人工审核，最后才由批次应用写入页面并提交 Git。`APPEND_SECTION` 只追加“工程师备注”章节，不覆盖正文。

**缺口报告的数据从哪来？**

报告是只读投影：扫描缺口来自 `.work/state/gaps.json`，实时缺口来自 `.work/state/gaps-live.json`，候选关联来自 `state/candidates.json`。每次读取都重新合并，不缓存、不修改缺口状态；刷新控制台即可看到候选审核后的最新状态。

**测试会不会动我的数据？**

不会。`npm test` 在临时目录里复制沙箱、初始化独立 Git，跑完即删；只有 `npm run demo` 会重置 `.work/`。调度测试同样只用临时目录，不会在 `.work` 启动真实定时器。
