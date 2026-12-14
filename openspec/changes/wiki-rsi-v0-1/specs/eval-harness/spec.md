# Spec Delta

## Purpose

定义冻结缺陷真值、查询集、指标口径与基线/终态对比报告，用可复现的数字证明维护闭环"确实让知识库变好"，并支撑演示与技术报告的引用口径。

## ADDED Requirements

### Requirement: 缺陷真值必须冻结且可校验
系统 SHALL 在开始维护前把沙箱预埋缺陷导出为冻结文件，每条真值包含 `defect_id`、`page_id`、`gap_type`、`attribute`（可选）、`locator`、`note`；冻结文件 MUST 记录生成时间与内容校验和。检测器只能读取页面/来源/查询结果，不得读取该文件；评测阶段加载时 MUST 校验 checksum。

#### Scenario: 检测器不读真值
- **WHEN** 运行缺口检测
- **THEN** 检测器输入只有页面库、术语表与查询结果，不包含 `eval/defects.json`

#### Scenario: 校验和验证完整性
- **WHEN** 校验冻结文件
- **THEN** 系统重算内容校验和并与记录值比对，不一致时报错

### Requirement: 查询集必须固定并带期望页面
系统 SHALL 提供固定的评测查询集，每条包含 `query_id`、查询文本、期望命中的页面 id 列表与是否属于覆盖不足类；基线轮与终态轮 MUST 使用同一份查询集。

#### Scenario: 前后两轮使用同一查询集
- **WHEN** 先跑基线再跑终态
- **THEN** 两轮读取同一查询集文件，且查询集校验和一致

### Requirement: 指标定义必须固定且可复算
系统 SHALL 至少计算并输出：缺口召回率（命中真值数 / 真值总数）、缺口精确率（命中真值数 / 检出缺口数）、候选采纳率（通过数与修改后通过数 / 提案总数）、过期缺口检出数、过期页面已标记数、缺陷修复率、查询命中率（Top-3 命中期望页面）、引用覆盖率、未覆盖查询数、未决候选数与非真值提案数；每项 MUST 附带公式说明。按缺口类型分列列入 v0.2。

#### Scenario: 指标可独立复算
- **WHEN** 给定真值文件、提案集合与查询结果
- **THEN** 任何一项指标都能由原始数据独立复算得到与报告一致的数字

### Requirement: 报告必须输出基线、终态与对比
系统 SHALL 生成 `reports/baseline.json`、`reports/final.json` 与 `reports/compare.json`，并在对比报告中给出每项指标的绝对值与变化量；对比报告 MUST 标明两轮使用的提交标识。

#### Scenario: 对比报告包含变化量
- **WHEN** 基线查询命中率为 0.55、终态为 0.8
- **THEN** 对比报告同时包含 0.55、0.8 与 +0.25 的变化量

### Requirement: 应用或回滚后报告必须刷新
系统 SHALL 在成功应用批次或回滚批次后重新计算终态指标，并重写 `reports/final.json`、`reports/compare.json`、`reports/summary.md` 与 `state/summary.json`；控制台报告页 MUST 展示刷新后的数字，不得沿用 demo 初始快照。

#### Scenario: 手动应用后指标同步
- **WHEN** 用户在控制台通过一条待审候选并应用
- **THEN** 报告中的最终页面数、已应用数和查询命中率反映刚才的应用，而不是 demo 初始值

### Requirement: 评测必须可重复
系统 SHALL 使用固定输入与确定性排序算法，在不改 Wiki、不改查询集的条件下重复运行评测 MUST 得到相同指标数值；任何随机性来源 MUST 被固定种子或禁用。

#### Scenario: 重复评测数值一致
- **WHEN** 在相同 Wiki 快照上连续运行两次终态评测
- **THEN** 两次报告的全部指标数值相同
