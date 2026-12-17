# Spec Delta

## Purpose

定义策略候选的提案、自动探索、验证、接受、Git 审计与批次回滚生命周期。

## ADDED Requirements

### Requirement: 策略候选必须经过提案与验证状态机

系统 SHALL 支持 `proposePolicy` 合并部分变更生成候选文件 `.work/state/policy-candidates/<policy_id>.json`，配置未变化时 MUST 拒绝；`policy_id` MUST 由父版本与配置 canonical JSON 确定性生成；`validatePolicyCandidate` MUST 将候选置为 `validated` 或 `rejected` 并保存验证结果与验证集 checksum；仅 `validated` 候选可被接受。

#### Scenario: 提案不改写 Git 历史
- **WHEN** 调用 `proposePolicy` 生成合法候选
- **THEN** 候选文件写入候选目录且状态为 `candidate`，Git HEAD 与 active 策略不变

#### Scenario: 无变化提案被拒绝
- **WHEN** 提案的配置与当前生效策略完全一致
- **THEN** 抛出策略配置未发生变化错误，不生成候选

### Requirement: 自动探索必须选择严格提升且改动最小的单参数变体

`proposeAutoPolicy` SHALL 在单参数邻域内评估查询阈值、审核阈值与自动风险范围变体，并按综合分降序、配置改动距离升序、标签字典序选择最佳候选；没有严格提升候选时 MUST 返回 `{proposed: null}` 与原因。

#### Scenario: 历史落后策略可自动恢复
- **WHEN** 当前生效策略的查询覆盖阈值被设为 0.25 且验证集存在 0.15 的严格提升
- **THEN** 自动探索生成父版本为当前策略、配置将其恢复为 0.15 的候选

#### Scenario: 默认策略下不制造无意义变更
- **WHEN** 当前策略已是默认参数且验证集上无严格提升变体
- **THEN** 自动探索返回 `proposed=null`，原因说明没有严格提升

### Requirement: 接受策略必须写入版本快照、Git 提交与可回滚批次

`acceptPolicy` SHALL 在验证通过且父版本仍为 active、验证集 checksum 匹配时：写入 `policy/active.json` 与新版本快照，将旧版本标记 `superseded` 并记录 `superseded_by/superseded_at`，追加 `wiki/log.md`，创建一个 `policy(<id>): ...` Git 提交，并写 `state/batches/batch-<stamp>-policy.json`（`kind:"policy"`、`candidate_ids:[]`、`changed_pages:[]`、`policy_id`、`parent_policy_id`、`validation`、`commit`）与策略事件。

#### Scenario: 接受策略产生审计提交与批次
- **WHEN** 对已验证候选调用 `acceptPolicy`
- **THEN** active 策略切换到候选、Git 新增 policy 提交、批次 `kind=policy` 记录父版本与验证得分、事件流包含 `policy_accept`

#### Scenario: 策略批次可通过现有回滚恢复上一版本
- **WHEN** 使用 `rollbackBatch` 回滚策略批次
- **THEN** `policy/active.json` 恢复父版本配置、新版本快照文件被移除、历史版本状态恢复，且 `wiki/log.md` 不留未提交状态

#### Scenario: 验证集被篡改时接受失败且不写批次
- **WHEN** 候选产生后验证集被篡改，再调用验证或接受
- **THEN** 抛出策略验证集校验和失败，active 策略、Git 历史与批次记录均不变化
