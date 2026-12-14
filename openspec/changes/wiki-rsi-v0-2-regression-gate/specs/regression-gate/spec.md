# Spec Delta

## Purpose

在候选正式写入前，用一次隔离的“预演应用 + 终态评测”验证补丁不会让既有指标变差；变差则阻断应用并留下可审计的前后对比，而不是提交后再靠人发现。

## ADDED Requirements

### Requirement: 回归策略必须可配置

系统 SHALL 从 `state/policy.json` 读取回归策略，至少支持 `enabled`、`metrics`、`tolerance` 与逐指标 `directions`；文件缺失时 MUST 使用内置默认策略（启用、检查 `query_hit_rate` 与 `repair_rate`、容差 0、越高越好）。策略中的未知指标 MUST 被忽略并在预检结果中标注，不得导致应用崩溃。

#### Scenario: 默认策略检查命中率与修复率
- **WHEN** 工作区没有 `state/policy.json`
- **THEN** 加载内置默认策略，预检至少比较 `query_hit_rate` 与 `repair_rate`

#### Scenario: 自定义指标与容差
- **WHEN** 策略把 `false_positives` 设为越低越好、容差设为 1
- **THEN** 预检按该方向和容差判定，而不是沿用默认值

### Requirement: 预检必须在隔离副本中执行

系统 SHALL 在临时副本中应用待审候选并重新计算终态指标，正式工作区 MUST NOT 被修改、MUST NOT 产生正式批次或 Git 提交；临时副本 MUST 在预检结束（成功或失败）后删除。

#### Scenario: 预检不写正式工作区
- **WHEN** 用户对待应用批次触发预检
- **THEN** 正式工作区页面、候选状态、批次目录与 Git HEAD 保持不变，临时目录在结束后不存在

#### Scenario: 预检复算真实终态
- **WHEN** 预检副本完成应用
- **THEN** 用与正式终态相同的指标计算逻辑得到查询命中率、修复率等数值，而不是估算值

### Requirement: 指标下降时必须阻断应用

系统 SHALL 按策略方向比较预检前后指标；任一指标相对当前最新指标下降超过容差时 MUST 拒绝正式应用，候选保持 `APPROVED`，并返回每项指标的前值、后值与差值。阻断 MUST 写入事件，且 MUST NOT 产生应用批次或写入页面。

#### Scenario: 查询命中率下降被阻断
- **WHEN** 当前命中率为 91.7%，预检后为 83.3%，容差为 0 且方向为越高越好
- **THEN** 正式应用被拒绝，响应包含该指标的前后值与差值，页面仍为预检前状态

#### Scenario: 指标持平或改善放行
- **WHEN** 所有受检指标都不低于当前值（或未超过容差）
- **THEN** 预检通过，正式应用继续执行

#### Scenario: 缺少参照指标
- **WHEN** 策略要求基线但工作区既无终态报告也无基线报告
- **THEN** 应用被拒绝，并提示先运行评测基线，而不是无参照放行

### Requirement: 预检结果必须进入批次审计

正式应用成功后，批次记录 SHALL 包含回归预检结果：是否启用、是否通过、受检指标的前后值、策略快照与检查时间；控制台 MUST 能展示该结果。

#### Scenario: 批次记录回归证据
- **WHEN** 预检通过并成功应用一个批次
- **THEN** 该批次 JSON 包含 `regression.passed=true` 与逐项指标数值，控制台历史卡片显示“回归预检通过”

### Requirement: 所有应用入口必须共用回归门禁

CLI、演示脚本、HTTP API 与控制台按钮 SHALL 调用同一个回归预检与应用入口；回归阻断时 HTTP MUST 返回 409 与结构化 `regression` 证据，界面 MUST 展示可读的阻断原因与指标对比。

#### Scenario: HTTP 返回结构化阻断
- **WHEN** 通过 `POST /api/apply` 触发一个会降低指标的批次
- **THEN** 响应状态为 409，JSON 含 `error` 与 `regression.metrics`，正式页面不变

#### Scenario: 控制台展示阻断原因
- **WHEN** 用户在审核台点击应用但回归预检失败
- **THEN** 界面提示“回归预检未通过”并展示下降的指标，而不是只显示通用失败
