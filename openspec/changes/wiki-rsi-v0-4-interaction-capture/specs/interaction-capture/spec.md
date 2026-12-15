# Spec Delta

## Purpose

把工程师的真实提问、追问和现场备注作为可追踪输入：记录交互、把覆盖不足变成实时缺口、把备注变成受门禁保护的暂存候选，确保没有内容绕过审核直接进入知识库。

## ADDED Requirements

### Requirement: 交互日志持久化

系统 SHALL 在 `state/interactions.jsonl` 追加交互记录，支持 `query`、`followup`、`note` 三种类型。每条记录 SHALL 至少包含 `interaction_id`、`type`、`actor`、`text`（工程师原始输入）、`at`（ISO 时间）和该类型对应的结果字段；查询类记录 SHALL 包含实际检索使用的 `query`、置信度、证据覆盖、Top 页面和 `coverage_gap`；备注记录 SHALL 包含标题、关联页面（如有）、生成的候选 id 和缺口 id。

系统 SHALL 拒绝空提问、空备注、未知交互类型和不存在的追问父交互。备注内容 SHALL 至少 8 个字符，避免把无信息片段写进候选。

#### Scenario: 记录高置信度提问

- **WHEN** 工程师提交一个问题且检索结果高于覆盖阈值
- **THEN** 系统追加一条 `query` 交互，记录检索结果和 `coverage_gap=false`，不创建缺口，也不修改 wiki

#### Scenario: 拒绝无效交互

- **WHEN** 工程师提交空文本、未知类型，或引用不存在的父交互追问
- **THEN** 系统返回明确错误，不写交互日志、缺口或候选

### Requirement: 追问继承父交互

`followup` 交互 SHALL 引用一个已存在的查询类交互。系统 SHALL 把父交互的 `query` 与本次追问文本拼接成新的检索问题，并把父交互 id 写入 `parent_id`。检索结果和实时缺口 SHALL 使用拼接后的问题，而不是只检索追问文本。

#### Scenario: 追问使用父问题上下文

- **WHEN** 工程师在一条提问后提交追问
- **THEN** 新交互的 `query` 包含父问题和追问文本，`parent_id` 指向父交互，检索和缺口都基于合并后的上下文

### Requirement: 低置信度自动生成实时缺口

当查询结果的 `coverage_gap` 为真时，系统 SHALL 自动创建或合并一条 `coverage_gap` 实时缺口，来源标记为 `interaction`，并关联产生它的 `interaction_id`。缺口 SHALL 包含原始问题、证据、Top 页面、置信度、证据覆盖、严重度和时间。

重复提问 SHALL 按归一化问题 key 去重：不新增第二条同 key 缺口，只增加 `occurrences`、追加 `interaction_ids` 并更新 `last_seen_at`。高置信度查询 SHALL NOT 生成缺口。

#### Scenario: 低置信度进入缺口报告

- **WHEN** 工程师提问且检索证据覆盖低于阈值
- **THEN** 系统写一条实时缺口，带交互来源和证据，缺口的 `source=interaction`、`gap_type=coverage_gap`

#### Scenario: 重复低置信度提问去重

- **WHEN** 工程师再次提交与已有实时缺口归一化后相同的问题
- **THEN** 系统保留原缺口 id，累计出现次数和交互 id，不创建重复缺口

### Requirement: 备注生成候选而不直接入库

工程师备注 SHALL 先写交互日志，再生成暂存候选，不得直接写页面、重建索引或提交 Git。备注未关联页面时 SHALL 生成 `CREATE_PAGE` 候选，页面为 `draft`、低置信度、无正式来源，风险为高；备注关联已有页面时 SHALL 生成 `APPEND_SECTION` 候选，目标为原页面，风险为中。候选 SHALL 分配唯一的 `cand-note-*` id，写入 `staging/` 和 `state/candidates.json`，并立即执行现有门禁。

备注候选 SHALL 同时生成一条 `engineer_note` 实时缺口，关联候选 id，并在缺口报告中展示“尚未入库”或“页面缺少可追溯备注”的原因和补全建议。

#### Scenario: 无页面备注生成草稿候选

- **WHEN** 工程师写下一条 8 字符以上备注且未选择关联页面
- **THEN** 系统生成 `CREATE_PAGE` 候选、草稿页提案和 `engineer_note` 缺口，wiki 页面数不变

#### Scenario: 有页面备注生成追加候选

- **WHEN** 工程师选择已有页面并写下备注
- **THEN** 系统生成 `APPEND_SECTION` 候选，`page_id` 为目标页面，候选保持待审核

### Requirement: APPEND_SECTION 仍走门禁、审核与 Git

`APPEND_SECTION` SHALL 被加入候选操作白名单。门禁 SHALL 校验目标页面存在、页面未被保护、备注内容至少 8 字符，且页面正文尚未包含同一备注；任一失败时候选不得批准。

审核通过并应用后，系统 SHALL 在目标页面正文末尾追加“工程师备注”章节（允许指定章节名），在正文中追加变更记录，并继续执行原有页面 schema、死链回归和 Git 提交流程。应用 SHALL NOT 覆盖正文其他内容或删除已有页面内容。

#### Scenario: 备注候选通过审核后追加章节

- **WHEN** 一条 `APPEND_SECTION` 候选通过门禁并被批准应用
- **THEN** 目标页面新增“工程师备注”章节和变更记录，Git 产生包含该页面变更的提交，其他正文内容保留

#### Scenario: 重复备注被门禁拦截

- **WHEN** 目标页面正文已经包含同一备注
- **THEN** `note_duplicate` 门禁失败，候选不得自动通过，需人工处理

### Requirement: 交互 API

系统 SHALL 提供 `POST /api/interactions` 接收 `{ type, text, title?, page_id?, parent_id?, actor? }`，成功时返回记录、查询结果（查询类）或候选（备注类）以及关联缺口；非法类型或无效输入 SHALL 返回 `400`。系统 SHALL 提供 `GET /api/interactions` 返回最近交互与实时缺口；`GET /api/state` SHALL 暴露交互计数、实时缺口计数和最近交互。

#### Scenario: HTTP 记录低置信度提问

- **WHEN** 客户端向 `POST /api/interactions` 提交低置信度问题
- **THEN** 返回 `ok=true`、交互记录和实时缺口，随后 `GET /api/interactions` 能读到该交互和缺口

#### Scenario: HTTP 捕获备注

- **WHEN** 客户端向 `POST /api/interactions` 提交备注
- **THEN** 返回 `ok=true`、交互、候选和缺口，候选状态为待审核，页面文件未改变
