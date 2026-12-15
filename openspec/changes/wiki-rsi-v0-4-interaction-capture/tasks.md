# Tasks

## 1. 交互存储与查询

- [x] 1.1 在 `state.mjs` 增加 `state/interactions.jsonl` 和 `state/gaps-live.json` 路径；实现交互 JSONL 追加读取与实时缺口快照读写；验证旧工作区没有文件时按空列表读取且不报错
- [x] 1.2 实现 `query` / `followup` 记录：写入交互 id、actor、原始文本、拼接后的检索问题、置信度/证据/Top 页面和覆盖率；验证高置信度查询只写日志、不生成缺口
- [x] 1.3 实现追问父交互校验与上下文拼接；验证父交互不存在时报错、不产生半条记录，存在时 `parent_id` 和合并 query 正确
- [x] 1.4 实现重复问题归一化去重：按 `dedupe_key` 合并实时缺口，累计 `occurrences`、`interaction_ids` 和 `last_seen_at`；验证重复提问不产生第二条缺口

## 2. 实时缺口与备注候选

- [x] 2.1 实现低置信度实时缺口：只使用查询结果的 `coverage_gap`，包含证据、Top 3、置信度、严重度和来源；验证缺口进入统一报告且来源为 `interaction`
- [x] 2.2 实现无页面备注捕获：生成 `CREATE_PAGE` 草稿候选（draft、高风险、低置信）、`engineer_note` 缺口和交互日志；验证 wiki 页面数不变
- [x] 2.3 实现已有页面备注捕获：生成 `APPEND_SECTION` 候选，携带章节、正文、交互 id，目标页存在性校验失败时返回 400；验证候选保持待审核
- [x] 2.4 在 `candidates.mjs` 导出操作白名单并新增 `appendCandidate`，同步写 staging 与 `state/candidates.json`；验证备注候选 id 唯一且不覆盖已有候选

## 3. 门禁与页面应用

- [x] 3.1 在 `gates.mjs` 为 `APPEND_SECTION` 增加备注内容与重复备注门禁；验证短备注和重复备注被拦截，通过时候选可进入审核
- [x] 3.2 在 `pageops.mjs` 实现 `APPEND_SECTION`：向目标页正文末尾追加“工程师备注”章节和变更记录，保留 frontmatter 与现有正文；验证审核通过后页面变化且回归通过
- [x] 3.3 验证备注候选应用后写入 Git 提交，候选状态与缺口状态同步更新；验证未审核候选不会写入页面或 Git

## 4. API 与控制台

- [x] 4.1 在 `serve.mjs` 增加 `POST /api/interactions`、`GET /api/interactions`、`GET /api/gap-report`；验证非法类型/空文本返回 400，查询和备注返回完整结果
- [x] 4.2 扩展 `GET /api/state`：增加 `counts.interactions`、`counts.live_gaps`、最近交互、实时缺口和 `gap_report`；验证原审核/扫描字段不回归
- [x] 4.3 在控制台新增“缺口与交互”导航和视图：缺口统计、状态/来源筛选、列表、三问详情、证据、关联候选和上下文；验证筛选与选中状态正确
- [x] 4.4 增加交互沙箱和备注捕获表单：提问/追问提交后刷新并切到缺口页，备注提交后清空表单、提示候选 id 并保持 wiki 不变；验证空表单有错误提示
- [x] 4.5 实现缺口候选跳转审核台：点击候选后切换视图、选中候选并应用队列筛选；验证不会自动批准或应用
- [x] 4.6 补齐控制台样式与响应式布局：缺口/交互卡片、三段说明、候选按钮、日志行；验证 960px/720px 单列布局和现有视图无页面错误

## 5. 验证与交付边界

- [x] 5.1 新增 `tests/interaction.test.mjs` 覆盖高/低置信度提问、去重、追问、备注候选、`APPEND_SECTION` 追加与应用和 HTTP 闭环；验证 8 项全部通过
- [x] 5.2 运行 `node --check`、`npm test` 和 `openspec validate --all --strict`；验证总测试 46/46、OpenSpec 4/4 通过且无新增依赖
- [x] 5.3 浏览器验收缺口筛选、详情、候选跳转、交互表单和原视图；验证无 page error
- [x] 5.4 清理浏览器验收产生的交互、实时缺口和备注候选，复核 `.work` 回到 16 页 / 5 缺口 / 15 候选 / 2 pending / 0 交互 / 0 实时缺口，并确认 Git HEAD 未变、`schedule.mode=manual`
- [x] 5.5 更新 README、设计说明和版本号到 v0.4，记录交互 API、缺口报告和限制；验证文档命令可运行

## Workflow follow-up

- 实现完成并通过验证后，按项目流程归档本变更。
- 归档前确认 `.work` 没有遗留测试交互、实时缺口、备注候选或非 `manual` 调度配置。
