# Spec Delta

## Purpose

提供唯一、只追加、可哈希校验的进化账本与自我清单，使每次自主或半自主变更都能回答“来自什么信号、如何验证、谁批准、怎样回滚、是否留存”。

## ADDED Requirements

### Requirement: 账本追加是串行且确定

账本追加 MUST 在 `evolution-ledger.lock` 内完成“读尾、分配全局 `seq`、计算 `prev_hash` 与 `event_hash`、追加并落盘”；哈希 MUST 覆盖除 `event_hash` 外的 canonical 序列化内容。

#### Scenario: 并发追加不交错
- **WHEN** 两个进程同时追加事件
- **THEN** 事件按单一 `seq` 序列落盘，哈希链连续，无重复 `seq`

#### Scenario: 哈希链被篡改
- **WHEN** 手改某条事件的字段但保留原 `event_hash`
- **THEN** `evolution verify` 报告断链位置并返回失败退出码

### Requirement: 应用与结果成对记录

写入 MUST 先记 `applied` 再执行生效，生效结果 MUST 追加 `apply_confirmed` 或 `apply_failed`；账本不可写时 MUST 禁止自动应用并返回明确原因。

#### Scenario: 生效失败触发回滚
- **WHEN** 批次应用失败
- **THEN** 追加 `apply_failed` 并触发批次回滚，不留下无主变更

#### Scenario: 崩溃后自愈
- **WHEN** 启动时发现只有 `applied` 无配对事件
- **THEN** 按批次实际状态补记 `apply_confirmed`（标 `recovered`）或 `apply_failed`

### Requirement: 回放只比对确定性字段

`evolution replay` MUST 从账本重建记录、自我清单与记分卡，并只对确定性字段做逐字节比较；非确定性字段白名单 MUST 固定可查。

#### Scenario: 回放一致
- **WHEN** 在未发生新事件时连续两次回放
- **THEN** 两次输出在确定性字段上一致，命令报告 `replay_equal=true`

#### Scenario: 回放发现漂移
- **WHEN** 手工修改物化记录中的版本或 digest
- **THEN** 回放报告首个不一致字段路径与 `replay_equal=false`

### Requirement: 默认关闭零额外文件

`evolution.mode` MUST 支持 `off / observe / assist / governed_auto` 且缺省 `off`；`off` 时 MUST NOT 创建账本、自我清单、配置与进化视图，既有行为不变。

#### Scenario: 关闭时零文件
- **WHEN** 未配置进化能力并运行既有测试与 demo
- **THEN** 不产生任何 `evolution*`、`self-manifest` 或 `views/evolution/` 文件，基线指标不变

### Requirement: 最小闭环两条链路

阶段 A1 MUST 以夹具数据跑通两条端到端链路：审核反馈到 L1 规则候选，以及扫描或夹具使用信号到 Claim/页面候选；每条链路 MUST 共用同一账本并记录自主等级。

#### Scenario: 审核反馈链路
- **WHEN** 对同一类候选连续给出驳回或修改
- **THEN** 生成带证据的 L1 候选，经留出回放与人工接受后应用并记录 `evolution_id`

#### Scenario: 事实候选链路
- **WHEN** 扫描缺口或夹具使用信号触发 Claim/页面候选
- **THEN** 候选经既有门禁与审核后应用，失败进入 `failure_memory` 并冷却

### Requirement: A3 只交付接口

A3 自动应用 MUST 仅在有有效人类 grant、未暂停且对象在低风险范围内时可行；v1.0 不承诺真实周期运行，无 grant 时 MUST 返回 `a3_not_granted`。

#### Scenario: 无授权拒绝自动应用
- **WHEN** 配置为 `governed_auto` 但没有任何有效 grant
- **THEN** 所有 A3 路径返回 `a3_not_granted`，不产生应用事件

#### Scenario: 伪造应用历史被判定违规
- **WHEN** 账本存在 A3 应用但没有对应观察窗记录
- **THEN** `evolution verify` 将其判为违规并报告

### Requirement: 元知识配额分层

生效元知识 MUST 受分层配额约束（根空间与子空间不同，全库合计另设上限），超配额时 MUST 只能排队或提出退休提案，不得静默替换。

#### Scenario: 子空间超配额
- **WHEN** 某子空间 L1 规则数量超过其配额
- **THEN** 新候选进入排队或触发“退休旧规则”提案，已有规则不被替换
