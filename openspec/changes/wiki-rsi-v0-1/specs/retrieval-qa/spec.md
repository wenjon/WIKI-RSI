# Spec Delta

## Purpose

定义"查询时读结构"的最小实现：索引路由、混合检索、整页阅读与带引用答案合成，并提供回答覆盖率信号，使知识库的"不知道"能够被显式暴露而不是编造。

## ADDED Requirements

### Requirement: 索引路由必须优先读取目录与索引
系统 SHALL 在回答查询前读取 `wiki/index.md` 的页面目录、标题、别名与摘要，用查询词与页面元数据匹配出候选页面集合，再进入检索阶段；索引缺失时 MUST 回退到全量页面元数据匹配并给出提示。

#### Scenario: 索引命中缩小候选
- **WHEN** 查询词匹配索引中某页面的别名
- **THEN** 该页面进入候选集合，且返回的检索路径包含"index"来源

### Requirement: 检索必须混合多种信号
系统 SHALL 以 BM25（标题、别名、标签、摘要与正文）、别名精确匹配、页面链接图扩展（1–2 跳）组合排序；返回结果 MUST 包含页面 id、标题、命中片段、分数与命中信号来源。

#### Scenario: BM25 与链接扩展共同排序
- **WHEN** 查询命中页面 A，且 A 链接到页面 B
- **THEN** 返回结果同时包含 A 与 B，B 的分数包含链接扩展信号并标注来源

### Requirement: 页面阅读必须返回结构与状态
系统 SHALL 在选中页面后返回整页内容、所属目录路径、回链列表、来源列表与冲突状态，使用户能判断答案的证据与新鲜度。

#### Scenario: 阅读页面附带回链与来源
- **WHEN** 检索选中页面 `sunroof-policy`
- **THEN** 返回结果包含该页面的回链页面 id 列表与来源文档列表

### Requirement: 答案必须带引用且不得编造
系统 SHALL 基于选中页面的正文片段合成抽取式答案，每一条结论 MUST 附页面 id、段落定位与来源文档 id；当证据不足时必须显式返回"知识库未覆盖"，禁止用常识补写结论。

#### Scenario: 证据充分时给出引用
- **WHEN** 查询命中页面且关键段落含来源 `policy-009`
- **THEN** 答案条目包含页面 id、段落文本与来源 `policy-009` 的引用

#### Scenario: 证据不足时显式未覆盖
- **WHEN** 查询的最高检索分低于阈值且无页面包含相关段落
- **THEN** 答案返回"知识库未覆盖"状态，不输出任何推测性结论

### Requirement: 回答必须输出覆盖率信号
系统 SHALL 为每次回答计算 `evidence_score` 与 `attribution_coverage`，当 `evidence_score` 低于校准阈值（v0.1 为 0.15）时 MUST 把该查询登记为 `coverage_gap` 候选，并把查询文本与 Top 命中传入缺口检测。

#### Scenario: 低覆盖查询转为缺口
- **WHEN** 查询回答的 `evidence_score` 低于 0.15
- **THEN** 系统输出 `coverage_gap=true` 并登记一条覆盖不足缺口

### Requirement: 查询接口必须提供结构化输出
系统 SHALL 提供 CLI 与 JSON 文件两种查询入口，输出包含 `answer`、`citations`、`pages`、`confidence`、`coverage_gap` 与 `trace`（检索路径与分数）。

#### Scenario: CLI 返回可直接消费的 JSON
- **WHEN** 用户运行查询命令并指定查询文本
- **THEN** 命令输出合法 JSON，包含上述字段，且不向 stdout 混入日志
