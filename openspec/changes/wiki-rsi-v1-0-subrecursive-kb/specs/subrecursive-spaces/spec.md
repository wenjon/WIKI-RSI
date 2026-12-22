# Spec Delta

## Purpose

定义子知识库空间的契约载体、目录边界、复杂度分级与递归查询行为，使父空间只通过契约与派生视图了解子空间，而不把子空间内容复制进父库。

## ADDED Requirements

### Requirement: 导航契约以受管区块保存

`wiki/index.md` 中的子库导航 MUST 位于 `<!-- spaces:begin -->` 与 `<!-- spaces:end -->` 之间的受管区块；任何重写 `index.md` 的既有流程 MUST 保留该区块并逐字节回填。

#### Scenario: 连续两次应用后区块不变
- **WHEN** 同一契约连续执行两次 `apply` 或 `ingest`
- **THEN** 两次结束后的受管区块逐字节一致，且区块外的正文由既有生成器正常重写

#### Scenario: 无子库时保留占位标题
- **WHEN** 工作区声明了子库能力但当前没有子库
- **THEN** `index.md` 仍包含 `## 子知识库` 与「暂无子库」占位，而不是删除该标题

#### Scenario: 单空间输出与 v0.9 一致
- **WHEN** 工作区处于 `single` 模式
- **THEN** 生成的 `index.md` 与 v0.9 基线逐字节一致，且不追加受管区块

### Requirement: 空间注册与路径边界

`spaces.json` MUST 声明每个空间的 `id / path / kind / title / contract / sync_policy`；`kind=owned` 的路径 MUST 落在根空间目录内且不得含 `..`；`kind=external` MUST 通过 `external_roots` 显式声明锚点并以 realpath 校验。

#### Scenario: 越界外部路径被拒绝
- **WHEN** 条目中的相对路径经 realpath 解析后不在 `external_roots` 声明的根内
- **THEN** 审计报告 `SPACE_PATH_ESCAPE` 并给出规范写法，写入命令拒绝该路径

#### Scenario: 外部挂载缺少健康字段
- **WHEN** 外部空间条目缺少 `commit` 或 `source_digest`
- **THEN** 审计报告 `SPACE_EXTERNAL_UNHEALTHY`，查询结果将该空间标为 `degraded`

### Requirement: 复杂度分级不自动切换

系统 MUST 提供 `single / directory / aggregated / full` 四种模式；`spaces.mode=auto` 只允许被 `spaces advise` 用于推荐，生效模式 MUST 取显式配置值，缺省时生效为 `single`。

#### Scenario: 超阈值只建议不升级
- **WHEN** 页面数超过 `spaces.aggregate_pages_threshold`
- **THEN** `spaces advise` 输出推荐模式与理由，配置文件与已落盘视图保持不变

#### Scenario: 目录模式不落盘聚合视图
- **WHEN** 生效模式为 `directory`
- **THEN** 查询按需现场生成确定性摘要，`.work/views/spaces/` 不被创建

### Requirement: 递归查询有界且可解释

递归查询 MUST 按 `score_decay / child_min_score / max_depth / max_nodes_per_query` 剪枝，`spaces.trace` MUST 记录每次下钻的 `via`、分数与剪枝原因；聚合摘要 MUST NOT 出现在 `citation`。

#### Scenario: 循环软链接被拦截
- **WHEN** 夹具中的软链接形成回环或深度超过 `max_depth`
- **THEN** 查询返回 `truncated=true` 与 `stop_reason`，且 `visited` 不重复计数同一 realpath

#### Scenario: 路由路径可解释
- **WHEN** 查询命中某个深层子库的叶子页面
- **THEN** `spaces.trace` 包含从根到下钻节点的完整路径及每步分数

### Requirement: 结构审计只读且可修复

`spaces audit` MUST 只读文件系统与契约，检出缺陷时以退出码 1 结束并给出可采纳的修复建议；修复 MUST 通过受管区块候选走既有门禁、审核、批次与回滚。

#### Scenario: 预埋缺陷全部检出
- **WHEN** 夹具中预埋缺失条目、过期条目、重复条目、跨界条目、裸索引与超限文件
- **THEN** 审计逐条报告对应代码，`SPACE_MISSING_ENTRY` 附带可直接粘贴的条目行

#### Scenario: 审计不写文件
- **WHEN** 审计检出缺陷后再次运行
- **THEN** 工作区文件与 Git 状态均无变化
