# Design

## Context

项目已有 v0.1–v0.4：页面由 fixtures 预生成，`raw/` 仅作为来源证据；检测器、候选、门禁、审核、回归、Git 批次和交互捕获构成治理闭环。`docs/DESIGN-NOTES.md` 已确认 `raw → wiki` 编译、增量索引与 LLM 抽取属于后续版本。v0.5 只做三层递归中的第一层“事实递归”，为后续策略递归（v0.6）和结构递归（v0.7）提供真实知识流和证据账本。

约束：Node.js ≥ 20，零运行时依赖，文件工作区 + 内部 Git，中文 UI/文档；现有 demo 与 46 个测试必须保持通过。

## Goals / Non-Goals

**Goals:**

- 建立独立的 Claim / Evidence / Decision 账本，事实不再只存在于页面正文或 frontmatter。
- 实现 `raw → claim` 摄入：源哈希幂等、可插拔抽取器（rule 默认、LLM 可选）、确定性校验、六类决策。
- 账本投影到页面受管区块、索引和查询引用；人工正文不被覆盖。
- 摄入过程可审计、可回滚：一个文档一次 Git commit，并生成可被现有 `rollbackBatch` 回滚的批次记录。
- 保持现有 46 个测试、demo 与评测口径不变。

**Non-Goals:**

- 不做策略递归（阈值/权重/规则/查询集的自动调优）与结构递归（overview/synthesis/社区/子 Wiki）。
- 不修改现有 7 种 PageOps，不自动改写 frontmatter 的 `attributes/sources`，不改检测器与评测集。
- 不做并发锁、事务队列、向量检索或知识图谱库。
- 不要求真实 LLM 可用：默认 rule 适配器离线可测，LLM 仅通过显式配置启用。

## Decisions

### D1. 账本用“快照 + 追加日志 + 摄入状态”三文件，不引入数据库

- `claims/claims.json`：当前 claim 快照（可重建的物化视图），便于查询与投影。
- `claims/decisions.jsonl`：只追加的决策日志，记录每次摄入的 ADD/NOOP/COEXIST/UPDATE/DISPUTE/INVALIDATE。
- `claims/ingest-state.json`：`doc_id → sha256 / version / claim_ids / decision_ids / ingested_at`，用于幂等跳过和源到 claim 反查。
- 三者放在同一个 `claims/` 目录并随 `wiki/` 一起提交到内部 Git，回滚时通过 `git revert` 一起恢复；不把状态放进不提交的 `state/`，避免账本与 Git 历史脱节。
- 备选：追加式事件溯源单独重建（实现复杂，v0.5 无需）；SQLite（破坏零依赖与现有文件工作区风格）。

### D2. Claim 是不随值变化而覆盖的记录，旧结论不物理删除

- `claim_id` 由 `logical_key + 归一化值 + 来源 doc/version` 哈希得到，确定性可复现。
- `logical_key = entity + key + scope`（规范化拼接），用于对账；一条 claim 包含 `state(active/superseded/disputed/invalidated)`、`valid_from/valid_to`、`authority`、`sources[]`、`supersedes/superseded_by`、`disputed_with/disputed_by`。
- 更新时新建 claim，旧 claim 置 `superseded`、写 `valid_to` 与 `superseded_by`，保留历史；失效同理置 `invalidated`。这对应 Zep 的边失效而不是直接 DELETE。

### D3. 六类决策由确定性规则判定，不依赖模型自报

对同一 `logical_key` 的现有有效 claim：

| 情况 | 决策 | 结果 |
| --- | --- | --- |
| 无同键 claim 且无同 entity/key 的其他 scope | `ADD` | 新 claim active |
| 无同键 claim 但存在同 entity/key 的不同 scope | `COEXIST` | 新 claim active，与旧 scope 并存 |
| 归一化值相同 | `NOOP` | 旧 claim 不变，可合并新来源记录 |
| 值不同且新来源严格更优 | `UPDATE` | 旧 claim superseded，新 claim active |
| 值不同且不严格更优（含同权威同版本） | `DISPUTE` | 新 claim 置 disputed，旧 claim 保持 active 并记录 disputed_by |
| 旧 claim 的全部来源版本已 superseded 且本次新文档未覆盖其键 | `INVALIDATE` | 旧 claim 置 invalidated |

严格更优按“权威等级（`authorityWeight`）→ 版本号（`compareVersion`）→ 生效日期”逐级比较，三项都相同但有差异时不判优。

### D4. 抽取器是接口，rule 是默认适配器，LLM 是可选适配器

- 统一契约：`extract({doc, version, rawText, entities}) → {claims:[{entity, key, value, scope, evidence:{quote, locator, line, match}}], warnings}`。
- `rule`：以 `raw/index.json` 的 `attributes` 为结构化种子，为每条属性在原文中定位证据行：先做归一化精确子串匹配，失败则按 token 覆盖率选最佳行（阈值 0.5）；locator 记 `标题#L行号`，quote 记原行。无 `attributes` 的文档若恰好提及单个实体，则解析 `key: value`/`key：value` 行。
- `llm`：OpenAI 兼容 `/chat/completions`，使用 `WIKI_EXTRACTOR`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`WIKI_LLM_MODEL`（默认 `gpt-4o-mini`）配置，内置 `fetch`，`temperature=0`，要求严格 JSON；缺配置时明确报错不静默降级。`createExtractor` 支持注入 `env` 与 `fetchImpl` 便于离线测试。
- 两个适配器输出走同一套 schema/引文/版本校验；校验失败的 claim 不落账本，计入返回的 `rejected`。

### D5. 摄入校验先全量通过再写入，失败回滚，一文档一 Git commit

- 确定性校验：entity 可解析（glossary 实体或现有页面），key/value 合法，scope 默认 `all`，evidence.quote 非空且归一化后是原文子串，文档版本存在、`active` 且 `effective ≤ today`，文档路径必须位于 `raw/` 下。
- `--dry-run` 只计算并返回决策，不写任何文件、不提交 Git。
- 正式写入先备份受影响文件，内存中算完全部页面投影并通过 `validatePage`、`rebuildDerived`，再写账本/决策/状态/页面/index/log，提交一次 Git；异常时恢复备份。
- 批次记录写入 `state/batches/<batch_id>.json`，含 `kind: "ingest"`、`doc_id`、`decision_ids`、`changed_pages`、`commit`、`candidate_ids: []`，使现有 `rollbackBatch` 无需改动即可回滚账本和页面。
- `--all` 按 `raw/index.json` 顺序逐文档调用同一管线。

### D6. 页面投影只维护受管区块，不覆盖人工正文

- 在实体页 `## 变更记录` 之前插入 `## 事实清单（自动生成）`，正文由 `<!-- claims:begin -->` 与 `<!-- claims:end -->` 包裹；再次投影只替换 marker 之间内容，不重复标题、不动其他章节。
- 区块列出该实体的 `active` 与 `disputed` claim：key、scope、值、来源（doc@version、locator）；disputed 额外标注冲突对象。
- 实体没有页面时，按 glossary 的 title/type（缺省 `concept`）创建 `status: draft` 页面，正文含受管区块与标准三节结构。
- 投影后追加变更记录、更新 `updated_at`、重建 `wiki/index.md`；frontmatter 的 `attributes/sources` 保持不变，避免改变现有检测器和评测口径。

### D7. 查询只追加 claim 引用，不改答案生成逻辑

- `query()` 在结果中追加 `claims`（Top 页面对应的 active/disputed claim 摘要），citation 追加 `claim_ids`，覆盖不足分支返回空 `claims`。
- 保持现有 `answer/citations/pages/confidence/coverage_gap/trace` 字段语义与取值不变，现有评测断言不回归。

## 数据契约

### Claim（`claims/claims.json`）

```json
{
  "version": 1,
  "updated_at": "2026-12-17T00:00:00.000Z",
  "claims": [
    {
      "claim_id": "claim-1a2b3c4d5e6f",
      "logical_key": "coolant-spec::coolant_type::all",
      "entity": "coolant-spec",
      "key": "coolant_type",
      "value": "G13",
      "scope": "all",
      "state": "active",
      "authority": "official",
      "valid_from": "2026-09-01",
      "valid_to": null,
      "sources": [
        {
          "doc_id": "coolant-spec-v2",
          "version": "v2.0",
          "effective": "2026-09-01",
          "locator": "2.0 规格#L7",
          "quote": "冷却液规格升级为 G13，冰点 -45°C，更换周期延长至 5 年或 10 万公里。冷却液不得与",
          "quote_hash": "sha256:..."
        }
      ],
      "supersedes": null,
      "superseded_by": null,
      "disputed_with": [],
      "disputed_by": [],
      "created_at": "2026-12-17T00:00:00.000Z",
      "updated_at": "2026-12-17T00:00:00.000Z",
      "last_decision_id": "dec-..."
    }
  ]
}
```

### Decision（`claims/decisions.jsonl`）

```json
{
  "decision_id": "dec-...",
  "at": "2026-12-17T00:00:00.000Z",
  "doc_id": "coolant-spec-v2",
  "source_hash": "sha256:...",
  "extractor": "rule",
  "action": "ADD",
  "logical_key": "coolant-spec::coolant_type::all",
  "claim_id": "claim-...",
  "previous_claim_id": null,
  "value": "G13",
  "previous_value": null,
  "reason": "新事实",
  "evidence": [{"doc_id": "coolant-spec-v2", "version": "v2.0", "locator": "2.0 规格#L7"}]
}
```

### 摄入状态（`claims/ingest-state.json`）

```json
{
  "version": 1,
  "docs": {
    "coolant-spec-v2": {
      "sha256": "...",
      "version": "v2.0",
      "effective": "2026-09-01",
      "ingested_at": "...",
      "claim_ids": ["claim-..."],
      "decision_ids": ["dec-..."],
      "status": "ingested"
    }
  }
}
```

## 实现映射

| 模块 | 职责 |
| --- | --- |
| `src/lib/state.mjs` | 新增 `claims/` 路径；`ensureWork` 初始化空账本、日志与摄入状态 |
| `src/lib/extractor.mjs` | 规则/LLM 抽取器工厂与证据定位、值归一化 |
| `src/lib/claims.mjs` | 账本/决策/摄入状态读写；`logicalKey`、claim id/decision id、`planClaimOps` 纯函数对账 |
| `src/lib/ingest.mjs` | 摄入编排、校验、投影（受管区块/草稿页）、Git 提交与批次记录、回滚备份 |
| `src/commands/ingest.mjs` | `--doc/--all/--dry-run/--extractor/--work` CLI |
| `src/lib/query.mjs` | 结果与 citation 追加 claim 引用 |

## Risks / Trade-offs

- [规则抽取覆盖面有限] → 只承诺消费 `raw/index.json` 属性和简单键值行；未抽取内容留给 v0.6 LLM；校验失败明确计入 rejected。
- [LLM 幻觉引文/实体] → 引文必须能在原文定位、实体必须可解析、版本必须有效，全部不通过则不落账本。
- [投影改动页面影响既有检测/评测] → 只改受管区块且不改 frontmatter，demo 不自动调用 ingest；新测试在临时工作区验证。
- [回滚日志冲突] → 摄入把 `wiki/log.md` 一并提交，复用现有 `rollbackBatch` 的 revert 与 amend 机制；批次 `candidate_ids` 为空不影响候选状态。
- [NOOP 仍产生决策/Git 提交] → 首次摄入后相同文档由 SHA-256 直接跳过；NOOP 只在不同文档提供相同事实时出现，保留证据合并记录。

## Open Questions

- v0.6 策略递归是否把 `claims/decisions.jsonl` 与现有 `reviews/` 作为训练/调参信号；如何划分冻结验收集与开发集。
- v0.7 是否需要把 frontmatter `attributes` 改为由 active claim 派生；届时应同步调整检测器口径与评测真值。
