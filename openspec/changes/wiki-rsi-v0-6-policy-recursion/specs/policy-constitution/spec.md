# Spec Delta

## Purpose

定义策略递归的宪法层：不可改写的不变量、参数安全边界与篡改检测，确保策略变更不能绕过既有治理与安全约束。

## ADDED Requirements

### Requirement: 策略工作区必须初始化宪法与默认策略包

系统 SHALL 在 `.work/policy/` 下维护 `constitution.json`、`validation-set.json`、`active.json` 与 `versions/<policy_id>.json`，并由 `ensureWork` 为新工作区初始化或为旧工作区补建；默认策略配置 MUST 与 v0.5 硬编码参数逐项一致（自动审核阈值 0.7、风险范围 `low/medium`、查询覆盖阈值 0.15、置信度权重 0.45/0.35/0.20、候选上限 20/8、门禁限额 3/20/8）。

#### Scenario: 新工作区初始化策略工作区
- **WHEN** 调用 `ensureWork` 创建或重置工作区
- **THEN** 存在宪法层 `constitution-v1`、冻结验证集、默认 active 策略包与对应版本快照，且 active 配置等于默认策略配置

#### Scenario: 旧工作区补建策略工作区
- **WHEN** 对缺少 `policy/` 目录的旧工作区调用 `ensureWork`
- **THEN** 补建策略工作区的 active 配置、验证集校验和与重建前一致，且 wiki 页面文件内容保持不变

### Requirement: 宪法层必须不可改写并可检测篡改

宪法层 SHALL 包含 `invariants` 与参数边界 `knob_bounds`，并计算 canonical JSON 的 SHA-256 checksum；加载与校验时 MUST 检查结构与 checksum，发现篡改或非法不变量时 MUST 抛出 `宪法层校验失败`。

#### Scenario: 篡改宪法不变量被拒绝
- **WHEN** 修改 `constitution.json` 中的不变量（例如关闭 `high_risk_requires_human`）后再加载或校验
- **THEN** 校验失败并抛出包含 `宪法层校验失败` 的错误

### Requirement: 策略配置必须受安全边界约束

`validatePolicyConfig` SHALL 拒绝 `review.auto_risks` 包含 `high`、`review.reject_gate_failed=false`、超出 `knob_bounds` 的阈值/限额、非法置信度权重和未知配置项；提案与验证阶段 MUST 先通过宪法与配置校验。

#### Scenario: 危险策略变更被宪法拦截
- **WHEN** 提案把 `review.auto_risks` 加入 `high`、关闭 `reject_gate_failed` 或把 `query.coverage_threshold` 设为 0.01
- **THEN** 提案或验证被拒绝并返回包含宪法层拦截或非法配置项原因的中文错误，不生成可接受候选
