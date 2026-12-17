# Spec Delta

## Purpose

定义结构视图 manifest 载体与完整性、新鲜度校验规则。

## ADDED Requirements

### Requirement: Manifest 必须记录结构版本、源摘要与文件校验和

`views/manifest.json` SHALL 包含 `structure_version`、`view_id`、`source_digest`、`policy_id`、`inputs`（页面数、领域数、社区数、Claim 数与状态分布、实体数、来源数）、`files[{path,kind,sha256}]`、`generated_from`（页面 ids、claim ids、账本更新时间）与 `generated_at`；`source_digest` MUST 由规范化输入快照计算，`files[].sha256` MUST 匹配对应文件内容。

#### Scenario: 构建生成完整 manifest
- **WHEN** 构建结构视图
- **THEN** manifest 包含概述、各领域、社区与综合文件条目，每条带 `sha256:` 校验和，`view_id` 为确定性 `view-` 前缀 id

### Requirement: 校验必须检测文件篡改、缺失与多余文件

`verifyStructureViews(workDir)` SHALL 检查 manifest 存在、声明文件存在、文件内容 sha256 与 manifest 一致、视图目录不存在清单未声明的文件，并拒绝绝对路径或 `..` 路径；同时 MUST 比较当前输入快照与 manifest `source_digest` 报告 `fresh`。

#### Scenario: 文件被篡改时校验失败并可重建修复
- **WHEN** 修改生成的 `overview.md` 或 `synthesis.md` 后调用校验
- **THEN** 返回 `ok=false` 且问题列表包含对应文件校验和不匹配；再执行构建会重写被篡改文件并恢复 `ok=true`

#### Scenario: 文件缺失或出现多余文件时校验失败
- **WHEN** 删除 manifest 声明的视图文件或在 `views/` 放入未声明文件
- **THEN** 校验返回 `ok=false` 并报告文件缺失或清单未声明的多余文件

#### Scenario: 源数据变化但文件完整时标记过期
- **WHEN** 页面或 Claim 输入变化后再校验但未重建
- **THEN** 文件完整性 `ok=true` 但 `fresh=false`，提示重新构建结构视图
