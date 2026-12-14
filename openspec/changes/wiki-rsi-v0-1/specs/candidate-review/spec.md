# Spec Delta

## Purpose

定义属性级候选补丁的生成、暂存、确定性门禁、三态人工审核、应用与回滚，以及候选采纳率与反馈校准的记录口径，确保自动化被限制在可验证、可解释、可撤销的边界内。

## ADDED Requirements

### Requirement: 候选必须是属性级最小补丁
系统 SHALL 将每个缺口转化为一条属性级候选，候选 MUST 包含 `candidate_id`、`gap_id`、`page_id`、`gap_type`、`operation`、`attribute`、`proposed_value`、`evidence`、`confidence`、`risk`、`status`；自由改写整页正文的候选 MUST 被拒绝。

#### Scenario: 断链候选生成
- **WHEN** 缺口为断链且目标页不存在
- **THEN** 候选生成 `CREATE_PAGE` 或 `REPLACE_LINK` 操作之一，并携带链接所在句子作为证据

#### Scenario: 整页重写被拒绝
- **WHEN** 候选的 `operation` 为 `REWRITE_PAGE`（不在白名单）
- **THEN** 系统拒绝该候选并记录拒绝原因"操作不在白名单"

### Requirement: 候选必须隔离在暂存区
系统 SHALL 把候选写入 `staging/`，在审核通过前 MUST NOT 修改 `wiki/` 下任何正式页面；每条候选的存储文件以 `candidate_id` 命名并保留生成时间与生成批次。

#### Scenario: 提案不触碰正式页面
- **WHEN** 一轮检测生成十条候选
- **THEN** `staging/` 出现十个候选文件，`wiki/` 页面内容保持不变

### Requirement: 门禁必须在应用前拦截非法补丁
系统 SHALL 在候选应用前执行确定性门禁：操作白名单、frontmatter/候选 schema、目标页存在性、新页面合法性、来源存在性与状态、版本单调性、生效日期、死链、冲突属性、别名去重、保护页与单页/单批限流；任一失败 MUST 阻止应用并记录失败原因。v0.1 在应用后运行评测并报告指标变化，自动回归门禁列入 v0.2。

#### Scenario: 来源不存在被拦截
- **WHEN** 候选引用来源文档 `doc-x`，而 `raw/` 中不存在该文档
- **THEN** 门禁判定失败，候选不能进入应用队列，原因记录为"来源不存在"

#### Scenario: 版本回退被拦截
- **WHEN** 候选尝试把页面来源版本从 `v3.0` 回退到 `v2.9`
- **THEN** 门禁判定失败，原因记录为"版本单调性冲突"

### Requirement: 高风险候选必须人工审核
系统 SHALL 根据 `risk` 与操作类型把候选分为可自动策略处理与必须人工审核两类；`risk=high`（无来源新建页）、保护页变更与任何正文改写 MUST 进入人工审核队列。v0.1 演示中，`cross_page_conflict` 与 `stale_content` 只做"标记状态/属性"的结构化操作、不改正文，允许按置信度进入自动策略。

#### Scenario: 高风险缺页候选进入人工队列
- **WHEN** 候选类型为 `coverage_gap` 且需要新建无来源页面（`risk=high`）
- **THEN** 候选状态为 `pending`，在审核界面可见且不被自动应用

### Requirement: 审核必须提供三态反馈且驳回留因
审核界面与 API SHALL 支持通过、驳回、修改后通过三种决策；驳回 MUST 记录原因分类（证据不足、属性错配、表述冗余、重复、门禁未通过、其他），修改后通过 MUST 记录修改前后的差异。

#### Scenario: 驳回必须选择原因
- **WHEN** 审核人驳回候选 `cand-12`
- **THEN** 决策记录包含 `verdict=reject`、原因分类、审核人与时间

#### Scenario: 修改后通过记录 diff
- **WHEN** 审核人修改候选取值后通过
- **THEN** 决策记录包含原始取值、修改后取值与审核人

### Requirement: 应用必须遵守 PageOps 事务与 Git 审计
系统 SHALL 仅应用已通过门禁与审核的候选，按批次调用 PageOps 原子应用；每批应用 MUST 生成一次 Git commit，commit 信息包含批次 id 与候选列表。

#### Scenario: 批准批次提交
- **WHEN** 三名候选通过审核并触发应用
- **THEN** 三个页面变更同时写入，日志追加，Git 产生一个包含批次信息的 commit

### Requirement: 已应用批次必须可回滚
系统 SHALL 支持按批次回滚已应用的候选，回滚 MUST 在界面与日志中记录原因，并产生一次新的 Git commit 说明回滚内容。回滚 MUST 按最新未回滚批次倒序执行（LIFO），越序请求 MUST 被拒绝；回滚完成后对应候选 MUST 回到 `APPROVED` 且清除应用批次字段，允许修正后重新应用。连续回滚 MUST 不留下未提交的 `wiki/log.md`。

#### Scenario: 有害补丁回滚
- **WHEN** 用户对某批次发起回滚并填写原因"引入错误阈值"
- **THEN** 页面恢复到应用前内容，操作日志记录回滚批次、原因与操作者，Git 中出现对应回滚 commit

#### Scenario: 连续回滚不脏工作树
- **WHEN** 用户依次回滚两个已应用批次
- **THEN** 两次回滚都成功，第二个批次回滚后 `git status` 中 `wiki/` 无未提交修改，候选回到可重新应用状态

### Requirement: 反馈必须用于确定性校准
系统 SHALL 统计按缺口类型的提案数、通过数、驳回数与采纳率。v0.1 记录这些统计并在报告中按类型展示；按驳回率自动提高门槛或降级为只读提示列入 v0.2，调整记录需可追溯。

#### Scenario: 高驳回率提高门槛
- **WHEN** v0.2 中 `alias_missing` 类候选最近 10 条中 6 条被驳回
- **THEN** 下一轮该类候选的置信度阈值被提高，并在状态文件中记录调整前后阈值
