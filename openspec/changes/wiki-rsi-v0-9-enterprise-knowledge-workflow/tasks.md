# Tasks

> 阶段一「需求澄清」已完成（2026-12-20），六个能力规格已定稿；以下为**阶段二实现任务**，未勾选表示尚未开始。实现原则：零新增运行时依赖、ESM `.mjs`、复用 v0.1–v0.8 既有模块、默认保持 `schedule.mode = manual`。

## 0. 需求澄清（已完成）

- [x] 0.1 确认 SAG 含义与联合方式：远程 RAG = 原文证据层，本地 SAG = 结构化事件/属性索引层，检索与融合阶段协同。
- [x] 0.2 确认双角色：知识 Owner（高频 + 上传）与系统用户（低频 + 全量更新）为不同角色。
- [x] 0.3 确认全量扫描：每天一次 + 手动触发；轻量级串行分片 + 检查点续扫。
- [x] 0.4 确认自动更新边界与通知：高置信自动更新仅告知、其余手动决策；批次/Git/回滚；邮件必须 + IM、超时/升级/认领/SLA、平白话术。
- [x] 0.5 确认资料上传约束：docx/md/pptx/pdf/xlsx；技术校验自动、内容校验靠扫描。
- [x] 0.6 确认查询 HMI：独立门户、全量范围、所有用户可查、可从结果发起资料补充。
- [x] 0.7 确认远程 RAG 接入：5 类内容，优先 API 替换、不支持则手动替换。
- [x] 0.8 确认不隔离：比赛项目暂不做部门/车型/保密等级隔离（演示文稿中说明）。
- [x] 0.9 确认验收指标：采纳率、缺口准确率 + 扫描耗时/资源、通知响应、资料回传完成率、查询满意度。

## 1. 基线准备

- [x] 1.1 建立实现基线：确认 `npm test` 81/81、`openspec validate --all --strict` 通过、`schedule.mode` 为 `manual`、`.work` 无残留产物；验证三项检查通过后再动代码
- [x] 1.2 冻结复用接口清单：核对 `scanner.mjs` / `scheduler.mjs` / `sync.mjs` / `ingest` / `agent-query.mjs` / `interactions` / `serve.mjs` 的现有导出，新模块只依赖已存在导出；验证无跨层直改内部实现（清单已写入 design.md「复用接口冻结清单」）
- [x] 1.3 定义 v0.9 新增模块目录约定（`src/lib/*.mjs` 与 `src/ui/portal.*`），避免与治理控制台耦合；验证设计草案 T1–T6 的文件落点一致（已写入 design.md 目录约定）

## 2. 双角色与权限（enterprise-roles）

- [x] 2.1 新增 `src/lib/users.mjs`：角色常量（`business` / `system`）、`readUsers`、`resolveRole`，默认从 `.work/state/users.json` 读取并支持单一部署账号兜底；验证缺文件返回默认角色且不抛错（默认值走 `users-defaults.mjs` 以避免与 `state.mjs` 循环依赖）
- [x] 2.2 实现权限守卫 `requireSystemRole` / `requireBusinessRole`：治理动作（审核、回滚、扫描配置、发起资料请求）限 `system`，上传限 `business`（允许 system 代传并留痕）；验证 business 调用治理 API 返回 403（实测 `POST /api/scan` → 403 `FORBIDDEN_ROLE`）
- [x] 2.3 审计落盘：关键动作写 `.work/state/events.jsonl`（操作者、角色、时间、对象、结果）；验证上传/审核/回滚/扫描触发均有条目（`auditAction` 复用 `appendEvent`，实测写入 `type=audit` 记录）
- [x] 2.4 `serve.mjs` 接入：新增 `GET /api/whoami`，对既有治理路由挂守卫，默认角色为 `system` 以保持既有行为；验证既有 81 项测试默认路径不受影响（`tests/server.test.mjs` 通过，默认 actor 走 system）

## 3. 查询 HMI 门户（query-hmi）

- [x] 3.1 新增 `src/ui/portal.html` 与 `src/ui/portal.js`：查询输入、答案区、证据引用、证据不足提示、缺口展示、反馈控件、会话历史；验证页面无治理操作入口
- [x] 3.2 门户查询接入 `GET /api/query/agent`（`llm=0` 离线可用）与 `POST /api/interactions`（追问/备注捕获）；验证低置信度查询自动进缺口并在门户展示
- [x] 3.3 「我有资料可上传」入口：从查询结果调用资料请求接口创建/关联请求并保留查询关联；验证上传后状态可回查该查询
- [x] 3.4 视角隔离：门户 DOM 不渲染 `data-nav` 治理项与审核/回滚/扫描控件；验证治理控制台 `serve.mjs` 原有页面与导航不变
- [x] 3.5 `serve.mjs` 路由 `/portal` 返回门户静态页并复用现有静态资源方式；验证健康检查、`/api/state` 契约不变

## 4. 全量扫描（full-scan）

- [x] 4.1 扩展 `src/lib/scanner.mjs`：新增 `runFullScan(workDir, options)`，默认每片 20 页、并发 1（串行）、窗口上限 10 分钟、页面预算 200；验证参数可由配置覆盖（`FULL_SCAN_DEFAULTS` + `schedule.full_scan` 覆盖，实测 `maxPages:10` 停在 `page_budget`）
- [x] 4.2 检查点与续扫：`.work/state/scan-checkpoints.json` 每片落盘，`resume` 从检查点继续且跳过已完成未变更分片；验证中断后恢复不重复处理分片（实测续扫 `pages_skipped:14`、`shards_skipped:1`）
- [x] 4.3 锁与互斥：复用 `state/scan.lock`，过期 30 分钟可清理/接管并记录原因；验证手动与定时并发触发时后者被跳过并留痕（实测过期锁接管写入 `lock_takeover.reason=expired`，有效锁返回 `status=skipped reason=locked`）
- [x] 4.4 调度接入：`schedule.json` 增加 `full_scan` 每日任务（默认低峰时段）；`schedule.mode` 仍默认 `manual`；验证默认配置不改变既有调度行为（`full_scan` 独立于 `jobs` 数组，避免改动 v0.1–v0.8 三层契约；调度器 `enableFullScan` 默认关闭、`serve` 显式开启；既有 21 项调度测试全绿）
- [x] 4.5 结果分发：产出全量缺口报告与相对上轮差异（新增/持续/已消除），写入既有 gap-report 投影并进入决策窗口；验证三类差异计数正确
- [x] 4.6 可观测：运行记录包含开始/结束、耗时、资源用量、扫描页数、缺口计数、失败原因、恢复检查点；验证记录可读且不含敏感信息（记录含 `elapsed_ms`、`resource.rss_mb`、`stop_reason`、`lock_takeover`、`checkpoint`，仅存缺口 id 与页哈希）
- [x] 4.7 入口：`npm run scan -- full [--resume]` 与 `POST /api/scan/full`（`system` 角色）；验证参数错误返回 400、dry-run 不落盘（CLI `full`/`--tier full`/`--resume` 实测通过；API 默认角色成功、`owner` 返回 403；`runFullScan` 支持 `dryRun` 预览不落盘）

## 5. 告知与决策窗口（decision-window）

- [x] 5.1 新增 `src/lib/decision-window.mjs`：从候选/批次/缺口投影三类状态（`auto_updated` / `manual_decision_required` / `still_missing`），单一事实源不建第二套状态；验证三类计数与既有候选队列一致
- [x] 5.2 自动更新边界：门禁与回归通过且达阈值的**高置信度**候选走自动批次并仅告知；其余进 `manual_decision_required`；验证高置信自动写入留批、低置信不写入
- [x] 5.3 新增 `src/lib/notify.mjs`：邮件（必须）与 IM（具备时）通道适配、**平白话术**模板、超时提醒、升级、认领与 SLA，状态写 `.work/state/notifications.jsonl`；验证 mock 通道发送留痕、超时触发升级
- [x] 5.4 决策 API：`GET /api/decision-window`、`POST /api/decision-window/items/:id/action`（approve/reject/modify/request-material/ignore）；验证驳回必须给原因、每次决策写审计
- [x] 5.5 控制台视图：在分组侧栏挂载「决策窗口」，含三类分区、回滚入口与通知状态徽标；验证沿用 v0.4 侧栏结构且旧 hash 仍兼容
- [x] 5.6 资料请求联动：决策项可直接发起资料请求并关联回该缺口；验证请求状态在决策项上可见

## 6. 资料请求与自助上传（business-user-material-request）

- [x] 6.1 新增 `src/lib/material-request.mjs`：请求状态机（`requested` / `notified` / `uploaded` / `validating` / `linked` / `closed` / `cancelled`），可关联缺口/页面/Claim/查询/候选；验证非法状态跃迁被拒绝
- [x] 6.2 自助上传接口 `POST /api/material-requests/:id/upload`：`business` 权限、白名单 docx/md/pptx/pdf/xlsx、大小上限、SHA-256、存储隔离 `.work/uploads/<request_id>/`，不覆盖 wiki；验证越权与类型不符被拒且状态不变
- [x] 6.3 技术校验自动化：类型/大小/哈希/上传人/关联请求一次完成；验证校验通过推进到 `validating`→`linked`
- [x] 6.4 内容校验靠扫描：上传资料经既有 `sync` + `ingest` 进入 raw/候选，质量问题由周期或手动扫描发现，不依赖人工内容审核；验证链路打通且不引入人工审核步骤
- [x] 6.5 回执与流转：状态回写请求与缺口并通知发起人与上传人；`GET /api/material-requests` 对 `business` 只返回自身、对 `system` 返回全量；验证两种视角数据隔离
- [x] 6.6 页面：资料请求列表、详情、上传控件与状态跟踪（门户侧），系统侧在决策窗口可见请求状态；验证两处状态一致

## 7. 联合知识库（joint-knowledge-base）

- [x] 7.1 新增 `src/lib/rag-connector.mjs`：远程内容白名单（docx/md/pptx/pdf/xlsx）、`replaceViaApi`（优先）与 `manualReplace`（API 不支持时）双通道，登记来源与版本；验证两通道均留痕且可回滚
- [x] 7.2 新增 `src/lib/joint-query.mjs`：本地 SAG 召回与远程 RAG 召回联合融合，统一引用格式并标注来源类型（`remote` / `local`）；验证混合结果每条引用带来源
- [x] 7.3 降级路径：远程不可达/超时/认证失败时降级为本地 SAG 并记 `fallback_reason`；验证本地查询不中断且降级原因可见
- [x] 7.4 写入边界：远程内容进入本地前必经 `sync`/`ingest`/候选/审核/Git；远程来源废止触发本地过期提示与重编译建议；验证未经验证的内容不会直接覆盖主 Wiki
- [x] 7.5 可观测：`.work/state/joint-queries.jsonl` 记录来源、耗时、失败与降级原因，不记录敏感凭据；验证日志脱敏
- [x] 7.6 接口：`POST /api/rag/replace`、`POST /api/rag/manual-upload`（`system` 角色），`GET /api/query/agent` 增加联合来源标注；验证契约与权限守卫

## 8. 测试

- [x] 8.1 新增 `tests/v09-workflow.test.mjs`：覆盖角色守卫、门户查询闭环、全量扫描分片/检查点/锁、决策窗口三类状态与通知 SLA、资料上传白名单与关联、联合检索降级
- [x] 8.2 回归：`npm test` 全绿（既有 81 项 + 新增），既有断言不改；验证无 flaky（连续两次通过）
- [x] 8.3 端到端演练：几十个文档规模下走通「全量扫描 → 决策窗口 → 资料请求回传 → 联合查询」主链路，验证产出缺口报告与审计记录

## 9. 文档与交付

- [x] 9.1 `package.json`：版本升 `0.9.0`，新增脚本与 `test` 列表补 `tests/v09-workflow.test.mjs`
- [x] 9.2 更新 `README.md`（双角色入口、查询门户、决策窗口、联合知识库）、`docs/DESIGN-NOTES.md`，新增 `docs/V0.9.0_ENTERPRISE_WORKFLOW.md`
- [x] 9.3 更新本变更 `tasks.md` 勾选与 `design.md` 实现偏差记录；验证 `openspec validate --all --strict` 通过
- [ ] 9.4 基线复核：`.work` 不残留上传/检查点/通知产物，`schedule.mode` 保持 `manual`，Git 与远端同步后推送

## Workflow follow-up

- 归档时 `openspec sync` 把六个新能力合并到主规格。
- 演示文稿需明确说明：本阶段不做部门隔离、车型隔离与保密等级隔离。
- 通知渠道默认以文件落盘/mock 记录，真实邮件与 IM 接入需另行配置凭据。
