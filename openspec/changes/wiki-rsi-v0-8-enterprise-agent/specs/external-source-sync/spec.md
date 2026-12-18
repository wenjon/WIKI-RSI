# Spec Delta

## Purpose

把企业真实文档接进知识库：从腾讯 IMA 知识库、在线 URL 与本地共享目录同步文档，按内容 SHA-256 去重、自动递增版本登记到 `raw/index.json` 与 `raw/docs/`，并全部走 Git 留痕与可回滚批次，让治理引擎处理的不再只是本地 fixtures 静态文件。

## ADDED Requirements

### Requirement: 三类来源同步

系统 SHALL 支持三类外部来源同步：`ima`（腾讯 IMA 知识库，复用 `tools/ima-mcp/ima-client.mjs` 并可注入 mock 客户端测试）、`url`（在线 HTTP/HTTPS 文档，Markdown / HTML / 纯文本，HTML 自动转文本）、`local`（本地目录中的 Markdown/TXT）。同步入口为 `npm run sync` 与 `POST /api/sync`，按 `fixtures/enterprise-config.example.json` 风格的配置声明来源。

#### Scenario: 同步 IMA 知识库条目

- **WHEN** 配置了带 `knowledge_base_id` 的 IMA 来源且客户端返回条目
- **THEN** 条目被拉取并写入 `raw/docs/`，`doc_id` 以 `IMA-` 前缀生成，来源元数据（知识库、media_id、类型）随文档登记

#### Scenario: 抓取在线 URL 文档

- **WHEN** 来源类型为 `url` 且响应为 HTML
- **THEN** HTML 被转换为纯文本并写入 `raw/docs/`，记录来源 URL 与内容类型；抓取失败抛明确错误

#### Scenario: 读取本地目录

- **WHEN** 来源类型为 `local` 且目录存在
- **THEN** 目录内 Markdown/TXT 文件被读取并登记，来源路径记录为相对路径

### Requirement: 内容去重与版本递增

同步器 SHALL 按内容 SHA-256 判定文档是否变化：内容未变时跳过并保持原 `doc_id`；内容变化或新增时 SHALL 自动递增版本号并更新 `raw/index.json`（含 `doc_id`、`path`、`version`、`origin`、`sha256`），供 ingest 的版本生效校验读取。

#### Scenario: 内容未变跳过

- **WHEN** 同一来源再次同步且内容哈希与上次一致
- **THEN** 该文档被跳过，不新增文件、不产生 Git 提交与批次

#### Scenario: 内容变化递增版本

- **WHEN** 同一 `doc_id` 的内容哈希变化
- **THEN** `raw/index.json` 中该文档版本号递增，新版本文件落盘，可被后续 ingest 抽取

### Requirement: 同步留痕与回滚

所有同步写入 SHALL 生成一次 Git 提交并记录批次，可经现有 LIFO 回滚机制撤销；`--dry-run` 模式 SHALL 只计算差异、不写文件、不提交。未配置来源或全部来源为空时 SHALL 返回空结果而不报错。

#### Scenario: 同步产生可回滚批次

- **WHEN** 一次同步新增或更新了文档
- **THEN** 生成一次 Git 提交并写批次记录，回滚该批次可撤销本次同步

#### Scenario: dry-run 不落盘

- **WHEN** 以 `--dry-run` 执行同步
- **THEN** 返回将发生的变化列表，`raw/docs/`、`raw/index.json` 与 Git 均不变
*** End Patch
