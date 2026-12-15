# Spec Delta

## Purpose

把扫描缺口和交互产生的实时缺口统一成一个可解释、可筛选、可追溯到候选的只读报告，让工程师知道缺什么、为什么缺、下一步从哪里补。

## ADDED Requirements

### Requirement: 统一缺口投影

系统 SHALL 从 `state/gaps.json` 和 `state/gaps-live.json` 读取缺口并生成只读报告，不修改缺口、候选或页面。报告 SHALL 对每条缺口输出统一的 `status`、`source`、`target_page_title`、`candidate_ids` 和 `candidate_statuses`；`source` SHALL 为 `scan` 或 `interaction`，同一 `gap_id` 不得在报告中重复出现。

缺口状态 SHALL 由关联候选的当前状态推导：无关联候选为 `open`；全部已应用为 `applied`；存在待审核或已批准候选为 `pending`；其余为 `rejected`。报告本身 SHALL NOT 改变候选状态。

#### Scenario: 合并两类缺口

- **WHEN** 工作区同时存在扫描缺口和工程师交互产生的实时缺口
- **THEN** 报告同时包含两类缺口，扫描缺口来源为 `scan`，交互缺口来源为 `interaction`，且同 id 缺口只出现一次

#### Scenario: 报告不改变状态

- **WHEN** 用户多次读取缺口报告
- **THEN** 缺口文件、候选状态、页面和 Git HEAD 均不变

### Requirement: 缺口三问字段

报告中的每条缺口 SHALL 提供三个可直接展示的说明字段：

- `what`：缺什么，必须指明具体页面、术语实体、查询或来源对象；
- `why`：为什么缺，必须说明证据不足、来源过期、链接断链、备注无正式来源等可核查原因；
- `suggestion`：建议从哪里补全，必须说明补充来源、建立页面、追加备注章节、修正链接或由知识 Owner 裁决等下一步。

若缺口关联候选，`suggestion` SHALL 提及候选 id 并说明审核后方可写入。说明字段 SHALL 基于缺口数据生成，不得使用与证据无关的静态文案；缺少置信度或证据覆盖时 SHALL 回退到证据文本，不得把缺失值伪装成 0%。

#### Scenario: 覆盖不足说明具体对象

- **WHEN** 报告展示一条来自低置信度提问的覆盖缺口
- **THEN** `what` 指出具体问题或术语实体，`why` 展示证据覆盖和置信度（或证据文本），`suggestion` 提示先补来源/备注再建页

#### Scenario: 工程师备注说明治理原因

- **WHEN** 报告展示一条工程师备注缺口
- **THEN** `why` 说明该知识尚无正式来源且未经 Owner 审核，`suggestion` 说明审核后追加章节或新建页面

### Requirement: 证据与候选关联

报告 SHALL 保留缺口的证据列表和上下文（查询、置信度、Top 页面、交互 id 等），并为每条缺口给出关联候选 id、候选状态和可跳转的审核入口。候选关联 SHALL 同时匹配 `candidate.gap_id` 与缺口的 `candidate_ids`，避免只按单一字段漏链。

#### Scenario: 缺口定位候选

- **WHEN** 一条缺口存在待审核候选
- **THEN** 报告返回该候选 id 和 `pending` 状态，控制台可从缺口详情跳转到审核台并选中该候选

#### Scenario: 候选状态同步

- **WHEN** 关联候选被审核或应用后再次读取报告
- **THEN** 缺口状态和 `candidate_statuses` 反映最新候选状态

### Requirement: 筛选与只读视图

控制台 SHALL 提供“缺口与交互”视图，展示缺口总数、待补、已挂候选、已写入和来自交互的缺口统计；筛选 SHALL 提供全部/待补/已挂候选/已写入，以及实时/扫描来源，并显示各筛选项数量。缺口列表 SHALL 显示类型、严重度、标题、候选关联状态和来源；选中缺口 SHALL 展示三问、证据、关联候选和上下文。

该视图 SHALL NOT 提供直接修改页面、绕过审核或自动应用候选的控件。跳转到候选只改变当前视图和选中项，不改变候选状态。

#### Scenario: 按来源筛选

- **WHEN** 用户选择“实时缺口”筛选
- **THEN** 列表只显示 `source=interaction` 的缺口，统计和详情仍可读取

#### Scenario: 从缺口跳到审核台

- **WHEN** 用户点击缺口详情中的候选按钮
- **THEN** 控制台切换到审核工作台并选中该候选，不自动批准或应用

### Requirement: 缺口报告 API

系统 SHALL 提供只读 `GET /api/gap-report` 返回 `{ gaps }`；`GET /api/state` SHALL 包含同一份 `gap_report`、`counts.live_gaps` 和最近交互，供控制台一次加载。API SHALL NOT 接受写入参数，SHALL NOT 触发扫描、审核或应用。

#### Scenario: API 返回统一报告

- **WHEN** 客户端请求 `GET /api/gap-report`
- **THEN** 返回按缺口投影生成的数组，字段包含三问、证据、候选和来源，且不改变任何文件
