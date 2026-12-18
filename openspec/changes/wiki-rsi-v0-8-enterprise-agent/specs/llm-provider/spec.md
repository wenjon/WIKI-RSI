# Spec Delta

## Purpose

为知识库提供统一的可选 LLM 适配层：一个入口同时支持商业 OpenAI 兼容接口与本地 Ollama，带调用预算熔断，并在未配置密钥、服务不可用或预算耗尽时优雅降级，保证离线确定性路径始终可用。

## ADDED Requirements

### Requirement: 统一配置解析

系统 SHALL 通过 `resolveLlmConfig` 从环境变量或显式参数解析 LLM 配置：provider 可为 `openai`（默认）或 `ollama`；`OLLAMA_BASE_URL` 默认 `http://127.0.0.1:11434`，Ollama 默认模型 `qwen2.5:14b`；OpenAI 兼容接口默认 `https://api.openai.com/v1`，支持 `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`WIKI_LLM_MODEL`、`WIKI_LLM_API_KEY` 等变量。未配置密钥时 SHALL 返回明确原因（如 `LLM 未配置：请设置 OPENAI_API_KEY…`），调用方 MUST 据此优雅降级而不中断离线流程。

#### Scenario: 本地 Ollama 配置

- **WHEN** 环境设置 `OLLAMA_BASE_URL=http://127.0.0.1:11434` 且未设置商业密钥
- **THEN** 解析结果为 provider `ollama`、默认模型 `qwen2.5:14b`，客户端指向本地端点

#### Scenario: 未配置密钥明确报错

- **WHEN** 没有任何 LLM 环境变量且调用方要求 LLM 能力
- **THEN** 返回不可用原因且不产生任何文件写入，离线抽取/检索路径照常可用

### Requirement: 预算熔断与降级

LLM 客户端 SHALL 支持调用预算（token 或次数）限制，超限时抛 `LLM_BUDGET_EXCEEDED` 错误并停止后续调用；调用方 SHALL 捕获该错误并按无 LLM 路径降级，避免成本失控。商业接口与 Ollama SHALL 使用同一客户端契约，调用方无需区分 provider。

#### Scenario: 预算超限熔断

- **WHEN** 一轮循环中 LLM 调用累计超过预算
- **THEN** 后续调用被拒绝并标记 `LLM_BUDGET_EXCEEDED`，该轮降级为规则路径并记录原因

#### Scenario: 接口不可用不中断

- **WHEN** Ollama 服务未启动或商业接口超时
- **THEN** 调用返回错误并触发调用方降级，知识库离线功能与既有测试不受影响
*** End Patch
