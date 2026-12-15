# Design

## Context

v0.1–v0.3 已经具备确定性扫描、候选、门禁、人工审核、回归检查和 Git 提交。现有缺口主要来自扫描器，回答的是“页面/来源/链接有什么缺陷”；但工程师在现场提问时得到的“没查到”“页面没讲清楚”和“口头经验”没有进入系统。控制台目前只有查询沙箱，没有交互日志、实时缺口或备注候选。

本变更要在不改变原有审核链路的前提下，把真实使用信号接到缺口报告和候选队列。约束仍然是零运行时依赖、文件工作区、中文 UI 和所有正式写入走 Git。

## Goals / Non-Goals

**Goals:**

- 持久化提问、追问和备注，支持去重和父子上下文。
- 低置信度查询自动转成实时缺口，进入统一缺口报告。
- 备注转成暂存候选，复用现有门禁、审核和 Git 应用链路。
- 增加 `APPEND_SECTION` 操作，允许审核后向已有页面追加工程师备注，不覆盖正文。
- 缺口报告回答“缺什么 / 为什么缺 / 建议从哪补”，并关联候选、支持筛选。
- 控制台提供完整闭环：提问 → 缺口 → 备注 → 候选 → 审核 → Git。

**Non-Goals:**

- 不自动应用备注或降低现有审核门禁。
- 不接入外部聊天工具、语音转写或多用户权限。
- 不实现反馈自适应、自动扩查询集或远程 Git。
- 不把 `.work` 的测试交互数据提交到仓库。

## Decisions

### D1. 交互日志用 JSONL，缺口用 JSON 快照

```text
POST /api/interactions
        │
        ├─ query/followup ──► query(store, glossary, index)
        │       ├─ result.coverage_gap ? ──► gaps-live.json（按 normalized key 合并）
        │       └─ interactions.jsonl（追加一条）
        │
        └─ note ──► candidate（staging/ + candidates.json）
                ├─ gateCandidate()
                ├─ gaps-live.json（engineer_note）
                └─ interactions.jsonl
```

- 交互是追加型事实，适合 JSONL；不重写历史，便于审计。
- 实时缺口是需要合并计数和状态的当前视图，适合小 JSON 快照；重复 query 按 `dedupe_key` 只更新 `occurrences`、`interaction_ids` 和 `last_seen_at`。
- 缺口 id 由交互 id 派生：`gap:interaction:<interaction_id>` 或 `gap:engineer_note:<interaction_id>`，避免随机 id 破坏追溯。

**替代方案：** 每条交互单独生成缺口。重复提问会产生大量重复缺口，且无法累计出现次数，不选。

### D2. 低置信度判定复用查询结果，不另造阈值

实时缺口只在 `query()` 返回 `coverage_gap=true` 时生成，阈值和证据评分沿用查询模块。缺口保留 `context.confidence`、`context.evidence_score`、`context.top3` 和证据列表；报告只读取这些字段，不重新计算。

- 严重度按证据覆盖：`< 5%` 为高，否则为中。
- 查询结果写日志前裁剪为 Top 3 页面 id，控制台仍能展示证据，但日志不无限增长。
- 追问把父问题与追问文本拼接，查询上下文更完整；父交互不存在时直接报错，不生成半条记录。

**替代方案：** 交互层自己定义“低置信度”。会和扫描/评测口径不一致，报告无法解释，不选。

### D3. 备注捕获复用候选、门禁和 Git，不直接写 wiki

备注先形成候选：

| 场景 | 操作 | 风险 | 置信度 | 页面 |
| --- | --- | --- | --- | --- |
| 未选择页面 | `CREATE_PAGE` | 高 | 0.31 | 草稿页，`status=draft`，无来源 |
| 选择已有页面 | `APPEND_SECTION` | 中 | 0.5 | 目标页不变，候选携带章节和正文 |

候选写入 `staging/` 和 `state/candidates.json`，状态始终为 `pending`；`gateCandidate()` 立即执行。`APPEND_SECTION` 新增两类门禁：

- `note_content`：备注正文至少 8 字符；
- `note_duplicate`：目标页面正文不得已包含同一备注。

应用阶段在 `pageops` 中追加“工程师备注”章节和变更记录，保留 frontmatter/正文其他内容，再由现有审核应用命令写 changelog、回归检查和 Git 提交。

**替代方案：** 备注直接追加页面或直接入库。会绕过白名单、门禁和人工审核，正是本项目要避免的路径，不选。

### D4. 缺口报告是只读投影，不落第三份缺口文件

`buildGapReport(workDir)` 合并 `state/gaps.json` 与 `state/gaps-live.json`，去重后为每条缺口附加：

- `source`：`scan` / `interaction`；
- `target_page_title`：关联页面标题；
- 三问：`what`、`why`、`suggestion`；
- 候选：`candidate_ids`、`candidate_statuses`；
- 统一状态：无候选 `open`，全应用 `applied`，有 pending/approved `pending`，其余 `rejected`。

报告不写文件。`GET /api/state` 和 `GET /api/gap-report` 每次按当前文件重新投影，因此候选状态变化后刷新即可同步。候选关联同时匹配 `candidate.gap_id` 与缺口 `candidate_ids`，兼容扫描缺口和备注候选的不同存储方式。

**替代方案：** 生成 `gap-report.json` 缓存。会引入第三份状态和失效问题，不选。

### D5. 控制台交互页是“捕获 + 阅读”，不是编辑器

“缺口与交互”视图分三块：

1. 缺口报告：统计、状态/来源筛选、列表、选中详情（三问 + 证据 + 候选按钮 + 上下文）。
2. 交互沙箱：提问/追问文本、交互类型、提交按钮；提交后刷新状态并切到缺口页。
3. 备注捕获：标题、关联页面选择、备注正文；提交后只生成候选，提示候选 id，不写入 wiki。

候选按钮只切换视图并选中候选，不自动审核；页面不提供“直接写入”“跳过门禁”或自动应用控件。交互日志展示最近 12 条，包含类型、actor、时间、结果、缺口和候选入口。

### D6. API 与错误边界

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| `POST` | `/api/interactions` | `type=query/followup/note`；成功返回交互、查询结果或候选、关联缺口；非法输入 400 |
| `GET` | `/api/interactions` | 最近交互 + 实时缺口 |
| `GET` | `/api/gap-report` | 统一缺口报告，只读 |
| `GET` | `/api/state` | 增加交互计数、实时缺口计数、最近交互、`gap_report` |

错误边界：空文本、未知类型、过短备注、不存在的父交互、不存在的目标页面都返回 400 和中文原因；门禁失败仍返回候选与 `gate`，由审核台处理，不抛 500。

## Implementation Map

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 交互/缺口 | `src/lib/interactions.mjs` | 读写 JSONL、记录 query/followup/note、去重、候选捕获、报告投影 |
| 工作区 | `src/lib/state.mjs` | `interactions`、`gaps-live` 路径 |
| 候选 | `src/lib/candidates.mjs` | `APPEND_SECTION` 操作、`appendCandidate` 同步 staging 与索引 |
| 门禁 | `src/lib/gates.mjs` | 备注内容/重复门禁 |
| 页面操作 | `src/lib/pageops.mjs` | 追加“工程师备注”章节与变更记录 |
| 服务 | `src/commands/serve.mjs` | 交互/报告 API、`buildState` 扩展 |
| 控制台 | `src/ui/index.html`、`src/ui/app.js`、`src/ui/style.css` | 缺口与交互视图、表单、筛选、跳转 |
| 测试 | `tests/interaction.test.mjs` | 8 项后端与 HTTP 闭环 |

验证命令：

```bash
npm test
openspec validate --all --strict
```

预期：`npm test` 46/46 通过；OpenSpec 4/4 通过；控制台无 page error；`.work` 保持 16 页、5 条扫描缺口、15 条候选、2 条 pending、`schedule.mode=manual`。

## Risks / Trade-offs

| 风险 | 缓解 |
| --- | --- |
| 交互日志无限增长 | 只追加必要字段；控制台只读最近 60 条/日志最近 12 条 |
| 重复提问产生大量缺口 | 按归一化问题 key 合并，累计出现次数，不新增重复 id |
| 备注候选绕过治理 | 候选始终 pending，必须先过门禁和人工审核；应用仍走 Git |
| `APPEND_SECTION` 破坏页面结构 | 只追加到正文末尾，不修改 frontmatter；新增内容/重复门禁；应用后执行回归 |
| 缺口说明与证据不一致 | 三问只从缺口字段和证据生成；缺少置信度时回退到证据文本，不伪造 0% |
| 报告状态与候选不同步 | 报告每次从候选文件实时投影，不缓存 |
| 浏览器测试污染 `.work` | 测试写临时工作区；浏览器验收后删除交互/实时缺口/备注候选并复核 counts |

## Migration Plan

- `ensureWork` 为旧工作区补足新路径；旧工作区没有 `interactions.jsonl` 或 `gaps-live.json` 时按空列表读取，不报错。
- `state/gaps.json` 保持不变；新报告只读合并，不需要迁移历史缺口。
- 现有候选文件新增 `APPEND_SECTION` 操作时不改写旧候选；旧操作仍走原门禁与页面操作。
- 回滚：删除交互/缺口文件和 `APPEND_SECTION` 分支即可回到 v0.3 行为；已应用的备注页面仍保留在 Git 历史中。

## Open Questions

- 重复提问的合并窗口是永久累计还是按时间衰减？当前选择永久累计并显示 `occurrences`，后续可加时间窗口。
- 备注候选在知识 Owner 审核时是否需要强制补充来源？当前用高风险和门禁提示，但不伪造来源；后续可增加“备注升级为正式页”的专用门禁。
- 是否接入外部聊天渠道作为交互来源？当前只做控制台/HTTP 捕获，后续可做渠道适配层。
