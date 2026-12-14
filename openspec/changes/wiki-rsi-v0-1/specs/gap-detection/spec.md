# Spec Delta

## Purpose

定义知识缺口的六类可判定枚举、确定性检测规则、证据定位与置信度构成，使"知识库缺什么"能够被稳定识别、复现、计分并转化为候选补丁。

## ADDED Requirements

### Requirement: 缺口类型必须收敛为六类枚举
系统 SHALL 使用固定的六类缺口类型：`entity_missing`（实体缺失）、`alias_missing`（别名缺失）、`broken_link`（断链）、`stale_content`（内容过期）、`cross_page_conflict`（跨页矛盾）、`coverage_gap`（覆盖不足）；任何缺口报告条目 MUST 属于且仅属于其中一类。

#### Scenario: 缺口报告只包含枚举类型
- **WHEN** 系统输出缺口报告
- **THEN** 每个条目的 `gap_type` 取值均在上诉六类枚举之内，未知类型被拒绝写入

### Requirement: 每类缺口必须携带可定位证据
系统 SHALL 为每条缺口输出 `gap_id`、`page_id`、`gap_type`、`detector`、`evidence`（包含来源文档 id、定位符或页面位置）、`severity`、`confidence` 字段，证据 MUST 能定位到具体文档或页面片段。

#### Scenario: 断链缺口的证据
- **WHEN** 检测到页面 `chassis-noise` 中链接 `[[can-bus-signal]]` 无法解析
- **THEN** 缺口条目的证据包含来源页面 id、目标文本 `can-bus-signal` 与正文中的位置描述

### Requirement: 四类确定性检测必须可复现
系统 SHALL 对断链、别名缺失、内容过期、实体缺失四类缺口使用确定性规则检测，同一输入重复运行 MUST 得到相同的缺口集合与相同顺序。

#### Scenario: 重复运行结果一致
- **WHEN** 在未修改的 Wiki 上连续运行两次检测
- **THEN** 两次输出的缺口 id 集合与排序完全一致

### Requirement: 内容过期必须由来源状态与时间判定
系统 SHALL 在页面引用的来源文档状态为 `superseded`、或来源文档存在生效日期更新的新版本、或页面的 `valid_to` 已早于当前日期时，判定为 `stale_content`，并在证据中记录触发条件。

#### Scenario: 来源被废止触发过期
- **WHEN** 页面引用来源 `coolant-spec-v1`，且该来源状态为 `superseded`
- **THEN** 系统产生一条 `stale_content` 缺口，证据包含来源文档 id、旧版本号与替代版本号

#### Scenario: 页面有效期末到不触发
- **WHEN** 页面 `valid_to` 为空或晚于当前日期，且全部来源均为 `active`
- **THEN** 系统不对该页面产生 `stale_content` 缺口

### Requirement: 跨页矛盾必须保留双方取值并隔离
系统 SHALL 检测同一属性键、适用范围有交集且取值不同的跨页冲突；冲突 MUST 被记录为 `cross_page_conflict` 并保留两方页面、取值与证据，不得自动选择一方覆盖另一方。

#### Scenario: 同一属性取值冲突
- **WHEN** 页面 A 与页面 B 都声明属性 `soc_accuracy_threshold`，适用范围均为 `all`，取值分别为 `3%` 与 `5%`
- **THEN** 系统产生一条 `cross_page_conflict` 缺口，证据并列记录 A 与 B 的页面 id、取值与来源

### Requirement: 覆盖不足必须由查询证据分数触发
系统 SHALL 在查询回答的召回证据分低于阈值或关键结论缺乏引用覆盖时登记 `coverage_gap`，并以查询文本、命中页面与缺失原因为证据；同一查询的重复失败 MUST 去重为一条缺口。

#### Scenario: 低分查询登记覆盖不足
- **WHEN** 查询 `12V 蓄电池亏电如何排查` 的最高检索分低于阈值，且无页面包含相关结论
- **THEN** 系统登记一条 `coverage_gap`，证据包含查询文本、Top 命中页面与分数

### Requirement: 置信度必须由三个可计算分量合成
系统 SHALL 以 `evidence_score`（来源权威性与证据完整度）、`attribution_coverage`（结论要点中被证据覆盖的比例）、`self_consistency`（多来源或多次检测的一致程度）三个 0–1 分量，通过固定权重合成 0–1 置信度；缺口是否需要复核 MUST 由该置信度与类型阈值共同决定，不得依赖模型自报。

#### Scenario: 置信度分量可复算
- **WHEN** 给定一条缺口的证据束与检测结果
- **THEN** 系统能够独立重算三个分量与合成分，且相同输入得到相同数值

### Requirement: 缺口报告必须稳定输出并去重
系统 SHALL 将缺口报告输出为 JSON，包含生成时间、Wiki 快照标识、缺口总数与按类型计数；同一 `(page_id, gap_type, 目标)` 的缺口 MUST 在单次报告内只出现一次。

#### Scenario: 相同缺口不重复
- **WHEN** 同一页面中同一断链目标被重复检测到两次
- **THEN** 报告中该缺口只出现一次
