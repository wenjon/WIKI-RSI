# Proposal

## Why

用户手头已有一份完整的 48 小时赛题方案（吉客松方向六：基于事实的主动知识管理 Agent），但只有文字与架构图，没有可运行、可演示的系统；同时 `docs/llm-wiki-architecture.png` 描述的 LLM Wiki 全量架构（接入层、服务层、Kernel、持久化、横切能力）对该用户仍过于抽象。需要先落地一个能跑通的最小闭环，让用户通过实际操作理解"缺口检测 → 属性级候选 → 确定性门禁 → 三态审核 → 入库/回滚 → 前后指标对比"，并让全部设计决策以 OpenSpec 需求与设计文档的形式沉淀下来，作为后续 48 小时开发与答辩的基准。

## What Changes

- 新增一个零依赖 Node.js 本地服务 `wiki-rsi`，在 `fixtures/sandbox/` 提供一份脱敏车辆工程示例沙箱（底盘/热管理/电子电气，约 15 页），并在 `.work/` 生成可重置的工作副本。
- 提供 `raw/` 来源索引与人类可读正文，页面与其来源证据在 fixture 中成对预置；v0.1 不实现 `raw/ → wiki/` 自动编译，编译适配器与 LLM 抽取接口列入 v0.2。
- 新增结构化 Wiki Kernel：YAML frontmatter 页面 schema、`[[链接]]` 图、别名索引、来源依赖图、属性级 PageOps 事务。
- 新增六类缺口的确定性检测器（断链、别名缺失、内容过期、实体缺失、跨页矛盾、覆盖不足），统一输出带证据位置的缺口报告。
- 新增属性级候选生成：写入 `staging/`，每条候选附证据束与三项可计算置信度分数，单轮限流。
- 新增确定性门禁：格式/schema、死链、来源有效性、版本单调性、保护页、白名单操作、冲突方向、回归集校验。
- 新增三态审核（通过/驳回/修改）与控制台：缺口列表、审核卡片、指标报告三块界面。
- 新增 Git 审计：每批补丁一个 commit，支持一键回滚并记录回滚原因。
- 新增评测 harness：冻结缺陷真值、基线/终态两轮指标（缺口召回/精确、候选采纳率、过期感知命中、查询命中率）。
- 新增 OpenSpec 需求与设计文档，覆盖数据契约、算法口径、状态机、指标定义、取舍与路线图。

## Capabilities

### New Capabilities

- `wiki-kernel`: 结构化 Wiki 页面存储、frontmatter schema、链接图、来源依赖图与 PageOps 事务语义；v0.1 只消费现成页面与 `raw/` 来源索引，raw 到 wiki 的编译路径列入 v0.2。
- `gap-detection`: 六类缺口的定义、确定性检测规则、证据定位与置信度构成；缺口报告的可判定枚举输出。
- `candidate-review`: 属性级候选的生成、暂存、确定性门禁、三态审核、应用与回滚、Git 审计。
- `retrieval-qa`: BM25/别名/链接图混合检索、Index Router、Page Reader、带引用的答案合成，以及回答覆盖率信号（用于触发覆盖不足缺口）。
- `eval-harness`: 冻结缺陷真值与查询集、基线/终态指标口径、前后对比报告，供演示与技术报告使用。
- `review-console`: 本地 Web 控制台的缺口列表、审核卡片、指标报告与操作留痕展示。

### Modified Capabilities

（无。项目首次引入 OpenSpec 能力，`openspec/specs/` 当前为空。）

## Impact

- 代码：新增 `src/`、`fixtures/`、`ui/`、`tests/`、`package.json`；不改动 `tools/ima-mcp` 与 `sources/ima`（已有 IMA 语料保持只读）。
- 数据：`.work/` 为运行时工作区（含 wiki 副本、staging、reviews、reports、内部 Git 仓库），可删除重建；`fixtures/sandbox/` 为冻结的示例输入。
- 依赖：零运行时依赖；仅使用 Node.js 内置模块（`node:fs`、`node:http`、`node:child_process`、`node:test`）。
- 运行环境：Node.js ≥ 20（本机 v25），Windows/macOS/Linux 均可；Git 用于审计与回滚。
- 后续影响：48 小时赛期可用同一套 schema/门禁/指标扩展官方沙箱；LLM 抽取与语义矛盾检测作为适配器接入，不改变 v0.1 的数据契约。
