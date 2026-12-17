# Spec Delta

## Purpose

定义冻结验证集、纯函数策略评估与严格提升门禁，使候选策略必须可复现地优于当前生效策略且不引入安全违规。

## ADDED Requirements

### Requirement: 冻结验证集必须可防篡改

系统 SHALL 生成包含 24 条查询用例与 14 条审核边界用例的 `validation-set.json`，并保存由 canonical JSON 计算的 `checksum`；加载验证集时 MUST 校验 checksum，发现篡改 MUST 抛出 `策略验证集校验和失败`。

#### Scenario: 篡改验证集导致加载失败
- **WHEN** 修改验证集中的任一查询得分或审核用例期望标签后再加载
- **THEN** 加载失败并抛出策略验证集校验和失败，策略验证与接受均被阻断且不写入 Git 批次

### Requirement: 策略评估必须是纯函数且基线确定

`evaluatePolicyOnValidationSet(config, set)` SHALL 不读写文件，输出查询与审核指标（`query_accuracy`、`query_false_answers`、`query_false_gaps`、`review_accuracy`、`auto_approve_precision`、`auto_approve_count`、`manual_count`、`safety_violations`）与综合分 `0.5*query_accuracy + 0.5*review_accuracy`；默认策略 MUST 得到基线 `query_accuracy=0.9583`、`review_accuracy=1`、`safety_violations=0`、`score=0.9791`。

#### Scenario: 默认策略基线可复算
- **WHEN** 在重置后的工作区用默认策略配置评估冻结验证集
- **THEN** 返回上述基线指标与综合分

### Requirement: 接受策略前必须严格提升且无指标回退与安全违规

`comparePolicyEvaluations(activeEval, candidateEval)` SHALL 要求候选综合分严格高于当前生效策略，且查询准确率、审核准确率、自动通过精确率不得下降，误答数、漏答数、安全违规数不得上升；任何自动通过但期望非 `approve` 的审核用例 MUST 计为安全违规并拒绝。

#### Scenario: 未严格提升的候选被拒绝
- **WHEN** 候选策略的验证综合分不高于当前生效策略（例如把查询阈值从 0.15 改为 0.25）
- **THEN** 验证结果为 `rejected`，原因包含未严格提升，`acceptPolicy` 抛出未通过验证错误且不修改 active 或 Git

#### Scenario: 自动审核阈值过低触发安全违规
- **WHEN** 候选把 `review.auto_threshold` 调低到 0.65 导致高风险或应人工审核用例被自动通过
- **THEN** 评估产生大于 0 的 `safety_violations`，比较结果为拒绝并列出安全违规原因
