# Spec Delta

## ADDED Requirements

### Requirement: 服务端企业状态扩展

`GET /api/state` SHALL 在既有字段之外增加 `enterprise_policy`（当前生效企业策略，含 `broken_rules` 与规则覆盖）与 `agent_runs`（最近智能体运行记录，倒序）；`GET /api/health` SHALL 返回 `version: "0.8.0"`。新增字段 SHALL NOT 改变既有审核、扫描、交互字段的语义。

#### Scenario: 状态包含企业策略

- **WHEN** 已应用外接指引后请求 `/api/state`
- **THEN** 返回的 `enterprise_policy` 反映当前突破规则与运行时参数，`agent_runs` 列出最近运行

#### Scenario: 健康检查报告版本

- **WHEN** 请求 `/api/health`
- **THEN** 返回 `ok: true`、`version: "0.8.0"`、HEAD 与工作区信息

### Requirement: 智能体与外部源 API

服务端 SHALL 提供五个新接口：`GET /api/agent/status`（企业策略与最近运行）、`POST /api/agent/run`（按 `cycles`/`sources`/`guideline`/`extractor`/`use_llm`/`dry_run` 参数触发自递归循环并返回运行记录）、`POST /api/sync`（按 `sources` 执行外部同步，支持 `dry_run`）、`POST /api/guideline/apply`（按 `url`/`file`/`text` 应用外接指引，支持 `use_llm`/`dry_run`）、`GET /api/query/agent`（按 `q` 提问，`llm=0` 关闭 LLM）。非法参数或执行失败 SHALL 返回 400 与中文错误信息；全部接口 SHALL 只写工作区沙箱并经 Git 批次留痕，不接触真实仓库。

#### Scenario: 触发一轮智能体运行

- **WHEN** 客户端 POST `/api/agent/run` 并指定 `cycles: 1`
- **THEN** 返回本轮运行记录（含步骤、候选、停止原因），工作区 Git 出现对应批次

#### Scenario: 关闭 LLM 的代理问答

- **WHEN** 请求 `/api/query/agent?q=热失控预警如何触发&llm=0`
- **THEN** 返回抽取式回答与 `fallback_reason: llm_unavailable`，不产生网络调用

#### Scenario: 非法参数返回 400

- **WHEN** 缺少 `q` 或来源配置非法
- **THEN** 返回 400 与明确错误信息，不产生任何写入
*** End Patch
