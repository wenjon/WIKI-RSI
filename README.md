# Wiki RSI v0.9 企业知识工作流

**事实先成账本，策略受验证门禁，结构由输入派生；改不改仍由人决定。**

这是一个可以本地跑起来的演示版：给它一个存在缺陷的小型汽车知识库，它会自己找出断链、缺失别名、过期来源、缺页术语、跨页冲突和覆盖不足，生成带证据的修改候选；低风险项按策略自动通过，高风险项停在治理控制台等人决定；通过后写入页面、生成 Git 提交和评测报告，一次点击就能回滚。v0.3 增加了默认手动的扫描计划；v0.4 把工程师的真实提问、追问和备注接进闭环；v0.5 增加**事实递归**：从 `raw/` 源文档可插拔地抽取 Claim 到独立账本，用确定性决策维护增量事实，再把结果投影到页面的受管区块，查询引用同步关联 Claim；v0.6 增加**策略递归**：运行参数收敛为宪法层约束下的版本化策略包，冻结验证集严格提升才接受，并复用 Git 批次回滚；v0.7 增加**结构递归**：从页面、术语表与 Claim 账本确定性派生总览、领域、社区与事实综合视图到 `.work/views/`，可校验、可幂等重建、可回滚，不引入新事实源；v0.8 接入企业级 Agent 与外部同步；**v0.9 把闭环升级成企业知识工作流**：业务用户查询门户、全量扫描（分片 + 检查点）、决策窗口、资料补充回传、远程 RAG 与本地 SAG 联合召回，写入仍走同一套治理与 Git 留痕。

> 说明：v0.1 用的是**合成沙箱数据**，不是真实量产知识库。它的目的不是证明"AI 能替人改 Wiki"，而是先把一条可审计的闭环跑通：**发现问题 → 生成提案 → 门禁校验 → 人工决策 → 写入 → 复测 → 回滚**。

> v1.0 状态（2026-12-23）：**阶段 A1（进化账本 + 双链闭环 + 空间认证）已落地并归档，阶段 A2（真实基线、双轨评测、AI 知识包与智能成长最小版）已落地，阶段 B1（directory 目录模式、使用事件与运营大盘）已落地**。`evolution / meta / auth / export / smartness`、`eval --workspace`、`spaces / usage / dashboard` 与 `demo:profile` 可用，默认 `evolution.mode=off`、`usage.enabled=false`、`spaces.mode=single`，不改变 v0.9 默认行为；真实语料与真实选型任务仓库不随附，真实轨道未接入时报告显式 L3。`intel / deliverable / aggregated/full 视图` 等仍不可用（属 B2 及后续 C/D）。设计与规格见 [docs/V1.0.0_SUBRECURSIVE_KB.md](docs/V1.0.0_SUBRECURSIVE_KB.md)、[openspec/changes/wiki-rsi-v1-0-b-directory-usage-delivery](openspec/changes/wiki-rsi-v1-0-b-directory-usage-delivery/proposal.md)。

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

# 6) 事实递归：从 raw/ 文档抽取 Claim 到账本并投影页面（v0.5）
npm run ingest -- --doc coolant-spec-v2 --dry-run   # 只读预演
npm run ingest -- --doc coolant-spec-v2            # 正式摄入：账本 + 受管区块 + Git 提交
npm run ingest -- --all                            # 全量初始化账本

# 7) 策略递归：宪法层 + 冻结验证集 + 严格提升门禁（v0.6）
npm run policy -- status
npm run policy -- propose --auto                   # 在当前验证集上探索严格提升候选
npm run policy -- validate --candidate <policy_id>
npm run policy -- accept --candidate <policy_id>

# 8) 结构递归：派生结构视图到 .work/views/（v0.7）
npm run structure -- build                         # 可加 --work <dir> / --json
npm run structure -- status
npm run structure -- verify

# 9) 全量扫描：分片 + 检查点，可中断续扫（v0.9）
npm run scan -- full                               # 手动触发一次全量扫描
npm run scan -- full --resume                      # 从检查点续扫

# 10) 业务用户门户（v0.9）
# 浏览器访问 http://127.0.0.1:8787/portal
curl http://127.0.0.1:8787/api/decision-window      # 决策窗口投影（三类状态）

# 11) 进化账本与双链（v1.0 A1）
npm run evolution -- status                        # 模式、事件数、verify 与 A3 授权
npm run evolution -- verify                        # 校验哈希链/seq/批次配对/A3/manifest
npm run evolution -- tick --chain feedback          # 反馈链挖掘 L1 元规则并冻结留出集验证
npm run evolution -- tick --chain gap               # 缺口链：扫描缺口 → 候选 → 账本提案
npm run evolution -- pause                          # 暂停开关（mode 保持，paused=true）
npm run evolution -- grant --object meta_l1_rule --space root --by maintainer
npm run meta -- status                             # 只读查看元规则与最近元层批次
npm run auth -- check                              # 认证姿态检查（demo/local）
node src/commands/serve.mjs --check-auth           # 启动前只校验认证配置，不起服务

# 12) 双轨评测、AI 知识包与智能成长（v1.0 A2）
npm run eval -- --workspace sandbox --report       # 沙箱轨道报告（写入 eval/reports/sandbox/）
npm run eval -- --workspace real --report          # 真实轨道；未接入语料时显式 L3，不伪造指标
npm run eval -- --workspace <path> --report        # 指定已 sync→ingest 的真实工作区
npm run export -- knowledge-pack                   # 导出 AI 知识包 + manifest/checksum
npm run export -- knowledge-pack --verify          # 重算校验和、检出漂移与篡改
npm run smartness -- diagnose                      # 知识健康、知识债与下一最佳问题
npm run smartness -- quiz                         # 遮蔽来源自测并分类失败原因
npm run smartness -- report                       # 六维度智能成长记分卡（样本不足显式标注）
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

### 2.4 业务查询门户（v0.9）

`npm run serve` 之后访问 **<http://127.0.0.1:8787/portal>**，是给业务用户（知识 Owner）的独立门户，和治理控制台 `/` 完全分开：

- **所有用户都能查**，查询范围覆盖全量 Wiki，不做部门 / 车型 / 保密等级隔离。
- 输入问题后走 `GET /api/query/agent?q=&llm=0`，默认纯本地检索，不依赖外部模型。
- 每轮结果旁有「这里资料不够？补充一份」，直接发起资料补充请求并在门户里上传文件（`docx/md/pptx/pdf/xlsx`，≤ 20 MB）。
- 门户只渲染「查」和「补」，**不出现任何治理控件**（审核、应用、回滚、扫描配置、远程替换）。
- 身份由 `GET /api/whoami` 解析，支持 header `x-wiki-actor` 或 query `?actor=`；默认 `system`，与既有脚本行为一致。

### 2.5 决策窗口（v0.9）

控制台「治理工作台 → 决策窗口」（`#decision-window`）把待处理事项收成三类状态：

| 状态 | 含义 | 可用动作 |
| --- | --- | --- |
| 已自动更新 | 门禁通过 + 回归无退化 + 置信度达阈值，系统自动写入，**仅告知** | `reject`（必须填原因，自动回滚）、`ignore`、`modify` |
| 待你决策 | 门禁或置信度未达自动更新条件 | `approve`、`reject`、`modify`、`request-material`、`ignore` |
| 仍缺资料 | 缺口尚未消除 | `request-material`（直接创建资料补充请求）、`ignore` |

接口：`GET /api/decision-window`、`POST /api/decision-window/items/:id/action`（system 守卫，驳回不带原因返回 400）。条目超过处理时限会标「超时」，超过升级时限发升级通知。

---

## 3. 它到底怎么工作

参考架构图：[docs/llm-wiki-architecture.png](docs/llm-wiki-architecture.png)（源文件 [.svg](docs/llm-wiki-architecture.svg)）。
v0.7 当前架构状态图：[docs/architecture-v0.7-status.png](docs/architecture-v0.7-status.png)（源文件 [.svg](docs/architecture-v0.7-status.svg)）。
v0.7 技术架构图：[docs/technical-architecture-v0.7.png](docs/technical-architecture-v0.7.png)（源文件 [.svg](docs/technical-architecture-v0.7.svg)）。
v0.5 历史实现状态图：[docs/architecture-v0.5-status.png](docs/architecture-v0.5-status.png)（源文件 [.svg](docs/architecture-v0.5-status.svg)）。
v0.8 企业智能体发布说明（打破的规则、TCB 与快速开始）：[docs/V0.8.0_ENTERPRISE_AGENT.md](docs/V0.8.0_ENTERPRISE_AGENT.md)。
v0.9 企业知识工作流（双角色、门户、全量扫描、决策窗口、资料补充、联合知识库）：[docs/V0.9.0_ENTERPRISE_WORKFLOW.md](docs/V0.9.0_ENTERPRISE_WORKFLOW.md)。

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

### 关键设计决定

1. **先冻结真值，再检测。** `fixtures/sandbox/eval/defects.json` 有 14 条预埋缺陷和 SHA-256 校验和。检测器只能读页面/来源，不能读答案；评测时再加载真值，避免"对着答案写检测器"。
2. **禁止自由改写。** 候选操作只有 `ADD_ALIAS`、`REPLACE_LINK`、`UPDATE_SOURCE`、`MARK_STALE`、`ADD_CONFLICT`、`CREATE_PAGE` 和 v0.4 新增的 `APPEND_SECTION` 七种；自由正文改写不在白名单里，必须人来。`APPEND_SECTION` 只追加带交互来源的工程师备注章节，仍需审核。
3. **过期只标记，不自动改正文。** 来源过期时把页面标成 `stale` 并记录原因，正文修订留给人工，避免自动生成错误内容。
4. **未来版本提醒会被门禁拦住。** 沙箱里有一条 2027 年才生效的来源，检测器会提示"未来版本"，但 `effective` 门禁不会让它在 2026 年被应用，这是故意保留的误报，用来说明门禁不是摆设。
5. **回答必须带引用，证据不足就说不知道。** 证据覆盖率低于校准阈值（0.15）时返回 `coverage_gap`，而不是硬编一个答案。
6. **每批一个 Git commit，回滚就是 revert。** 应用与回滚都留痕，事件流、批次 JSON、页面 diff 都能审计。
7. **先预检，再提交。** v0.2 把待应用候选放到临时副本里真实演一遍并复算终态；查询命中率或修复率下降就阻断，正式工作区、候选状态和 Git 历史都不动。详见 [v0.2 提案](openspec/changes/wiki-rsi-v0-2-regression-gate/proposal.md)。
8. **扫描默认不自动跑，手动激活才生效。** v0.3 的计划配置默认 `mode: manual`，`serve`/`demo`/测试不会创建执行扫描的计时器；把 `state/schedule.json` 改成 `mode: active` 后，运行中的控制台会自动重载并在下一次检查时启动，改回 `manual` 立即停止。详见 [v0.3 提案](openspec/changes/wiki-rsi-v0-3-scan-schedule/proposal.md)。
9. **交互先记录，备注先提案。** v0.4 把提问、追问和备注当作使用信号，而不是直接写库：低置信度提问自动进缺口报告，备注转成待审核候选；所有正式写入仍走门禁、人工和 Git。详见 [v0.4 提案](openspec/changes/wiki-rsi-v0-4-interaction-capture/proposal.md)。
10. **事实账本先于页面。** v0.5 把实体属性事实独立成 Claim/Evidence/Decision 账本（`.work/claims/`），同一逻辑键按权威等级 → 版本号 → 生效日期做确定性对账，旧结论保留历史而不是物理删除；Wiki 页面只通过受管区块投影账本，不覆盖人工正文与 frontmatter。详见 [v0.5 提案](openspec/changes/wiki-rsi-v0-5-fact-recursion/proposal.md)。
11. **策略不能改宪法，且必须严格提升。** v0.6 把覆盖阈值、审核阈值与风险范围、置信度权重、候选与门禁限额收敛到版本化策略包（`.work/policy/`）；不可改写的宪法层约束边界与不变量，冻结验证集评估候选，综合分严格提升且无指标回退、无安全违规才能接受；接受后走 Git 提交与现有批次回滚。详见 [v0.6 提案](openspec/changes/wiki-rsi-v0-6-policy-recursion/proposal.md)。
12. **结构视图是派生展示，不是第二事实源。** v0.7 从页面、术语表与 Claim 账本确定性生成总览、领域、社区与事实综合视图到 `.work/views/`，带 manifest 校验和与受管边界；不写回 wiki、不改变查询评测，篡改可检测、同输入幂等、变更走 Git 批次可回滚。详见 [v0.7 提案](openspec/changes/wiki-rsi-v0-7-structure-recursion/proposal.md)。

### 事实递归（v0.5）

```text
raw/index.json + raw/docs/*.md
        │  版本选择（active 且已生效的最高版本）+ SHA-256 幂等
        ▼
抽取器（默认 rule，可选 llm）──► 确定性校验（实体/引文/版本/路径）
        │  伪造引文、未知实体进入 rejected，不落账
        ▼
planClaimOps 纯函数对账 ──► ADD / NOOP / COEXIST / UPDATE / DISPUTE / INVALIDATE
        ▼
claims/claims.json（快照）+ claims/decisions.jsonl（追加）+ claims/ingest-state.json（源哈希）
        ▼
投影：受管区块 `## 事实清单（自动生成）` + 缺页草稿 + wiki/index.md + wiki/log.md
        ▼
一个 Git commit + state/batches/batch-<ts>-ingest.json（可用现有 rollbackBatch 回滚）
```

- **账本独立于页面。** 事实保存在 `.work/claims/`：`claims.json` 是当前 Claim 快照，`decisions.jsonl` 只追加决策，`ingest-state.json` 记录源文档 SHA-256 与已选版本。三者与页面、索引、日志在同一次摄入提交里写入。
- **六类决策。** 无同键且无其他 scope → `ADD`；仅有其他 scope → `COEXIST`；归一化值相同 → `NOOP`；值不同且新来源严格更优 → `UPDATE`（旧 Claim 置 `superseded` 并写 `superseded_by`）；否则 → `DISPUTE`（新 Claim 为 `disputed`，旧 Claim 保持 `active` 并记录 `disputed_by`）；旧 Claim 全部来源版本已废止且本次未覆盖 → `INVALIDATE`。
- **页面是派生视图。** 投影只替换 `<!-- claims:begin -->` 与 `<!-- claims:end -->` 之间的内容，插在 `## 变更记录` 前；人工正文、frontmatter 的 `attributes` 与 `sources` 保持原样。缺页实体按 glossary 元数据生成 `status: draft` 草稿页。
- **抽取器可插拔。** 默认 `rule`：离线消费 `raw/index.json` 的 `attributes`，在原文按精确子串或行级 token 覆盖率定位 `quote/locator/line/match`；无 `attributes` 且单实体提及的文档解析 `key: value` / `key：value` 行。`--extractor llm` 使用 OpenAI 兼容 `/chat/completions`（`OPENAI_API_KEY`、可选 `OPENAI_BASE_URL`、`WIKI_LLM_MODEL`，默认 `gpt-4o-mini`），输出走同一套校验；缺少密钥时明确报错，不静默降级。
- **查询兼容。** `query()` 在结果中追加 `claims`、在 citation 追加 `claim_ids`；未运行 ingest 的空账本工作区，其余字段与评测口径不变，`npm run demo` 的 14→16 页、22/24 命中、2 条 pending 等指标保持一致。
- **dry-run 与回滚。** `--dry-run` 只返回将产生的决策，不写文件、不提交；正式摄入生成 `kind: "ingest"` 批次记录，可用 `npm run rollback -- --batch <batch-id>` 回滚账本、页面与日志。

`npm run ingest` 用法：

```bash
npm run ingest -- --doc <doc_id> [--dry-run] [--extractor rule|llm] [--work <dir>]
npm run ingest -- --all [--dry-run] [--extractor rule|llm] [--work <dir>]
```

必须且只能提供 `--doc` 或 `--all` 之一；参数缺失、来源不存在或抽取器不可用时返回非零退出码和中文错误信息。完整规格见 [claim-ledger](openspec/changes/wiki-rsi-v0-5-fact-recursion/specs/claim-ledger/spec.md)、[raw-ingest](openspec/changes/wiki-rsi-v0-5-fact-recursion/specs/raw-ingest/spec.md) 与 [claim-projection](openspec/changes/wiki-rsi-v0-5-fact-recursion/specs/claim-projection/spec.md)。

### 策略递归（v0.6）

```text
policy/constitution.json（不可改写的不变量 + 参数边界 + checksum）
policy/validation-set.json（24 条查询用例 + 14 条审核边界用例 + checksum）
        │
        ▼
proposePolicy / proposeAutoPolicy ──► 候选策略（state/policy-candidates/）
        │  宪法层与配置边界校验（硬拦截高风险与危险配置）
        ▼
validatePolicyCandidate ──► 评估 active 与候选 ──► 严格提升 + 无指标回退 + 无安全违规
        │  validated 才能进入接受；验证集 checksum 被篡改则失败
        ▼
acceptPolicy ──► policy/active.json + versions/<id>.json + wiki/log.md + Git commit
        ▼
state/batches/batch-<ts>-policy.json（kind=policy，可被现有 rollbackBatch 回滚）
```

- **版本化策略包。** `.work/policy/` 保存宪法层 `constitution.json`、冻结验证集 `validation-set.json`、生效策略 `active.json` 与历史版本 `versions/<policy_id>.json`；候选和事件在 `.work/state/policy-candidates/`、`.work/state/policy-events.jsonl`。默认策略参数与 v0.5 硬编码逐项一致，旧工作区调用 `ensureWork` 自动补建，行为不漂移。
- **宪法层不可改写。** `constitution-v1` 声明不变量（高风险必须人工、拒绝门禁失败候选、策略变更必须验证与严格提升、离线默认等）与 `knob_bounds`；检查 canonical JSON 的 SHA-256 checksum，篡改后加载直接抛出 `宪法层校验失败`。参数边界包括查询覆盖阈值 0.05–0.35、自动审核阈值 0.65–0.95、`auto_risks` 只能含 `low/medium`、置信度权重各 0.05–0.7 且和为 1、候选与门禁限额区间等。
- **冻结验证集与严格提升。** 验证集含 24 条查询用例与 14 条审核边界用例（覆盖低/中/高风险、置信度边界、门禁失败与三态期望），任意篡改导致加载失败。评估纯函数输出查询/审核指标与综合分（默认策略基线 `query_accuracy=0.9583`、`review_accuracy=1`、`safety_violations=0`、`score=0.9791`）；候选必须严格提升综合分，且准确率类指标不降、错误/安全违规类指标不升，否则验证为 `rejected` 且无法接受。
- **自动探索保守选择。** `propose --auto` 只探索单参数邻域（查询阈值、审核阈值、自动风险范围），按综合分降序、配置改动距离升序、标签字典序选择；没有严格提升候选时返回 `proposed=null` 与原因，不强造变更。`collectPolicySignals` 聚合审核、交互、候选、账本与批次摘要作为证据写入候选。
- **运行期读取与回滚。** `query()`、`autoReview()`、候选置信度与上限、门禁限额与备注长度、交互阈值与备注长度都读取生效策略；高风险候选无论策略如何都强制人工。`acceptPolicy` 写 active/新版本、将旧版本标记 `superseded`、追加 `wiki/log.md` 并生成 `policy(...)` Git 提交与 `kind:"policy"` 批次；`rollbackBatch` 可恢复上一版本且日志干净。

`npm run policy` 用法：

```bash
npm run policy -- status [--json] [--work <dir>]
npm run policy -- list [--json] [--work <dir>]
npm run policy -- propose --changes '{"query":{"coverage_threshold":0.12}}' [--rationale <说明>] [--author <作者>]
npm run policy -- propose --auto [--work <dir>]
npm run policy -- validate --candidate <policy_id> [--work <dir>]
npm run policy -- accept --candidate <policy_id> [--reviewer <审核人>] [--work <dir>]
```

完整规格见 [policy-constitution](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-constitution/spec.md)、[policy-validation](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-validation/spec.md)、[policy-lifecycle](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-lifecycle/spec.md) 与 [policy-runtime](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-runtime/spec.md)。

### 结构递归（v0.7）

```text
页面（tags/links/sources） + 术语表 + Claim 账本
        │  规范化输入快照 → source_digest = sha256(canonical snapshot)
        ▼
确定性渲染 → views/overview.md、views/domains/<domain>.md、views/communities.md、views/synthesis.md
        │  每个文件包裹 structure:managed 边界；manifest 记录文件 sha256 与输入计数
        ▼
幂等检查（同输入且完整则 unchanged，不重写/不提交）
        ▼
有变化：全量重写 views/ + 追加 wiki/log.md + Git commit structure(view-...)
        ▼
state/batches/batch-<ts>-structure.json（kind=structure，可被现有 rollbackBatch 回滚）
```

- **只派生，不发明。** 结构视图只读取现有页面、术语表与 Claim 账本：总览汇总页面/领域/社区/Claim 状态；领域按页面一级标签分组并细分二级标签，列出页面、已解析链接与映射到的相关 Claim；社区将页面链接计权 2、共享来源文档计权 +1，保留权重 ≥ 2 的边取连通分量并确定性编号；事实综合按实体分组展示 `active/disputed/invalidated/superseded` Claim、来源 locator/引文与状态说明，空账本明确提示，不虚构事实。
- **隔离边界。** `loadStore` 只读取 `wiki/*.md`，`views/` 不进入检索索引与评测；构建不修改任何 wiki 内容页文件（只追加 `wiki/log.md` 审计行），不改变页面数、24 条查询结果、检测器缺口或 demo 指标。`ensureWork` 不自动生成视图，必须显式运行命令或调用 API。
- **完整性与幂等。** 所有生成的 Markdown 文件使用 `<!-- structure:managed:begin ... -->` / `<!-- structure:managed:end -->` 受管边界，manifest 记录 `structure_version`、`view_id`、`source_digest`、`policy_id`、`inputs`、`files[{path,kind,sha256}]`、`generated_from` 与 `generated_at`。相同输入再次构建返回 `unchanged`，不重写文件、不追加日志、不产生 Git 提交或批次；文件被篡改时 `verify` 报告校验和不匹配，再次构建自动修复；源数据变化未重建时 `verify` 标记过期提示。
- **可回滚。** 构建写入 `kind:"structure"` 批次并复用 `rollbackBatch`：回滚最近一次构建会恢复上一版视图与 manifest；回滚首次构建会删除视图文件；回滚后 `wiki/log.md` 无未提交残留。

`npm run structure` 用法：

```bash
npm run structure -- [build] [--work <dir>] [--reviewer <审核人>] [--json]
npm run structure -- status [--work <dir>] [--json]
npm run structure -- verify [--work <dir>] [--json]
```

完整规格见 [structure-views](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-views/spec.md)、[structure-integrity](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-integrity/spec.md)、[structure-lifecycle](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-lifecycle/spec.md) 与 [structure-cli](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-cli/spec.md)。

### 企业知识工作流（v0.9）

```text
业务用户 ──/portal──► 查询（全量范围） ──► 结果旁「补充一份」
                                              │
                                              ▼
                                   资料补充请求（状态机）
                                    requested→notified→uploaded
                                    →validating→linked→closed
                                              │
                                              ▼
                                    技术校验（白名单/大小/魔数/SHA-256）
                                              │
                    ┌─────────────────────────┴─────────────────────────┐
                    ▼                                                   ▼
            周期扫描 / 手动扫描发现内容问题                    远程 RAG 联合召回
                    │                                     （原文证据 + 本地索引）
                    ▼                                                   │
              候选 → 门禁 → 回归 → 决策窗口 ──────────────────────────┘
                    │
        ┌───────────┴───────────┐
        ▼                       ▼
  自动更新（仅告知）        手动决策（approve/reject/modify/ignore）
        │                       │
        └────────────► 应用 → Git commit → 可回滚
```

- **双角色。** `business`（知识 Owner）能查、能补料、能认领；`system`（系统用户）能扫、能审、能应用、能回滚、能替换远程内容。角色配置在 `.work/state/users.json`，未登记 actor 回落 `default_role`（默认 `system`），既有脚本与测试不受影响。
- **全量扫描轻量可续。** 每天定时 1 次 + 手动触发；串行分片（`shard_size 20`、`concurrency 1`）；每片落检查点；`--resume` 跳过「已完成且页哈希未变」的分片；时间窗口或页数预算超出时明确写 `stop_reason` 并置 `truncated`，不假装扫完。
- **决策窗口是单一事实源。** 三类状态 `auto_updated` / `manual_decision_required` / `still_missing` 只在一个投影模块里定义；高置信度自动更新「仅告知」，其余必须人工决策；驳回强制填原因且若已自动写入会自动回滚。
- **远程写入不越权。** 远程 RAG 内容是原文证据层，本地 SAG 是结构化索引层；远程内容替换优先 API，API 不可用时人工替换并记录 `fallback_reason`。无论哪种方式，进入本地后都必须走 `sync → ingest → 候选 → 审核 → Git`，不得绕过治理直接写页面。
- **通知必选邮件、IM 具备时。** 超时提醒、升级、认领与 SLA 全流程留痕在 `.work/state/notifications.jsonl`；文案是平白话术，回答「要做什么、什么时候截止、不做会怎样」。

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

### 进化账本与双链（v1.0 A1）

v1.0 把「自我进化」从设计变成可验证的最小闭环。默认关闭：`state/evolution-config.json` 不存在或 `mode=off` 时，tick 不写任何文件，v0.9 行为逐字节不变。

| 开关 | 行为 |
| --- | --- |
| `off`（默认） | 零附加文件；`evolution tick` 返回 `disabled` |
| `observe` | 只记录候选与验证结果到账本，不产生任何应用 |
| `assist` | 生成提案并停在人工裁决；`maintainer`（system 角色）接受后才应用 |
| `governed_auto` | 有 A3 授权时自动应用并留痕；无授权返回 `a3_not_granted`，绝不偷偷写 |
| `paused=true` | 杀开关：无论 mode 多高都立即停手 |

两条链共用同一本账本：

1. **反馈链（feedback）**：`fixtures/evolution/feedback.json` 的 8 条人工反馈 → 确定性挖掘 L1 元规则候选（`meta-alias-max-len` 48→64）→ 在冻结留出集 `fixtures/evolution/holdout.json` 上回放，三指标（修改率下降、误拦率不上升、安全违规为 0）全部通过才成为提案。
2. **缺口链（gap）**：复用既有 `detect → propose → gate`，把扫描产生的待决候选包装成进化提案；接受后走原回归门禁应用，批次可回滚。

接受元规则提案会生成 `kind:"meta"` 批次（改 `meta/rules.json` + 追加 `wiki/log.md` + Git commit），候选提案走原有页面批次；两者都先写 `applied`（`commit=null`），成功后补 `apply_confirmed`，失败补 `apply_failed`，因此崩溃后可 `reconcile` 恢复。

账本（`.work/state/evolution-ledger.jsonl`）的关键契约：

- 事件哈希 `sha256(canonical event)` 串成链，全局 `seq` 单调，创世 `prev_hash=null`；`NONDETERMINISTIC_FIELDS` 白名单外的字段才参与比较。
- 写入用 `O_EXCL` 锁 + 60 秒 TTL 接管（接管写 `lock_takeover`）；账本不可写时 `LEDGER_UNWRITABLE` fail-closed，绝不放行应用。
- `verify` 六类问题：链断裂、seq 重复/空洞、`applied` 未配对、批次缺失、A3 越权、manifest 不一致；`replay` 从账本重建记录并要求 `replay_equal`。
- 观察窗：应用后按 `outcome_window_ms` 记录 `retained / rolled_back / insufficient_data`；判 `rolled_back` 会真正回滚批次再记账。
- 调度器新增顶层 `schedule.evolution_tick`（默认 `enabled=false`，`interval_minutes=60`，`chain=feedback`），仅在 `mode=active`、`enabled=true` 且 `evolution.mode != off` 时按间隔执行；用 `state/evolution.lock` 互斥，抢不到记 `skipped_locked`。
- **G3 行为变更**：决策窗口的 `still_missing` 缺口新增 `approve`，批准后会生成 pending 候选进入审核队列（幂等），不再只能「请求资料 / 忽略」。

认证与空间授权（默认不改既有体验）：

- `auth.mode=demo` 需三条件同时成立：无子空间、只监听 localhost、无外部挂载；demo 下允许 `x-wiki-actor` 头，但明确标 `identity_strength=demo`。
- `auth.mode=local` 需 scrypt 密码哈希 + `session_secret`，登录发短期 token；`local` 下非 GET 写操作必须带与 token 绑定的 `x-csrf-token`（HMAC-SHA256），伪造 `x-wiki-actor` 一律拒绝。
- 资料请求的创建/上传/取消都过 `authorize(space)`：`business` 只能看自己空间，子空间默认拒绝，外部挂载只读；越权返回 `403` + `FORBIDDEN_SPACE/SPACE_READ_ONLY/...`。

### 双轨评测、AI 知识包与智能成长（v1.0 A2）

A2 回答 v1.0 的两个验收问题：**改动在真实任务上是否变好**，以及**知识库是否真的更聪明**。所有新能力默认只读、可复算、可校验，不写 Claim 事实账本、不自动调参。

**双轨评测**（`npm run eval -- --workspace ...`）把沙箱与真实轨道分开：

| 轨道 | 目标工作区 | 报告位置 |
| --- | --- | --- |
| `sandbox` | 当前 `.work` | `.work/eval/reports/sandbox/latest.json` + `latest.md` |
| `real` | `.work/real`（或 `--workspace <path>` 指定的已 sync→ingest 工作区） | `.work/eval/reports/real/latest.json` + `latest.md` |

报告固定给出降级等级与实际限制，**不允许用 0 或空数组冒充指标**：

- `L0`：真实语料 + 冻结盲标缺口集 + 真实选型任务，样本充分；
- `L1`：真实语料 + 冻结盲标（选型任务未就绪）；
- `L2`：真实语料，仅查询评测；
- `L3`：真实语料未接入，`status=pending_validation`，指标为 `null`，并提示先 `sync → ingest`。

盲标缺口集（`eval/real/gap-labels.json`）先标注、再冻结：checksum 覆盖 `schema_version/version/space_id/split/labels`，之后任何篡改都会加载失败；评分同时算正样本 P/R、负样本 FPR，并按 `train/holdout` 分开，正/负样本任一少于 5 条即 `insufficient_data`。真实选型任务（`eval/real/selection-tasks.json`）校验 `page:`/`claim:` 证据引用，计算证据存在率与缺失项；没有系统输出时专家一致率显式为 `insufficient_data`。

**AI 知识包**（`npm run export -- knowledge-pack`）：从 Claim、页面、术语表确定性导出到 `.work/views/knowledge-pack/current/`：

- `claims.jsonl / pages.jsonl / glossary.json / links.json` + `manifest.json`；manifest 含每文件 `sha256` 与字节数、pack checksum、来源 commit、条目计数；
- 每条 Claim 带 `stale`（`superseded/invalidated`）与 `disputed` 标记、证据引用与白名单元数据；非 root 空间在没有空间授权时 `FORBIDDEN_SPACE` 失败，不导出空包；
- 同输入重建的文件字节与 checksum 不变（`generated_at` 只进 manifest）；`--verify` 重算校验和，检出缺失/多余/篡改文件，来源 HEAD 变化只给 `PACK_SOURCE_DRIFT` 警告。

**智能成长最小版**（`npm run smartness -- ...`）：

- `diagnose`：能力问题库覆盖矩阵 → `views/smartness/competency.json`；九类知识缺陷（未覆盖 CQ、单来源 Claim、矛盾、过时、孤立页、重复 Claim、术语冲突、超限页面、坏链接）→ `views/smartness/health.json`，每条带证据、建议动作与 `影响面 × 紧急性 ÷ 修复成本` 的知识债排序；系统降级单列，不混入知识缺口。下一最佳问题按确定性公式打分、去重、配额、冷却与过期 → `question-backlog.json`。
- `quiz`：从能力问题与抽样 Claim/页面生成遮蔽来源的自测题（公开题不含证据 locator，答案单列并绑定 checksum），跑题后按「覆盖缺失 / 检索失败 / 合成失败 / 评分器错误」分类，只作诊断与回归，不写回 Claim。
- `report`：六维度记分卡（覆盖、依据、检索、任务成功、提问、学习），每维带样本量与来源；样本不足显式 `insufficient_data`，不输出单一综合分。
- 术语索引：glossary + active Claim + 页面别名确定性归一，冲突同义词显式标记到 `views/smartness/terms.json`，随 `ingest` 与 `diagnose` 重建；索引是派生元数据，不进引文。

本阶段**不做**：外生情报、成品交付与影子 A/B；HTTP 只读端点中 `eval/report`、`smartness/*` 仍留待后续。目录模式与使用事件运营大盘已在阶段 B1 补上（见下节）；仓库不携带用户真实语料。

### 目录模式、使用事件与运营大盘（v1.0 B1）

B1 把知识库从单库扩展到「根空间 + 直接子空间」的 directory 模式，并把真实使用行为接成可复算的运营指标。全部新能力默认关闭、只读优先，**默认 `npm run demo` 仍只有 16 页 / 22÷24 / 2 pending，且不产生 spaces/usage/views 额外文件**。

**空间目录（`npm run spaces -- ...`）**：

```bash
npm run spaces -- status [--json]          # 模式、注册表、告警（只读）
npm run spaces -- advise [--json]          # 推荐 single/directory（只建议，不切换）
npm run spaces -- init --mode directory    # 显式写 state/spaces.json
npm run spaces -- register thermal --path spaces/thermal
npm run spaces -- audit [--json]           # 双向契约审计；problems 为空才 ok
npm run spaces -- verify [--json]          # 校验入口、路径边界、重复与回环
npm run spaces -- repair [--json]          # 仅生成候选，applied=false，不写 index.md
npm run spaces -- scan --all               # 串行扇出各空间 scan，单空间失败不中断
```

- 契约区块固定为 `<!-- spaces:begin --> … <!-- spaces:end -->` 里的「## 子知识库」，条目链接以**根空间目录**为锚点；区块缺失、重复或条目与文件系统不一致时，审计报 `BARE_INDEX / MISSING_ENTRY / INVALID_ENTRY / PATH_ESCAPE / DUPLICATE / STALE` 等错误码，不静默删除原文。
- `status / advise / audit / verify` 零写入、不创建 `.work`；`repair` 只写 `state/spaces-repair/<candidate>.json`，接入批次与回滚属后续（当前显式降级，**不要**把它当作已自动修复）。
- 查询：`npm run query -- "问题" --space thermal` 显式指定空间；`spaces.mode=directory` 时 `/api/query` 与 CLI 自动按需下钻，结果仍只读、不落 `views/spaces/`。B1 实际最多下钻 1 层。

**使用事件（`npm run usage -- ...`）**：

```bash
npm run usage -- report [--json]   # 事件量、类型分布、采样与保留期（只读）
npm run usage -- mine [--json]     # 缺口聚类、内容错误、系统问题、元反馈四分流
npm run usage -- prune             # 按保留期/上限清理（显式执行）
```

- 事件默认**关闭**；只有显式写 `state/usage-config.json`（如 `npm run demo:profile`）才追加 `state/usage-events.jsonl`。关闭时查询/反馈/Agent 链路字节级不变、零文件。
- schema v1 固定 7 类事件白名单（`query_result / citation_event / answer_feedback / agent_step / task_outcome / deliverable_feedback / skill_event`），未知类型整条拒绝；问题文本、反馈原文不落盘，只留归一化哈希；`event_id` 去重，写入失败隔离不打断业务请求。

**运营大盘（`npm run dashboard -- ...`）**：

```bash
npm run dashboard -- --period 7d [--space <id>] [--role system|business|space_admin] [--json]
npm run dashboard -- --period all          # 8 指标 + 空间×角色×渠道聚合
```

- 8 个指标：人类活跃率、Agent 活跃率、候选采纳率、决策采纳率、成品采纳率、资料完成率、无依据引用率、任务成功率。每个指标带 `numerator/denominator/window/definition_version=1.0.0`。
- 分母为 0 显示「样本不足」而不是 0；`min_cohort=5`（可由 `state/ops-config.json` 覆盖）以下抑制显示 `<5` 并保留 `raw_value`；ACL 默认拒绝，不回落全量；同一输入重建 4 个视图文件字节级一致。
- 只读读取（`/api/dashboard`）在无视图时返回 `built:false, reason:views_missing`，不即时写盘；显式 `npm run dashboard` 才写 `views/ops/`。B1 不写回事实账本。
- HTTP 只读端点：`GET /api/spaces`、`GET /api/spaces/audit`、`GET /api/dashboard?period=7d[&space=]`；`POST /api/spaces/scan` 仅根级 space_admin 可显式触发。

**演示姿态（`npm run demo:profile`）**：显式把当前工作区切到 `spaces.mode=directory` + `usage.enabled=true` + `evolution.mode=assist`，创建一个 `thermal-demo` 子库（3 页）并写 `state/demo-profile.json`；同时**覆盖** `state/auth.json`（`local` 模式）与 `state/users.json`，使子空间存在时仍满足 fail-closed 认证。演示账号 `maintainer` / `wiki-rsi-demo`（可用 `WIKI_RSI_DEMO_PASSWORD` 覆盖），仅限本机演示；已有自定义账号的工作区请勿直接执行本命令。该命令只改当前 `.work`，不修改 `fixtures/sandbox` 与默认 demo 基线；想回到单库运行 `npm run demo` 或 `npm run reset`（会重置整个工作区）。

### 置信度与审核策略

候选置信度默认由三个可复算分量合成（权重来自生效策略包，默认值与旧版一致）：

```text
confidence = 0.45 × 证据强度 + 0.35 × 归因覆盖率 + 0.20 × 自洽性
```

默认演示策略（`src/lib/review.mjs` 读取 `.work/policy/active.json`）：

- 门禁失败 → 直接驳回（原因 `gate_failed`；宪法层强制 `reject_gate_failed=true`）
- 高风险（例如"无来源新建页面"）→ 始终留在待人工队列，任何策略都不能把 `high` 加入 `auto_risks`
- 其余低/中风险且置信度 ≥ 0.70（默认 `review.auto_threshold`）→ 自动通过，审核人记为 `auto-demo`
- 人工可驳回、可通过、可改 `proposed_value` 后通过
- 调整阈值、风险范围、权重或限额必须通过 `npm run policy` 提案、验证与接受；不能直接改宪法层

> **重要**：自动通过只用于演示闭环。真实环境应逐条人工确认，或通过策略验证流程逐步收紧阈值与风险类型。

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
npm run ingest -- --doc coolant-spec-v2 [--dry-run] [--extractor rule|llm]   # v0.5 事实摄入
npm run ingest -- --all       # v0.5 全量初始化事实账本
npm run policy -- status      # v0.6 查看生效策略、宪法层与冻结验证集
npm run policy -- propose --auto   # v0.6 自动探索严格提升候选
npm run policy -- validate --candidate <policy_id>
npm run policy -- accept --candidate <policy_id>
npm run structure -- build    # v0.7 构建派生结构视图到 .work/views/
npm run structure -- status   # v0.7 查看清单、新鲜度与完整性
npm run structure -- verify   # v0.7 校验文件 sha256 与篡改/缺失
npm run scan -- full          # v0.9 手动触发一次全量扫描（分片 + 检查点）
npm run scan -- full --resume # v0.9 从检查点续扫
npm run evolution -- status   # v1.0 A1 进化账本模式、事件数与 verify 摘要
npm run evolution -- verify   # v1.0 A1 校验哈希链、批次配对、A3 授权与 manifest
npm run meta -- status        # v1.0 A1 只读查看元规则与最近元层批次
npm run auth -- check         # v1.0 A1 认证配置与 demo 三条件检查
npm run eval -- --workspace real --report  # v1.0 A2 真实轨道评测（未接入语料显式 L3）
npm run export -- knowledge-pack [--verify]   # v1.0 A2 导出/校验 AI 知识包
npm run smartness -- diagnose|quiz|report      # v1.0 A2 知识健康、遮蔽自测与记分卡
npm run spaces -- status|audit|verify          # v1.0 B1 目录模式状态与契约审计
npm run spaces -- init --mode directory        # v1.0 B1 显式切换到目录模式
npm run usage -- report|mine|prune             # v1.0 B1 使用事件只读报告/挖掘/清理
npm run dashboard -- --period 7d               # v1.0 B1 8 指标运营大盘（写 views/ops/）
npm run demo:profile                           # v1.0 B1 显式开启 directory + usage 的演示姿态
npm test                      # 全量测试，含回归门禁、HTTP 控制台、扫描调度、交互捕获、事实/策略/结构递归、企业工作流、v1.0 A1 账本/认证/进化闭环与 A2 双轨评测/知识包/智能成长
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
│  │  ├─ interactions.mjs 交互日志、实时缺口、备注候选、缺口报告
│  │  ├─ claims.mjs       v0.5 Claim 账本、决策日志、幂等源状态、纯函数对账
│  │  ├─ extractor.mjs    v0.5 可插拔抽取器（rule 默认 / llm 可选）
│  │  ├─ ingest.mjs       v0.5 单文档与全量摄入、校验、投影、批次提交
│  │  ├─ policy-config.mjs v0.6 默认策略配置与生效策略读取（缺失回退默认）
│  │  ├─ policy.mjs       v0.6 宪法层、冻结验证集、策略评估/生命周期与事件
│  │  ├─ structure.mjs    v0.7 派生结构视图、manifest 校验、幂等构建与状态
│  │  ├─ users.mjs        v0.9 双角色解析、守卫与审计
│  │  ├─ decision-window.mjs v0.9 决策窗口三类状态投影与动作
│  │  ├─ notify.mjs       v0.9 邮件/IM 通道、提醒、升级与 SLA
│  │  ├─ material-request.mjs v0.9 资料请求状态机、上传校验与隔离存储
│  │  ├─ rag-connector.mjs v0.9 远程 RAG API 替换与人工替换降级
│  │  └─ joint-query.mjs  v0.9 远程 + 本地联合召回与来源标注
│  ├─ commands/           demo / serve / query / eval / detect / propose / apply / rollback / reset / scan / schedule-plan / ingest / policy / structure
│  └─ ui/                 v0.9 控制台 `/` + 业务查询门户 `/portal`（原生 HTML/CSS/JS，无构建步骤）
├─ fixtures/sandbox/      合成知识库、来源、术语表、冻结真值、24 条查询
├─ tests/                 node:test 测试（含 v0.5/v0.6/v0.7 三层递归与 v0.9 企业工作流）
├─ openspec/              OpenSpec 设计文档（变更 + 能力规格）
├─ docs/                  架构图、设计速读
└─ .work/                 运行时沙箱（自动生成，内含独立 Git 仓库；policy/ 与 views/ 为运行时产物）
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
- [v0.5 事实递归提案](openspec/changes/wiki-rsi-v0-5-fact-recursion/proposal.md)
- [v0.5 设计](openspec/changes/wiki-rsi-v0-5-fact-recursion/design.md)
- [事实账本规格](openspec/changes/wiki-rsi-v0-5-fact-recursion/specs/claim-ledger/spec.md)
- [源文档摄入规格](openspec/changes/wiki-rsi-v0-5-fact-recursion/specs/raw-ingest/spec.md)
- [Claim 投影规格](openspec/changes/wiki-rsi-v0-5-fact-recursion/specs/claim-projection/spec.md)
- [v0.6 策略递归提案](openspec/changes/wiki-rsi-v0-6-policy-recursion/proposal.md)
- [v0.6 设计](openspec/changes/wiki-rsi-v0-6-policy-recursion/design.md)
- [策略宪法层规格](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-constitution/spec.md)
- [策略验证规格](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-validation/spec.md)
- [策略生命周期规格](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-lifecycle/spec.md)
- [策略运行期规格](openspec/changes/wiki-rsi-v0-6-policy-recursion/specs/policy-runtime/spec.md)
- [v0.7 结构递归提案](openspec/changes/wiki-rsi-v0-7-structure-recursion/proposal.md)
- [v0.7 设计](openspec/changes/wiki-rsi-v0-7-structure-recursion/design.md)
- [结构视图规格](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-views/spec.md)
- [结构完整性规格](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-integrity/spec.md)
- [结构生命周期规格](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-lifecycle/spec.md)
- [结构 CLI 规格](openspec/changes/wiki-rsi-v0-7-structure-recursion/specs/structure-cli/spec.md)
- [v0.8 企业智能体提案](openspec/changes/wiki-rsi-v0-8-enterprise-agent/proposal.md)
- [v0.8 设计](openspec/changes/wiki-rsi-v0-8-enterprise-agent/design.md)
- [LLM 适配规格](openspec/changes/wiki-rsi-v0-8-enterprise-agent/specs/llm-provider/spec.md)
- [外部来源同步规格](openspec/changes/wiki-rsi-v0-8-enterprise-agent/specs/external-source-sync/spec.md)
- [外接指引策略规格](openspec/changes/wiki-rsi-v0-8-enterprise-agent/specs/guideline-policy/spec.md)
- [自递归闭环规格](openspec/changes/wiki-rsi-v0-8-enterprise-agent/specs/agent-loop/spec.md)
- [企业混合问答规格](openspec/changes/wiki-rsi-v0-8-enterprise-agent/specs/agent-query/spec.md)
- [控制台企业 API 规格](openspec/changes/wiki-rsi-v0-8-enterprise-agent/specs/review-console/spec.md)
- [v0.9 企业知识工作流提案](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/proposal.md)
- [v0.9 设计（含复用接口冻结清单）](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/design.md)
- [企业双角色规格](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/specs/enterprise-roles/spec.md)
- [业务用户查询门户规格](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/specs/query-hmi/spec.md)
- [全量扫描规格](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/specs/full-scan/spec.md)
- [决策窗口规格](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/specs/decision-window/spec.md)
- [资料补充请求规格](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/specs/business-user-material-request/spec.md)
- [联合知识库规格](openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow/specs/joint-knowledge-base/spec.md)

校验命令：

```bash
openspec validate wiki-rsi-v0-1 --strict
openspec validate wiki-rsi-v0-2-regression-gate --strict
openspec validate wiki-rsi-v0-3-scan-schedule --strict
openspec validate wiki-rsi-v0-4-interaction-capture --strict
openspec validate wiki-rsi-v0-5-fact-recursion --strict
openspec validate wiki-rsi-v0-6-policy-recursion --strict
openspec validate wiki-rsi-v0-7-structure-recursion --strict
openspec validate wiki-rsi-v0-8-enterprise-agent --strict
openspec validate wiki-rsi-v0-9-enterprise-knowledge-workflow --strict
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
- v0.5 的事实递归只处理 `raw/index.json` 声明属性的实体级 Claim，不改写页面正文与 frontmatter 的 `attributes/sources`；默认规则抽取器是离线的，LLM 适配器为可选且与规则走同一套确定性校验；`DISPUTE` 只标注冲突，不会自动裁决。
- v0.6 的策略递归只做单参数邻域自动探索与冻结验证集严格提升，不做在线学习、多参数组合搜索或远程策略分发；验证集规模有限，因此判定偏保守；宪法层文件位于 `.work/policy/`，被篡改会拒绝加载，需要从干净工作区恢复。
- v0.7 的结构递归是只读派生展示，不把视图写回 wiki、不做新事实抽取或 LLM 摘要，也不自动定时重建；领域与社区规则简单可解释（标签 + 链接/共享来源共现），未引入图数据库或复杂社区发现；`.work/views/` 需显式运行 `npm run structure -- build` 生成。
- v0.9 的企业知识工作流仍是**本机演示**：角色用文件配置而非真实账号体系，`x-wiki-actor` 头可被伪造；**不做部门 / 车型 / 保密等级隔离**，门户对所有用户开放全量范围（演示时必须说明）；通知通道默认只记录到 `notifications.jsonl`，不真发邮件、不接真实 IM；远程 RAG 的 API 替换需要一个可用的对端服务，未配置时走人工替换并留痕；资料上传只做技术校验（白名单 / 大小 / 魔数 / SHA-256），内容正确性靠后续扫描发现，不做人工内容审核。
- v1.0 B1 的目录模式只支持 `single` 与 `directory`：`aggregated` 与 `full` 视图显式报 `SPACE_MODE_UNSUPPORTED`，不假装支持；实际下钻最多 1 层，空间摘要只用于路由、不进引文；`repair` 只生成候选，未接批次/回滚门禁；B2 的 L2/L3 分级、成品交付、影子 A/B 与外部空间健康检查仍留待后续。

## 8. 安全与隐私

- 不包含、不打印任何 API Key；演示不访问外部网络。
- 所有页面写入只发生在 `.work/wiki/`，并有独立 Git 历史；主仓库不受影响。
- 控制台只绑定 `127.0.0.1`，静态资源限制在 `src/ui/`，请求体限制 1 MB。
- 评测真值只在评测阶段读取，检测器代码不读真值文件。
- v0.9 起治理动作按角色守卫：越权请求返回 `403 FORBIDDEN_ROLE` 并写审计；上传文件按请求隔离到 `.work/uploads/<request_id>/`，文件名净化并计算 SHA-256，扩展名白名单与 20 MB 上限在服务端二次校验（前端校验不作为安全边界）。
- 联合查询日志脱敏：只落问题哈希与计数，不落原文。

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

**策略参数在哪里改？能直接编辑 `.work/policy/active.json` 吗？**

建议通过 `npm run policy -- propose --changes '<JSON>'` 生成候选，再 `validate` 与 `accept`，这样会经过宪法边界、冻结验证集严格提升校验、Git 提交和可回滚批次。直接改 active 文件绕过验证不会留下审计与批次；篡改宪法层或验证集会被 checksum 检测并拒绝加载。默认策略参数与 v0.5 硬编码完全一致。

**结构视图会改变 wiki 或查询评测吗？**

不会。`npm run structure -- build` 只写 `.work/views/`（并追加一行 `wiki/log.md` 审计记录），`loadStore` 仍只读 `wiki/*.md`；页面数、24 条查询评测、检测器缺口与 demo 指标不变。视图是只读派生展示，可 `verify` 校验篡改、同输入幂等重建、用 `rollback` 回滚结构批次。

**怎么确认工作区没有被测试意外改动？**

`npm test` 与各命令测试都在系统临时目录复制沙箱并初始化独立 Git，结束时清理临时目录；只有 `npm run demo` 会重置 `.work/`。本轮策略与结构测试只使用临时目录，`.work/` 保持原有干净基线。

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

**业务用户和系统用户怎么区分？**

配置在 `.work/state/users.json`（缺失时用内置默认用户），请求带 header `x-wiki-actor: <用户名>` 或 query `?actor=<用户名>`；不传时回落到 `default_role`（默认 `system`）。`GET /api/whoami` 可确认当前身份。业务用户能查、能补料；治理动作（审核 / 应用 / 回滚 / 全量扫描 / 远程替换）只有系统用户能做。

**门户里为什么没有审核按钮？**

门户是给业务用户的查询入口，只做「查」和「补」。治理控件全部留在控制台 `/`，避免业务用户误触高风险操作；从查询结果可以直接发起资料补充，回去由系统用户审核。
