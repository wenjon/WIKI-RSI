# Spec Delta

## Purpose

定义结构化 Wiki 的页面契约、链接与来源依赖图，以及按批次原子写入、可审计、可回滚的 PageOps 事务语义，使 Wiki 页面既可供人阅读，也可供检索与维护流程可靠操作。

## ADDED Requirements

### Requirement: 页面必须满足 frontmatter 契约
系统 SHALL 为每个 Wiki 页面定义 YAML frontmatter 契约，至少包含 `id`、`title`、`type`、`aliases`、`tags`、`status`、`confidence`、`sources`、`attributes`、`updated_at` 字段，并对缺失或类型错误的字段给出带页面路径与字段名的诊断。

#### Scenario: 合法页面被加载
- **WHEN** 页面 frontmatter 包含全部必填字段且类型正确
- **THEN** 系统将该页面加载进页面索引，并可用于检索与链接解析

#### Scenario: 非法页面被拒绝进入索引
- **WHEN** 页面缺少 `id` 或 `sources` 不是数组
- **THEN** 系统输出包含页面路径、字段名与期望类型的校验错误，且该页面不进入检索索引

### Requirement: 页面标识必须唯一且稳定
系统 SHALL 以 kebab-case 的 `id` 作为页面唯一标识，同一 Wiki 内 `id` 重复时 MUST 拒绝加载并报告全部冲突页面，不得静默覆盖。

#### Scenario: 重复 id 被检测
- **WHEN** 两个页面声明相同的 `id`
- **THEN** 系统报告重复 id 及两个文件路径，且二者均不进入索引

### Requirement: 链接必须可解析为有向图
系统 SHALL 解析页面正文中的 `[[page-id]]` 链接并构建有向链接图；无法解析到现有页面的链接 MUST 被记录为未解析链接，包含来源页面 id 与链接目标文本。

#### Scenario: 有效链接进入图
- **WHEN** 页面 A 正文包含指向现有页面 B 的 `[[B]]`
- **THEN** 链接图中出现 A→B 的有向边，页面 B 的回链列表包含 A

#### Scenario: 断链被记录
- **WHEN** 页面 A 包含 `[[not-exist]]` 且 Wiki 中不存在该页面
- **THEN** 系统记录一条未解析链接，包含来源页面 A 与目标 `not-exist`

### Requirement: 来源依赖必须可追踪
系统 SHALL 由页面 frontmatter 的 `sources` 构建来源依赖图，每个来源项包含 `doc_id`、`version`、`status`、`locator`；系统 MUST 能列出依赖某来源文档的全部页面。

#### Scenario: 来源变更定位影响面
- **WHEN** 来源文档 `doc-1` 的状态从 `active` 变为 `superseded`
- **THEN** 系统查询来源依赖图，返回全部引用 `doc-1` 的页面 id

### Requirement: PageOps 必须按批次原子应用
系统 SHALL 仅接受白名单内的页面操作（新增别名、替换链接、更新属性、标记过期、标记冲突、新建页面），一个补丁批次中的全部操作 MUST 全部成功或全部不生效；成功后写入操作日志并产生一次可回滚的修订记录。

#### Scenario: 批次整体成功
- **WHEN** 批次包含两个合法操作且门禁全部通过
- **THEN** 两个页面变更同时写入，操作日志追加一条包含批次 id、操作列表与修订标识的记录

#### Scenario: 批次中任一操作失败
- **WHEN** 批次包含一个校验失败的操作
- **THEN** 系统不写入任何页面变更，返回失败原因与失败操作序号

### Requirement: 修订必须可回滚
系统 SHALL 为每个已应用批次保留修订标识，并支持按批次回滚；回滚后页面内容 MUST 恢复到该批次应用前的状态，且追加一条回滚操作日志。

#### Scenario: 回滚单个批次
- **WHEN** 用户对批次 `batch-7` 发起回滚
- **THEN** 该批次涉及的全部页面恢复到应用前内容，日志记录回滚原因与操作者

### Requirement: raw 到 wiki 的编译路径必须可替换
v0.1 的沙箱页面由 fixtures 预生成，检测/提案/审核/应用链路不依赖在线编译；系统 SHALL 保留"从 `raw/` 源文档产出带来源引用的页面草稿"的可替换编译路径（规则适配器或 LLM 适配器），编译产物 MUST 携带来源引用且经过门禁后才能进入正式 Wiki。真实文档接入与编译适配器列入 v0.2。

#### Scenario: v0.2 规则适配器编译源文档
- **WHEN** v0.2 中 `raw/` 存在一份带实体声明的源文档并被触发编译
- **THEN** 系统产出带 `sources` 引用的页面草稿，未通过门禁前草稿只存在于暂存区
