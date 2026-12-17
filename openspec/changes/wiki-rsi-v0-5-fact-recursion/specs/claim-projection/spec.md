# Spec Delta

## Purpose

定义事实账本到 Wiki 页面受管区块、索引和查询引用的投影规则，确保页面是账本的派生视图、人工正文不被覆盖、现有检索与评测口径保持兼容。

## ADDED Requirements

### Requirement: 页面投影必须只修改受管区块

对于有生效或争议 Claim 的实体页面，系统 SHALL 在 `## 变更记录` 之前插入 `## 事实清单（自动生成）`，内容由 `<!-- claims:begin -->` 与 `<!-- claims:end -->` 包裹；再次投影 MUST 只替换两个标记之间的内容，MUST NOT 重复章节标题或修改 `## 核心结论`、`## 证据与适用条件`、frontmatter 的 `attributes` 与 `sources`。

#### Scenario: 首次投影插入受管区块
- **WHEN** 对尚无事实区块的实体页摄入一条 active Claim
- **THEN** 页面在 `## 变更记录` 前出现 `## 事实清单（自动生成）` 与一对 claims 标记，区块内列出该 Claim 的 key、scope、值、来源与 locator

#### Scenario: 重复投影不破坏人工正文
- **WHEN** 页面已有人工编辑的正文与受管区块，随后同一实体发生新的摄入
- **THEN** 人工正文逐字保留，仅标记之间的内容更新，页面中只有一个 `## 事实清单（自动生成）` 标题与一对标记

#### Scenario: 争议事实可见
- **WHEN** 实体存在 `disputed` 状态的 Claim
- **THEN** 受管区块同时展示 active 与 disputed Claim，并标注 disputed 的冲突对象

### Requirement: 缺页实体必须生成草稿页面

当 Claim 的 `entity` 没有对应 Wiki 页面时，系统 SHALL 依据 glossary 元数据创建 `status: draft` 页面（标题取 glossary title，类型取 glossary type 或 `concept`），正文包含受管区块与 `## 核心结论`、`## 证据与适用条件`、`## 变更记录` 结构，并满足页面 frontmatter 校验。

#### Scenario: 新实体自动建草稿页
- **WHEN** 摄入文档给出一个 glossary 中存在但 Wiki 中没有页面的实体属性
- **THEN** 生成 `wiki/<entity>.md` 草稿页，`loadStore` 可加载且 `validatePage` 无错误，页面包含对应 claim 的受管区块

### Requirement: 索引与日志必须随投影同步

页面投影完成后，系统 SHALL 使用现有 `rebuildIndexFile` 重建 `wiki/index.md` 并追加 `wiki/log.md` 记录；新页面与受管区块内容 MUST 可被现有 BM25 检索索引读取。

#### Scenario: 新页面进入索引
- **WHEN** 摄入创建了新的草稿页
- **THEN** `wiki/index.md` 包含该页面的链接与标题，重建检索索引后可检索到该页面

### Requirement: 查询引用必须追加 Claim 证据且保持兼容

`query()` SHALL 在读取账本时于结果中追加 `claims` 数组，并在 citation 中追加 `claim_ids`；未启用账本或账本为空时 MUST 返回空 `claims` 且其余字段与 v0.4 完全一致。

#### Scenario: 答案关联到 Claim
- **WHEN** 摄入 `coolant-spec-v2` 后查询“冷却液用什么型号”
- **THEN** 查询结果的 `citations[0].claim_ids` 包含 `coolant_type` 的 active Claim id，`claims` 中含其值 `G13` 与来源证据，回答文本与命中页面口径不变

#### Scenario: 无账本时向后兼容
- **WHEN** 工作区没有 `claims/claims.json` 或账本为空时执行查询与评测
- **THEN** 查询结果新增字段为空集合，原有 `answer/citations/pages/confidence/coverage_gap/trace` 与 24 条查询评测结果不变

### Requirement: 事实递归不得回归现有治理链路

v0.5 的事实摄入 MUST NOT 修改现有 7 种 PageOps、检测器、候选审核、回归门禁与评测真值；在未执行 `ingest` 的工作区，`npm run demo` 与 v0.1–v0.4 的 46 个测试结果 MUST 保持一致。

#### Scenario: 既有演示不受影响
- **WHEN** 在干净工作区执行 `npm run demo`
- **THEN** 基线 14 页、终态 16 页、22/24 查询命中、2 条 pending 与 1 个批次等既有指标保持不变，账本保持为空
