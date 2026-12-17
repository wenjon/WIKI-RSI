# Spec Delta

## Purpose

定义从 `raw/` 源文档到 Claim 账本的摄入管线：可插拔抽取器、源哈希幂等、确定性校验、命令入口、事务写入与批次回滚。

## ADDED Requirements

### Requirement: 抽取器必须可插拔且具有统一契约

系统 SHALL 提供 `createExtractor(mode, options)` 工厂，返回具备 `name`、`mode`、`available` 与 `extract(context)` 的抽取器；`extract` 的结果 MUST 为 `{claims, warnings}`，每条 claim 包含 `entity`、`key`、`value`、`scope` 与 `evidence{quote, locator, line, match}`。默认模式 MUST 为 `rule`；显式选择 `llm` 且缺少 `OPENAI_API_KEY` 时 MUST 报错而不是静默降级。

#### Scenario: 默认使用规则抽取器
- **WHEN** 未设置 `WIKI_EXTRACTOR` 且未传 `--extractor`
- **THEN** 使用 `rule` 适配器，不发起任何网络请求

#### Scenario: 显式选择 LLM 但未配置密钥
- **WHEN** 以 `--extractor llm` 调用且环境中没有 `OPENAI_API_KEY`
- **THEN** 命令返回非零退出码和明确的“LLM 适配器不可用”错误，不写入任何文件

#### Scenario: 规则抽取器定位原文证据
- **WHEN** 使用 `rule` 适配器编译 `raw/index.json` 中带 `attributes` 的文档
- **THEN** 每条抽取结果在原文中定位到一行，`quote` 为该行原文或其精确子串，`locator` 包含标题与行号，`match` 为 `exact` 或 `tokens`

#### Scenario: LLM 适配器输出走同一校验
- **WHEN** LLM 适配器返回的 claim 引用原文中不存在的引文或未知实体
- **THEN** 该 claim 被校验拒绝并计入结果 `rejected`，不会进入账本

### Requirement: 摄入必须按源哈希幂等且校验版本生效

摄入 SHALL 计算源文档 SHA-256 与 `claims/ingest-state.json` 中记录比较，未变化时 MUST 跳过且不写文件、不提交 Git；文档 MUST 选取状态为 `active` 且 `effective ≤ today` 的最高版本，没有可用版本时跳过并给出原因。

#### Scenario: 重复摄入同一文档被跳过
- **WHEN** 对已成功摄入且内容未变化的文档再次执行 `ingest --doc`
- **THEN** 返回 `status=skipped`、`reason=unchanged`，账本、页面与 Git HEAD 均不变

#### Scenario: 未来生效版本不参与抽取
- **WHEN** 文档只有生效日期晚于今天的 active 版本（如 `thermal-safety-002` 的 v2.2）
- **THEN** 摄入选取当前已生效的最高 active 版本（v2.1），不抽取未生效版本的内容

### Requirement: 摄入必须确定性校验后才落账

每条抽取结果在写入前 SHALL 通过校验：实体可解析到 glossary 实体或现有页面，`key` 非空，`value` 不为 `null/undefined/空字符串`，`scope` 缺省为 `all`，`evidence.quote` 非空且归一化后是原文子串，来源版本存在且已生效，源文件路径位于工作区 `raw/` 下；校验失败 MUST NOT 写入账本。

#### Scenario: 伪造引文被拒绝
- **WHEN** 抽取结果的 `quote` 无法在源文档原文中定位
- **THEN** 该条进入 `rejected`，本次摄入不为其生成 Claim 或 Decision

#### Scenario: 非法路径被拒绝
- **WHEN** 来源索引中的 `path` 指向 `raw/` 目录之外
- **THEN** 摄入抛出错误并终止，不读取该文件、不写任何状态

### Requirement: 摄入必须事务写入并产生可回滚批次

一次正式摄入 SHALL 在全部计算与页面校验通过后写入账本、决策、摄入状态、受影响页面、`wiki/index.md` 与 `wiki/log.md`，并生成一个 Git commit 和 `state/batches/<batch_id>.json` 批次记录（`kind: "ingest"`、`candidate_ids: []`、`doc_id`、`decision_ids`、`changed_pages`、`commit`）；写入异常时 MUST 恢复受影响文件。`--dry-run` MUST NOT 写入任何文件或提交。

#### Scenario: 摄入提交与审计
- **WHEN** 执行一次产生 ADD 决策的摄入
- **THEN** Git 新增一个提交，批次记录写入 `state/batches/`，`state/events.jsonl` 追加 `ingest` 事件，`wiki/log.md` 追加一行记录

#### Scenario: 通过现有回滚接口回滚摄入
- **WHEN** 对摄入批次调用 `rollbackBatch`
- **THEN** `git revert` 撤销该次提交，账本、决策、摄入状态、页面与日志恢复至摄入前内容，批次记录标记 `rolled_back`

#### Scenario: dry-run 只读
- **WHEN** 以 `--dry-run` 运行摄入
- **THEN** 返回将产生的决策列表，但账本、页面、Git HEAD 与批次目录均不变化

### Requirement: 命令入口必须支持单文档、全量与适配器选择

系统 SHALL 提供 `npm run ingest -- --doc <doc_id> [--dry-run] [--extractor rule|llm] [--work <dir>]` 与 `--all` 全量模式；必须且只能提供 `--doc` 或 `--all` 之一，参数缺失或来源不存在时 MUST 返回非零退出码和中文错误信息。

#### Scenario: 单文档摄入
- **WHEN** 执行 `npm run ingest -- --doc dfmea-003`
- **THEN** 仅该文档的来源、Claim 与投影页面发生变化，其他来源不出现在本次决策中

#### Scenario: 全量初始化账本
- **WHEN** 在空账本工作区执行 `npm run ingest -- --all`
- **THEN** 按 `raw/index.json` 顺序逐文档摄入，跳过已废止或无生效版本的文档，结果汇总包含每篇文档的状态与决策计数
