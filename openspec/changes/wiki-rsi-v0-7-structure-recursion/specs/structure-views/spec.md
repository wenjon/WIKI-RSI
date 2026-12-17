# Spec Delta

## Purpose

定义从页面、术语表与 Claim 账本确定性派生结构视图的内容契约与隔离边界。

## ADDED Requirements

### Requirement: 结构视图必须确定性派生且不引入新事实源

系统 SHALL 由 `collectStructureInputs` 读取当前内容页、术语表与 Claim 账本，生成 `.work/views/` 下的 `overview.md`、`domains/<domain>.md`、`communities.md`、`synthesis.md`；文件内容 MUST 只依赖输入快照与结构版本（不含时间戳），同输入重建 MUST 得到相同内容与 `view_id`。

#### Scenario: 空账本也生成完整视图
- **WHEN** 在未摄入 Claim 的重置工作区执行结构构建
- **THEN** 生成总览、三个领域文件、社区聚类与事实综合，总览与综合明确说明账本为空，文件摘要计数为 0

#### Scenario: 摄入后综合视图展示事实与状态
- **WHEN** 工作区已摄入 Claim 且存在 `active`、`disputed`、`invalidated` 状态
- **THEN** `synthesis.md` 按实体分组列出各 Claim 状态、值、来源与状态说明，领域文件列出映射到该领域页面的相关 Claim

### Requirement: 所有生成文件必须带受管边界

每个结构 Markdown 文件 SHALL 以 `<!-- structure:managed:begin ... -->` 开头、以 `<!-- structure:managed:end -->` 结尾，标记 MUST 各出现一次；文件内容 MUST NOT 写回 `wiki/` 页面或改变页面 frontmatter。

#### Scenario: 生成文件受管边界唯一且完整
- **WHEN** 构建完成后读取 manifest 声明的任一视图文件
- **THEN** 文件首行为受管起始标记、末尾为受管结束标记，两个标记各只出现一次

### Requirement: 结构构建不得改变页面、查询与检测基线

结构构建 MUST 仅写入 `.work/views/`、追加 `wiki/log.md` 与批次/事件；`loadStore` MUST 仍只加载 `wiki/*.md`，内容页数量、24 条查询评测结果、totals 与缺口检测结果 MUST 在构建前后完全一致。

#### Scenario: 构建后页面与查询基线不变
- **WHEN** 在重置工作区构建结构视图前后比较页面文件、内容页集合、查询评测 results/totals 与检测缺口
- **THEN** 除 `wiki/log.md` 外的 wiki 文件内容、页面集合、查询结果与缺口集合均不变

### Requirement: 领域与社区划分必须可解释且确定

领域 SHALL 按页面 `tags[0]` 分组（缺省 `未分类`）并按 `tags[1]` 细分子领域；社区 SHALL 将页面链接计权 2、共享来源文档每篇计权 +1，仅保留权重 ≥ 2 的边并取连通分量，按大小与页面 id 确定性排序编号；社区 MUST 覆盖全部内容页且每个页面只属于一个社区。

#### Scenario: 领域与社区覆盖完整
- **WHEN** 构建 fixture 工作区结构视图
- **THEN** 领域文件覆盖所有内容页，社区视图按 `community-01...` 列出所有内容页且无重复归属
