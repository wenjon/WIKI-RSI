# Spec Delta

## Purpose

定义结构递归的 CLI 入口、状态查询与错误退出行为。

## ADDED Requirements

### Requirement: CLI 必须提供 build/status/verify 子命令

系统 SHALL 提供 `npm run structure -- build|status|verify`，缺省子命令为 `build`，支持 `--work <dir>`、`--json`、`--reviewer <审核人>`；`build` 在无变化时输出未变化信息，有变化时输出 view_id、输入计数、批次与提交；`status` MUST 报告是否存在、view_id、源摘要新鲜度、输入计数、生效策略 id、完整性与问题列表。

#### Scenario: CLI 完成构建、状态查询与校验
- **WHEN** 在临时工作区运行 `structure build --json`、`structure status --json`、`structure verify --json`
- **THEN** 均返回退出码 0 与合法 JSON，状态显示 `exists=true`、`fresh=true`、`verify.ok=true`

#### Scenario: 缺省子命令触发构建
- **WHEN** 运行 `structure --work <dir> --json` 且不指定子命令
- **THEN** 执行构建并在需要时修复被篡改的视图文件

#### Scenario: 校验失败或未知子命令返回非零
- **WHEN** 视图被篡改后运行 `structure verify --json`，或运行未知子命令
- **THEN** 退出码非零；篡改场景 JSON 的 `ok=false` 且问题列表包含被篡改文件，未知子命令标准错误包含中文错误与用法
