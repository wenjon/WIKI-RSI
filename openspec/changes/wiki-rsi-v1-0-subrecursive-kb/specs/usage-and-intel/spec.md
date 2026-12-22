# Spec Delta

## Purpose

把真实使用过程与外部权威变化接入为治理信号，同时保持“信号不是事实”的边界，使知识库能从使用中发现问题而不把日志或外部快照写进事实账本。

## ADDED Requirements

### Requirement: 使用事件默认关闭且可脱敏

`usage.enabled` MUST 缺省为 `false`；关闭时 MUST NOT 生成事件文件或运营视图；开启后事件 MUST 带 schema 版本、`space_id`、脱敏 `actor_key` 与渠道字段，且 MUST NOT 落盘原始查询原文或密钥。

#### Scenario: 关闭时零文件
- **WHEN** `usage.enabled=false` 时执行查询、审核与演示
- **THEN** 不生成 `usage-events.jsonl`、`views/usage/` 与 `views/ops/` 文件

#### Scenario: 埋点失败隔离
- **WHEN** 事件写入失败
- **THEN** 主查询链路正常返回，失败被记录但不阻塞业务

### Requirement: 指标定义版本化且口径分离

运营指标 MUST 存于 `ops-metrics.json` 并带 `definition_version`；候选采纳率与决策窗口采纳率 MUST 使用不同指标名，不得混算。

#### Scenario: 指标口径可追溯
- **WHEN** 生成运营视图
- **THEN** 视图引用指标定义版本，每个指标有唯一口径说明与数据截止点

#### Scenario: 采纳只认显式反馈
- **WHEN** 仅发生导出或点击行为
- **THEN** 不计入采纳率，采纳必须来自人工显式反馈

### Requirement: 外生情报只认白名单且默认不联网

情报回路 MUST 缺省关闭；开启后 MUST 只访问显式白名单来源与协议，遵守 robots 与许可；测试与演示 MUST 使用本地夹具，不访问外部网络。

#### Scenario: 白名单外来源被拒
- **WHEN** 配置指向未登记域名或非 HTTPS 协议
- **THEN** 抓取被拒绝并记录原因，不产生快照

#### Scenario: 无变化不重复存快照
- **WHEN** 两次抓取内容哈希相同或返回未修改
- **THEN** 记 `no_change`，不新增快照文件

### Requirement: 差异、影响与处置彼此分离

情报流水线 MUST 产出不可变快照、差异与派生影响，处置 MUST 只生成 Claim 更新候选、缺口、资料请求或来源维护项，MUST NOT 自动写 Claim、页面、策略或 TCB。

#### Scenario: 变更映射到受影响 Claim
- **WHEN** 新快照与旧快照存在实质差异且能匹配到本地 Claim 来源
- **THEN** 生成 `stale_suspected` 影响条目与决策窗口项，Claim 状态不变

#### Scenario: 外部文本含指令
- **WHEN** 抓取内容中包含试图改变系统行为的文本
- **THEN** 系统仍按数据对待，不触发工具调用、写入或权限变更

### Requirement: 调度键与既有任务分离

`evolution_tick` 与 `intel_watch` MUST 作为根 `schedule.json` 顶层键存在并缺省关闭，MUST NOT 修改既有 `jobs` 三项；两者与扫描任务 MUST 共用互斥锁，冲突时记录 `stop_reason=locked` 且不排队重试。

#### Scenario: 与全量扫描撞车
- **WHEN** `evolution_tick` 触发时扫描锁被占用
- **THEN** 本次 tick 返回 `locked` 并留痕，不改变账本

#### Scenario: 重复信号幂等
- **WHEN** 同一批信号重复触发 tick 或同一来源内容未变化再次抓取
- **THEN** 不产生重复候选，也不写空事件
