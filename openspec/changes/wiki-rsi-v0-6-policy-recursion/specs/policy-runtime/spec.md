# Spec Delta

## Purpose

定义运行期模块读取生效策略参数的方式、安全硬约束与旧行为兼容性，以及策略 CLI 接口。

## ADDED Requirements

### Requirement: 运行时必须读取生效策略并保持默认兼容

`loadActivePolicyConfig(workDir)` SHALL 读取 `policy/active.json` 的 `config`，文件缺失或无法解析时 MUST 回退默认配置；`query()` MUST 使用 `query.coverage_threshold`，`autoReview()` MUST 使用 `review.auto_threshold` 与 `review.auto_risks`，候选置信度与上限、门禁限额与备注最小长度、交互查询阈值与备注长度 MUST 读取对应策略参数。

#### Scenario: 查询覆盖阈值随生效策略变化
- **WHEN** 生效策略的查询覆盖阈值从 0.15 变为 0.25，再查询证据覆盖约 0.208 的问题
- **THEN** 查询返回 `coverage_gap=true`；接受恢复 0.15 的策略后同一查询恢复 `coverage_gap=false`

#### Scenario: 审核阈值与备注门禁随生效策略变化
- **WHEN** 生效策略把 `review.auto_threshold` 设为 0.9，或把 `gates.note_min_length` 设为 20
- **THEN** 置信度 0.75 的中风险候选保持待人工审核，长度不足 20 的备注或 `APPEND_SECTION` 候选被拒绝，且错误信息反映当前阈值

#### Scenario: 高风险候选始终必须人工审核
- **WHEN** 候选风险等级为 `high`，无论生效策略阈值如何
- **THEN** `autoReview` 不自动通过该候选，保持待人工状态

### Requirement: 策略 CLI 必须提供可脚本化的生命周期入口

系统 SHALL 提供 `npm run policy -- status|list|propose|validate|accept`，支持 `--work`、`--json`、`--changes`、`--auto`、`--candidate`、`--rationale`、`--author`、`--reviewer`；非法 JSON、宪法拦截、验证拒绝与未知参数 MUST 输出中文错误并返回非零退出码。

#### Scenario: CLI 完成提案到接受闭环
- **WHEN** 在临时工作区运行 `policy propose --auto --json`、`validate --candidate <id> --json`、`accept --candidate <id> --json`
- **THEN** 返回合法 JSON 且最后 active 策略为候选策略

#### Scenario: CLI 非法输入返回非零
- **WHEN** 运行 `policy propose --changes '{bad json'` 或提交包含 `review.auto_risks=["high"]` 的变更
- **THEN** 退出码非零且标准错误包含合法 JSON 或宪法层拦截提示
