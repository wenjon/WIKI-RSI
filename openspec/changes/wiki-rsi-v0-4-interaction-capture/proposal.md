# Proposal

## Why

当前系统能发现知识库缺口，但工程师在现场遇到的“答不上来”“现有页面不够用”和“口头经验”没有进入治理闭环：控制台只展示问答结果，低置信度查询不会留下可跟踪的缺口，工程师的备注也无法变成可审核的候选。知识库因此缺少来自真实使用现场的信号，缺口报告也难以回答“缺什么、为什么缺、该从哪里补”。

本变更把工程师交互作为一等输入：记录提问与追问，把覆盖不足转成实时缺口，把备注转成暂存候选，并提供可筛选的缺口报告。所有进入正式 wiki 的内容仍必须经过候选、门禁、人工审核和 Git 提交。

## What Changes

- 新增交互日志 `state/interactions.jsonl`，记录 `query`、`followup`、`note` 三类交互，包含交互 id、actor、原始文本、检索上下文、置信度/覆盖结果、父子关系和时间；重复提问按归一化 key 去重并累计出现次数。
- 新增实时缺口 `state/gaps-live.json`：低置信度提问自动生成 `coverage_gap`，工程师备注自动生成 `engineer_note`；缺口保留交互来源、证据、候选关联和状态。
- 新增备注捕获闭环：备注不直接写 wiki；无关联页面时生成 `CREATE_PAGE` 暂存草稿，有关联页面时生成 `APPEND_SECTION` 候选。候选仍经过白名单、schema、目标、保护页、内容有效性和重复检查门禁，进入人工审核后才可应用。
- 新增 `APPEND_SECTION` 页面操作：审核通过后把备注追加为目标页面的“工程师备注”章节，并写入变更记录；删除、覆盖正文等高风险操作仍不在白名单内。
- 新增只读缺口报告投影：把扫描缺口与实时缺口合并为统一视图，输出 `what`、`why`、`suggestion`、证据、关联候选、候选状态、来源、严重度和时间；控制台按状态与来源筛选，并可跳转到候选审核。
- 新增 API：`POST /api/interactions`（记录提问/追问/备注）、`GET /api/interactions`（交互与实时缺口）、`GET /api/gap-report`（缺口报告）；`GET /api/state` 增加交互计数、实时缺口计数、最近交互和报告投影。
- 控制台新增“缺口与交互”页：缺口统计、来源/状态筛选、缺口详情三问、关联候选跳转、提问/追问沙箱、备注捕获表单和最近交互日志。
- 明确边界：不自动应用备注候选，不跳过门禁/审核/Git；不接入外部聊天渠道、远程 Git 或多用户权限；不改变 v0.1–v0.3 的扫描、回归和审核语义。

## Capabilities

### New Capabilities

- `interaction-capture`: 工程师提问、追问和备注的持久化、去重、低置信度实时缺口、备注候选生成与 `APPEND_SECTION` 应用边界。
- `gap-report`: 扫描缺口与实时缺口的统一只读投影、三问字段、证据/候选关联、状态与来源筛选，以及缺口到审核台的跳转契约。

### Modified Capabilities

（无。现有 capabilities 均以变更内 spec 承载；本变更新增两个能力，不修改 v0.1–v0.3 的既有行为契约。）

## Impact

- 代码：新增 `src/lib/interactions.mjs`；修改 `src/lib/state.mjs`、`src/lib/candidates.mjs`、`src/lib/gates.mjs`、`src/lib/pageops.mjs`、`src/commands/serve.mjs`、`src/ui/index.html`、`src/ui/app.js` 与 `src/ui/style.css`。
- 数据：新增 `state/interactions.jsonl` 与 `state/gaps-live.json`；备注候选写入 `staging/` 与 `state/candidates.json`；缺口报告是只读投影，不单独持久化。
- 接口：新增 `POST /api/interactions`、`GET /api/interactions`、`GET /api/gap-report`；`GET /api/state` 增加 `counts.interactions`、`counts.live_gaps`、`interactions`、`live_gaps` 与 `gap_report`。
- 运行时：零新增依赖；交互与备注捕获使用现有文件存储和 Git 流程。
- 验证：新增 8 项交互测试，覆盖高/低置信度提问、去重、追问、备注候选、`APPEND_SECTION` 追加与应用和 HTTP 闭环；总测试数从 38 增至 46。
- 文档：新增本 OpenSpec 变更、README v0.4 说明与设计速读更新；`.work` 保持演示基线，不提交交互测试产生的临时数据。
