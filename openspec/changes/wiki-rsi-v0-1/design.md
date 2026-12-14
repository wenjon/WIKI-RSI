# Design

## Context

- 项目的完整形态见 `docs/llm-wiki-architecture.png`：接入层（Web/CLI/MCP）→ 服务与调度 → LLM Wiki Kernel（写路径与读路径）→ 持久化与索引 → 横切能力。
- 用户已有的赛题方案见 IMA 笔记《吉客松 48 小时 AI Coding 挑战赛：Wiki RSI 方向备忘》，其中已收敛出：六类缺口、属性级候选、确定性门禁、三态审核、Git 留痕、冻结真值前后对比、48 小时路线与评分对齐。
- 本设计只覆盖 v0.1：一个零依赖、可在 10 分钟内跑通并可视化操作的本地最小闭环，用于让用户理解方案；不覆盖官方沙箱接入、真实 LLM 调用、向量检索与生产级并发。
- 运行环境：Windows + Node.js ≥ 20（本机 v25）+ Git；无网络依赖；无 API Key。

## Goals / Non-Goals

### Goals

- 用一份可重置的合成沙箱（底盘/热管理/电子电气）复现"预埋缺陷 → 检测 → 候选 → 审核 → 入库 → 指标变化"的完整链路。
- 让用户在浏览器里亲手完成一次通过、一次驳回、一次回滚，并看到三个头条指标的前后对比。
- 把数据契约、检测口径、置信度公式、门禁规则、指标公式固化成可执行代码与 OpenSpec 文档，使 48 小时赛期只需替换沙箱与 LLM 适配器。
- 所有页面、候选、审核、指标可追溯；每批应用一个 Git commit，可一键回滚。

### Non-Goals

- 不实现官方 50–80 页沙箱的真实接入（v0.2 做目录适配器）。
- 不调用真实 LLM：v0.1 的抽取与矛盾检测为规则/模板实现，LLM 只保留接口与占位。
- 不做向量检索、SQLite FTS5、jieba 分词、知识图谱库；用纯 JS BM25 + 中文 bigram + 链接图。
- 不做多用户、鉴权、租户隔离、WebSocket 实时推送、增量文件监听。
- 不追求全量缺口检出：宁可少提，演示链路完整优先。

## Decisions

### D1. 单仓零依赖 Node.js，而不是 Python 服务或前端框架

- 方案：Node.js 内置模块（`fs`、`path`、`http`、`child_process`、`test`），无 package 依赖；前端为静态 HTML/CSS/JS，由同一进程托管。
- 理由：本机已装 Node/Git，用户双击 `npm run demo` 即可；避免 Python/Node 双栈与构建链；与 `tools/ima-mcp` 同栈，后续可复用 MCP 暴露。
- 备选：FastAPI + SQLite FTS5（检索更强，但需 Python 环境与依赖安装）；Next.js 控制台（开发量超出 48 小时预算）。

### D2. 纯 JS BM25 + 中文 bigram，而不是 FTS5/jieba

- 方案：`tokenize()` 将中文按二元字组、英文/数字按词切分，停用词过滤；BM25（k1=1.2, b=0.75）作用在标题、别名、标签、摘要、正文的加权字段。
- 理由：v0.1 语料仅十几页，BM25 足够且完全确定性；无需 SQLite 编译与中文分词依赖；指标可复现。
- 备选：FTS5 + jieba 预分词（检索质量更好，但引入原生依赖与构建时间）；向量检索（无 embedding 服务，48 小时不可控）。

### D3. 合成沙箱 fixtures，而不是等待官方沙箱

- 方案：`fixtures/sandbox/` 内固化 raw 文档、索引、Wiki 页面、术语表、冻结缺陷与查询集；运行在 `.work/` 副本中，不污染 `fixtures/`。
- 理由：官方沙箱尚未到手，先用同构数据把闭环跑通；官方到手后只替换 `fixtures/sandbox/` 内容，schema 与代码不变。
- 备选：直接等官方沙箱（阻塞开发）；用 IMA 知识库当语料（格式不符，且是研究资料而非车辆工程 Wiki）。

### D4. Git 作为审计与回滚层，工作副本内建独立仓库

- 方案：首次初始化 `.work/wiki` 与 `.work/raw` 时 `git init` 并提交基线；每次应用批次提交一次，回滚用 `git revert` 该批次提交，全部操作记录进 `wiki/log.md` 与 `state/events.jsonl`。
- 理由：满足"可回滚、可展示 diff"的评分点，又不污染用户主仓库；Git 是环境自带能力。
- 备选：自建快照目录（无 diff 展示，演示效果差）；在主仓库直接提交（会与用户后续仓库冲突）。

### D5. 规则/模板生成候选，LLM 适配器留接口

- 方案：候选生成器按缺口类型使用固定模板（新增别名、替换链接、更新来源状态、标记过期、标记冲突、新建实体页 stub），证据来自源文档/索引/页面位置；v0.1 不包含 LLM 模块，所有判断由确定性规则完成，但候选与证据的数据结构已按"可替换为 LLM 增强层"设计。
- 理由：无 API Key 时演示必须可跑、可复现；评测指标不能依赖模型随机性；同时保留 48 小时接入 LLM 的扩展点（LLM 只增强抽取/冲突判断，不改变候选与门禁契约）。
- 备选：直接调用在线模型（演示不稳定、需密钥、成本与延迟不可控）。

### D6. frontmatter 使用 YAML 子集解析，写回采用规范序列化

- 方案：自实现 YAML 子集解析器，支持标量、引号、行内数组 `[a, b]`、行内映射 `{k: v}`、块状列表与列表内映射；写回时统一格式化为规范 YAML，保证 diff 稳定。
- 理由：不引入 `yaml` 依赖；页面 schema 受控，子集足够；规范序列化让 Git diff 可读。
- 备选：JSON frontmatter（偏离备忘 schema）；引入 `yaml` npm 包（多一个依赖，收益有限）。

### D7. 六类缺口对应六个检测器，冲突检测坚持确定性

- 方案：断链、别名缺失、内容过期、实体缺失由确定性规则检测；跨页矛盾通过"同属性键 + 适用范围交集 + 取值不一致"的结构化比对检测；覆盖不足由查询覆盖率信号触发。
- 理由：备忘已明确"确定性检测器优先，LLM 语义矛盾作为增强层"；v0.1 的冲突均为属性级结构化冲突，可确定判定。
- 备选：让 LLM 读全量页面判矛盾（成本高、不可复现、演示风险大）。

### D8. 置信度由三个分量加权，阈值按风险类型设定

- 方案：`confidence = 0.45 * evidence_score + 0.35 * attribution_coverage + 0.20 * self_consistency`；v0.1 演示策略为自动通过阈值 **0.70**、人工区间 0.55–0.70；低于 0.55 时，普通类型只记录缺口，**高风险类型（无来源新建页）例外**，仍进入人工队列，避免"覆盖不足"问题被静默丢掉。
- 理由：对应备忘"置信度不能依赖模型自报"；三个分量均可由证据束独立复算；阈值可通过配置调整。0.70 是沙箱标定值，真实环境建议从 0.75 起步并逐条人工。
- 备选：单一规则分数（无法解释，答辩易被质疑）；模型自报置信度（不可复算）。

### D9. 三态审核以决策记录为中心，UI 不直接写页面

- 方案：审核写 `reviews/<candidate>.json`，应用器只读取 `status=approved` 的候选并调用 PageOps；UI 通过本地 HTTP API 操作，不直接改 `wiki/`。
- 理由：满足"审核留痕、自动边界"要求；方便后续换成真实审核系统；UI 与写入耦合最小。
- 备选：UI 直接调用文件写入（难审计，回滚复杂）。

### D10. 单页/单批限流，宁少勿多

- 方案：单轮提案总数上限 20，单页上限 3；应用批次默认一次全部；冲突标记与过期标记进入自动策略（中风险、只改状态不改正文），正文修订必须人工。
- 理由：采纳率与精确率是演示指标，滥提会稀释；评审答辩强调"少有准"。
- 备选：全量提案（采纳率骤降，演示噪声大）。

## 架构与模块

v0.1 在架构图上的落点（只实现最小闭环）：

```
接入层:   CLI (npm run demo / query / eval) + Web 控制台 (127.0.0.1:8787)
调度层:   pipeline 编排（reset → freeze → detect → propose → gate → review → apply → eval）
Kernel:   wiki-store（页面/链接/来源图） → detectors（缺口） → candidates（补丁）
          → gates（校验） → pageops（事务） → audit（Git/事件）
读路径:   index-router → bm25+alias+link retriever → page-reader → answer-composer
持久化:   .work/wiki（Git）、.work/raw、.work/staging、.work/reviews、.work/reports、.work/state
横切:     证据溯源、三态审核、指标 harness、操作时间线
```

代码结构与职责：

| 路径 | 职责 |
| --- | --- |
| `src/lib/frontmatter.mjs` | YAML 子集解析与序列化、页面读写 |
| `src/lib/tokenize.mjs` | 中文 bigram + 英文词法切分、停用词 |
| `src/lib/bm25.mjs` | 字段加权 BM25 索引与检索 |
| `src/lib/store.mjs` | 页面加载、校验、链接/来源/别名索引、索引页生成 |
| `src/lib/query.mjs` | Index Router、混合检索、Page Reader、答案合成与覆盖率 |
| `src/lib/detectors.mjs` | 六类缺口检测器与证据构造 |
| `src/lib/candidates.mjs` | 属性级候选生成、置信度计算、暂存写入 |
| `src/lib/gates.mjs` | 确定性门禁规则集 |
| `src/lib/pageops.mjs` | 白名单操作执行、原子批次、Git commit、回滚 |
| `src/lib/metrics.mjs` | 冻结真值、指标计算、报告生成 |
| `src/lib/glossary.mjs` | 术语表与来源索引加载、来源状态查询 |
| `src/lib/git.mjs` | Git 包装（init/commit/revert/diff） |
| `src/lib/state.mjs` | 工作区初始化/重置、事件流、状态汇总 |
| `src/commands/*.mjs` | demo、query、eval、detect、propose、gate、apply、rollback、serve、reset |
| `ui/` | 静态控制台（总览/缺口/审核/报告/时间线） |
| `fixtures/sandbox/` | 合成沙箱与冻结评测数据 |
| `tests/*.test.mjs` | 单元与端到端测试（`node --test`） |

## 数据契约

### 页面（`wiki/<id>.md`）

YAML frontmatter 后接 Markdown 正文。

```yaml
id: sunroof-policy
title: 天窗控制策略
type: rule                  # concept | entity | rule
aliases: [天窗, 开天窗]
tags: [电子电气, 车身]
status: active              # active | stale | disputed | draft
confidence: high            # high | medium | low
doc_version: 2
valid_from: 2026-11-01
valid_to:
updated_at: 2026-12-10
protected: false
sources:
  - doc_id: policy-009
    version: v2.1
    status: active
    locator: 3.2 天窗控制
    effective: 2026-11-01
attributes:
  - key: remote_open_enabled
    value: true
    scope: all
    state: active
    sources: [policy-009]
conflicts: []
```

正文固定包含 `## 核心结论`、`## 证据与适用条件`、`## 变更记录` 三节；链接写作 `[[page-id]]`。

### 缺口（`state/gaps.json`）

```json
{
  "gap_id": "gap-broken-link-suspension-ride-comfort-减震器顶胶安装",
  "page_id": "suspension-ride-comfort",
  "gap_type": "broken_link",
  "detector": "broken-link-v1",
  "target": "减震器顶胶安装",
  "evidence": [{"kind": "page", "page_id": "...", "locator": "body:## 核心结论", "text": "..."}],
  "severity": "medium",
  "confidence": 0.82,
  "confidence_parts": {"evidence_score": 0.7, "attribution_coverage": 0.6, "self_consistency": 0.9},
  "created_at": "..."
}
```

### 候选（`staging/<candidate>.json`）

```json
{
  "candidate_id": "cand-d01",
  "gap_id": "gap-...",
  "page_id": "suspension-ride-comfort",
  "gap_type": "broken_link",
  "operation": "REPLACE_LINK",
  "attribute": "link",
  "proposed_value": {"from": "减震器顶胶安装", "to": "shock-absorber-mount"},
  "evidence": [...],
  "confidence": 0.82,
  "confidence_parts": {...},
  "risk": "low",
  "status": "pending",       // pending | approved | rejected | applied | failed
  "gate": {"passed": true, "checks": [...]},
  "created_at": "..."
}
```

白名单操作：`ADD_ALIAS`、`REPLACE_LINK`、`UPDATE_SOURCE`、`MARK_STALE`、`ADD_CONFLICT`、`CREATE_PAGE`。禁止 `REWRITE_PAGE`。

### 审核决策（`reviews/<candidate>.json`）

```json
{
  "candidate_id": "cand-d01",
  "verdict": "approve",      // approve | reject | modify
  "reason": "evidence_sufficient",
  "reviewer": "ui:local",
  "before": {...},
  "after": {...},
  "decided_at": "..."
}
```

### 批次与日志

- `state/batches/<batch>.json`：候选列表、操作列表、门禁结果、Git commit、时间。
- `wiki/log.md`：人类可读操作流水（detect/propose/apply/rollback）。
- `state/events.jsonl`：事件流（供时间线展示）。

### 冻结真值（`fixtures/sandbox/eval/defects.json`）

```json
{
  "frozen_at": "2026-12-14T00:00:00Z",
  "checksum": "sha256:...",
  "defects": [
    {"defect_id": "D01", "page_id": "suspension-ride-comfort", "gap_type": "broken_link", "attribute": null,
     "locator": "body link [[减震器顶胶安装]]", "note": "应为减震器顶胶"},
    {"defect_id": "D11", "page_id": null, "gap_type": "coverage_gap", "attribute": null,
     "locator": "query:12V 蓄电池亏电怎么排查", "note": "无页面"}
  ]
}
```

匹配规则：

- 确定性缺口：`(page_id, gap_type)` 相同，且对 `broken_link`/`alias_missing` 的 `target` 做规范化后相等。
- 跨页矛盾：每个涉及页面各计一条真值，检测器对每页各产出一条缺口。
- 覆盖不足：规范化查询文本相等。

### 评测查询（`fixtures/sandbox/eval/queries.json`）

```json
{"query_id": "Q01", "query": "悬架异响按什么顺序排查", "expected_pages": ["chassis-noise-troubleshooting"], "coverage": false}
```

### 查询结果（`state/query-results/<query_id>.json`）

包含 `answer`、`citations`、`pages`、`confidence`、`coverage_gap`、`trace`。

## 检测算法口径

### 断链（`broken_link`）

1. 正则 `\[\[([^\]]+)\]\]` 提取正文链接目标；解析规则：先按页面 id，再按别名（大小写/全半角/空白规范化），都未命中即为断链。
2. 证据：来源页面、目标文本、所在段落首句。
3. 候选：在现有页面的 id/别名中找 token 相似度最高者（Jaccard/最长公共子串，阈值 0.5），生成 `REPLACE_LINK`；找不到则 `CREATE_PAGE` stub（风险 medium）。
4. 置信度分量：evidence_score 由来源段落与目标上下文完整度给出（0.7–0.9）；attribution_coverage 取相似度；self_consistency=1（确定性）。

### 别名缺失（`alias_missing`）

1. 术语表每条实体声明 `surface_forms`；若某 surface form 在 raw 文档或现有页面正文中出现，但该页面 `aliases` 未包含它，则为别名缺口。
2. 证据：出现该表述的源文档/页面与定位；候选 `ADD_ALIAS` 到对应页面。

### 内容过期（`stale_content`）

1. 读取 `raw/index.json` 每个文档的 `versions`（version/status/effective/superseded_by）。
2. 页面 `sources` 中引用的版本状态为 `superseded`，或存在生效日期 ≤ 今天且版本更新的 active 版本，则判过期。
3. 新版本 `effective` 在未来，仅产生"提醒"候选（低置信度、需审核），不计入真值。
4. 证据：旧版本、新版本、生效日期、替代关系。

### 实体缺失（`entity_missing`）

1. 术语表实体在 `raw/index.json` 的 `mentions` 中出现，但 Wiki 中无同 id 页面且无别名解析，则为实体缺失。
2. 候选：`CREATE_PAGE`，标题/摘要取自术语表，属性取自 raw 该实体的 attributes，来源为提及文档，正文模板含"暂存页，待人工补充细节"。

### 跨页矛盾（`cross_page_conflict`）

1. 收集全部页面 `attributes`，按 `(key, scope)` 分桶；同一桶内取值规范化后不一致，且页面分属不同页面，则冲突。
2. 对每个涉及页面各产出一条缺口与一条 `ADD_CONFLICT` 候选（标记 disputed，不覆盖任何取值）。

### 覆盖不足（`coverage_gap`）

1. 由评测查询集与在线查询共同触发：`evidence_score` 低于校准阈值（v0.1 取 **0.15**）且 Top-3 页面无法回答时登记。
2. 证据：查询文本、Top 页面与分数、缺失原因；去重键为规范化查询文本。
3. v0.1 候选为 `CREATE_PAGE` stub（风险 high，必须人工），以便演示"问答触发维护"。

### 置信度

| 分量 | 定义 | 取值范围 |
| --- | --- | --- |
| `evidence_score` | 来源权威性权重 × 证据完整度（doc 存在、locator、version、effective 四项满足比例） | 0–1 |
| `attribution_coverage` | 结论要点 token 集合被证据文本覆盖的比例 | 0–1 |
| `self_consistency` | 一致来源数 / 独立来源数（确定性检测器固定为 1） | 0–1 |

权重：0.45 / 0.35 / 0.20。阈值（v0.1 演示策略）：`>=0.70` 且非高风险可自动通过；`0.55–0.70` 或高风险必须人工；`<0.55` 普通类型只记录缺口，高风险类型仍进人工队列。

## 门禁规则

| 规则 | 检查 | 失败后果 |
| --- | --- | --- |
| schema | 目标页 frontmatter 合法、候选字段齐全 | 拒绝应用 |
| link | `REPLACE_LINK` 目标存在；新增/修改后无死链 | 拒绝应用 |
| source | 证据中 `doc_id` 存在且版本在 `raw/index.json` 中 | 拒绝应用 |
| monotonic | 新来源版本不低于旧版本 | 拒绝应用 |
| protected | `protected: true` 的页面禁止自动应用 | 转人工审核 |
| whitelist | 操作在白名单内 | 拒绝提案 |
| rate | 单页待审候选 ≤ 3、单批操作 ≤ 20 | 拒绝提案/拆分批次 |
| conflict | 同页同属性不允许两个候选同时改 | 标记冲突，人工裁决 |
| regression | 应用后评测查询命中率不得下降 | v0.2 计划：阻止提交并回滚；v0.1 在应用后评测并报告，不做自动回滚 |

## 状态机

```
DETECTED → DIAGNOSED → PROPOSED → VERIFIED → APPROVED → APPLIED → VERIFIED_EVAL
                                 ↘ REJECTED        ↘ ROLLED_BACK
```

- v0.1 映射备忘状态机；`APPLIED` 后立即跑终态评测并写对比报告；回滚由人工/CLI 触发（`git revert`），不自动回滚。自动回归门禁列入 v0.2。
- 回滚后对应候选从 `APPLIED` 回到 `APPROVED`，保留 `rolled_back_from` 标记，便于修正后重新应用；批次记录保留 `rolled_back` 审计字段。

## 指标

| 指标 | 公式 |
| --- | --- |
| 缺口召回率 | 匹配真值数 / 真值总数 |
| 缺口精确率 | 匹配真值数 / 提案总数 |
| 候选采纳率 | (通过 + 修改后通过) / 提案总数 |
| 过期感知命中数 | 匹配 `stale_content` 真值数（单独计数） |
| 查询命中率 | Top-3 命中期望页面数 / 查询总数 |
| 引用覆盖率 | 答案结论中带引用条目 / 结论条目总数 |

基线在冻结真值后、任何写入前运行；终态在应用批次后运行；对比报告记录两轮 Wiki 快照的 Git 提交。

## 控制台

- 单进程 `node src/commands/serve.mjs`，默认 `127.0.0.1:8787`，静态资源在 `src/ui/`。
- 路由：`GET /api/health`、`GET /api/state`（汇总 + 页面正文 + 缺口 + 候选 + 事件 + 报告）、`GET /api/query?q=`、`POST /api/review`、`POST /api/apply`、`POST /api/rollback`、`POST /api/gate`；`serve.mjs` 与 `demo.mjs` 支持 `--work <dir>` 以便隔离测试。
- 页面：审核台（五个指标卡 + 待审/处理记录）、缺口地图（按类型筛选、证据展开）、知识库（问答 + 页面详情）、变更历史（批次/Git 日志/事件流）、评测报告（基线/终态/变化量 + summary.md），五个页签同一路由。
- 应用与回滚成功后，服务端立即调用共享的 `recomputeFinalReport()` 重写 `reports/final.json`、`compare.json`、`summary.md` 与 `state/summary.json`，避免控制台指标与页面状态脱节；只审核、暂不应用时报告保持上一快照。
- 回滚只允许从最新未回滚批次开始（LIFO），界面禁用更早批次的回滚按钮并给出提示；回滚后候选回到“已通过”，可重新应用形成新批次。
- 安全：默认只绑定 127.0.0.1；审核仅写 `reviews/` 与候选状态，应用统一走 PageOps。

## 演示脚本（8 分钟）

1. 总览：基线页面 14、冻结真值 14 条、基线指标（召回 100%、过期命中 0、查询命中 20/24）；应用后页面 16。
2. 缺口列表：六类缺口按类型分布，展开断链证据。
3. 审核卡片：展示 15 条候选；自动策略通过 12 条（含别名、断链、缺页、冲突标记），门禁驳回 1 条"新版本未生效"的过期候选（真实数据触发，非写死），2 条无来源缺页留人工。
4. 应用：一键应用 → 页面 diff、Git commit、日志。
5. 回滚：对批次回滚，页面恢复；再重新应用。
6. 报告：终态指标对比基线（召回、精确、采纳、过期命中、查询命中率）。
7. 时间线：detect/propose/verify/apply/rollback 事件。
8. 收尾：说明 v0.1 边界与 48 小时扩展路径（官方沙箱、LLM 抽取、FTS5/向量）。

## 合成沙箱设计（fixtures）

- 14 个内容页 + `index.md` + `log.md`（应用后再加 2 个实体页，共 16 个内容页）；领域覆盖底盘（5）、热管理（4）、电子电气（5）。
- 14 条冻结真值：断链 2、别名缺失 2、内容过期 2、实体缺失 2、跨页矛盾 2 组（以页面计 4 条）、覆盖不足 2。
- 1 条"未来版本未生效"提醒（不计入真值），用于演示人工驳回。
- 24 条查询：20 条现有页可答、4 条覆盖不足（补齐 2 个实体页后，2 条可答、2 条仍缺来源），基线 20/24、终态 22/24。
- 预埋来源：`raw/index.json` 含 14 份文档、版本状态、权威等级、实体提及与属性；`raw/docs/*.md` 为人类可读正文。
- 预埋缺陷的真相只在 `eval/defects.json` 中，检测器不得读取该文件（由代码结构保证：detectors 仅接收 store/glossary，不读 eval 目录）。

## 迁移/回滚

- `.work/` 可随时删除重建：`npm run reset` 复制 fixtures 并重建内部 Git 基线。
- 应用批次回滚：`npm run rollback -- --batch <id>` 执行 `git revert` 对应提交，并追加回滚日志；日志追加与回滚提交通过 `commit --amend` 合并，连续回滚不会留下未提交的 `wiki/log.md`。
- 回滚顺序为 LIFO（只能回滚最新未回滚批次）；`wiki/log.md` 是追加式文件，回滚更早批次时 Git 会在该文件冲突，`git.mjs` 对“仅 log.md 冲突”保留当前日志并继续 revert，其他冲突则中止并回滚工作树。
- 回滚后对应候选回到 `APPROVED` 并清空应用字段，可修正后再次应用；旧批次记录保留 `rolled_back` 信息。
- 官方沙箱接入属于 v0.2：新增 `fixtures/sandbox` 适配层（目录→页面、doc 索引），schema 与引擎不变。

## 风险与取舍

- [合成沙箱与官方沙箱格式不一致] → 用适配层隔离：页面 schema 与 raw 索引是稳定契约，官方接入只替换 loader。
- [规则抽取质量低于 LLM] → v0.1 明确标注规则版；LLM 适配器接口与证据结构已就位，48 小时接入不改变契约。
- [BM25 中文分词粗糙] → bigram 召回够用；v0.2 换 jieba/FTS5 时检索接口不变。
- [自动审核演示像"写死"] → 自动模式只用于可重复基线；人工审核路径与决策记录是主路径，驳回原因来自真实数据（未来生效日期）。
- [Git 仓库嵌套] → 内建仓库仅位于 `.work/`，主仓库不受影响。
- [指标好看但无意义] → 指标均由冻结真值与固定查询集计算，报告注明数据来源与快照 commit。

## 自查发现与修复（2026-12-14）

本次在完成 v0.1 功能后做了第二轮“真实操作”自查：在浏览器中逐项点击审核、应用、连续回滚、重新应用、驳回、修改后通过与查询，并对 CLI/HTTP/临时 Git 仓库做回归。发现并已修复的问题如下。

| # | 问题（现象/影响） | 根因 | 处理与验证 |
| --- | --- | --- | --- |
| 1 | 连续回滚第二批时 `git revert` 失败，工作树留下未提交的 `wiki/log.md` | 回滚日志已追加但未提交；下一次 revert 要改写同一文件 | `pageops.mjs` 回滚后用 `git amendPaths()` 把日志并入回滚提交；`git.mjs` 对“仅 log.md 冲突”保留当前日志并继续 revert；增加 LIFO 限制和 pipeline 测试（两批连续回滚 + `git status` 干净） |
| 2 | 回滚后候选状态仍是“已应用”，无法重新应用，界面与页面状态不一致 | 回滚只改批次记录，未回退候选状态 | 回滚后将候选置为 `APPROVED`、清空 `applied_batch/commit`、记录 `rolled_back_from`；重新应用验证通过（批次从 13 条候选生成，页面 14→17） |
| 3 | 手动审核并应用后，指标卡/报告仍是 demo 的旧数字（16 页/2 待审） | apply/rollback API 只刷新 UI，不重算报告 | 新增 `src/lib/evaluate.mjs#recomputeFinalReport()`，demo、serve（apply/rollback）与 CLI apply/rollback 共用；server 测试断言应用后 `summary.metrics.final.applied_count` 与页面数一致，回滚后报告同步回退 |
| 4 | 手动应用后报告“结论摘要”仍写死“2 个过期页、2 个待审” | 文案是 demo 专属静态值 | `renderReport()` 改为读取当前 `finalMetrics` 的 `applied_count/stale_marked/pending_count` |
| 5 | 变更历史按时间正序展示，最新批次不在最上面；旧批次回滚按钮可点但必然报错 | 批次数组正序渲染、未限制 LIFO | 历史批次倒序渲染；仅最新未回滚批次按钮可用，其余置灰并提示原因；服务端同时做 LIFO 校验 |
| 6 | 查询答案直接出现 `[[stabilizer-bushing]]` 等内部语法；零证据页面也列为候选 | 答案抽取保留了 wiki 链接；API 候选未过滤 | UI 把 `[[id]]` 映射为页面标题；候选页过滤 `evidence_score <= 0`；评测/API 的 Top-3 口径不变 |
| 7 | 页面/日志日期显示 UTC 日期（本地 12-14 却写 12-13） | `todayISO()` 使用 `toISOString()` | 改为本地年月日拼接；`npm run demo` 后抽查 `updated_at: 2026-12-14` |
| 8 | `npm test` 的 HTTP 测试依赖 `.work` 中已有 demo，干净克隆下会失败；README 声称测试用临时目录 | server 测试直接读默认工作区 | demo/serve 支持 `--work`；server 测试在 `mkdtemp` 临时目录跑完整 demo 后起服务，测完删除；与 README 表述一致 |
| 9 | POST 非法 JSON 返回 500；`npm run apply -- --reviewer demo` 的 reviewer 参数被忽略 | 请求体解析异常未映射 400；apply 命令未 parseArgs | `parseBody()` 统一返回 400；apply 读取 `--reviewer`；server 测试覆盖非法 JSON |
| 10 | `summary.md` 把计数类指标渲染成百分比（0→2 显示 200%） | 对比表只按“比率”格式化 | `metrics.mjs` 引入 `RATE_KEYS`，计数用整数、比率用 %/pp；core 测试增加格式用例 |
| 11 | proposal 声称已实现 `raw/ → wiki/` 薄编译，实际没有编译模块，页面是 fixture 预生成的 | 早期方案把“可插入 LLM 抽取”误写成“已实现” | 修正 proposal 与 wiki-kernel 能力描述：v0.1 只消费预生成页面和 `raw/` 来源索引，编译适配器列入 v0.2；与设计文档“raw 文档只作为来源证据”一致 |
| 12 | README 一处写 13 个测试、一处写 12 个；干净环境下的测试隔离声明未覆盖 server 测试 | 文档未随测试调整同步 | 统一为 13 个测试；demo/serve 增加 `--work`，server 测试改为临时目录完整跑 demo，README FAQ 与测试隔离说明现在属实 |

最终验证：`npm test` 13/13 通过；`openspec validate` 通过；浏览器 E2E 覆盖审核通过/驳回/修改后通过、应用、连续两批回滚、重新应用、查询与弹窗；最后 `npm run demo` 恢复干净终态（16 页、22/24、2 条待审、1 个批次）。

### 尚未实现、建议列入 v0.2 的改进

- **自动回归门禁**：应用后对比查询命中率/修复率，下降则自动阻止或回滚；v0.1 只有报告，不阻断。
- **检索候选清理**：`query()` 的 Top-K 仍可能包含零证据页面，当前只在 UI 层过滤；v0.2 应在排序阶段剪枝并补充对应评测用例。
- **并发与事务**：本地单人演示够用；多人同时审核/应用时需要工作区锁、批次幂等键与失败补偿（当前极端磁盘错误下 PageOps 只能恢复文件，不能撤销已产生的 commit）。
- **风险策略可配置**：高风险定义、自动审核阈值、冲突/过期分级目前固定在代码/演示策略中，真实环境应配置化并写入审计。
- **raw→wiki 编译适配器**：v0.1 的 raw 文档只作为来源证据，不自动生成页面正文；接入官方文档库前需要独立编译层。
- **UI 操作防护**：回滚已用 `confirm`，但批量回滚、二次确认、操作审计导出、移动端布局仍可加强。

## 开放问题

- 官方沙箱的真实目录结构与元数据字段（决定 v0.2 适配层细节，不影响 v0.1 契约）。
- 团队分工与是否允许赛前编写“基座代码”（影响 48 小时内的排期）。
- 是否接入真实 LLM（影响抽取质量与演示稳定性，需要 API Key 与成本预算）。
