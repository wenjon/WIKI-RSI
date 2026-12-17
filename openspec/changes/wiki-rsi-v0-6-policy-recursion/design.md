# Design

## Context

v0.5 完成事实递归后，知识库有可追溯的 Claim 账本，但治理策略参数仍分散硬编码。v0.6 需要在不破坏现有门禁、审核、回归、批次与 demo 的前提下，把参数集中成受约束、可验证、可回滚的策略层，并为 v0.7 结构递归提供稳定治理语义。

约束：Node.js ≥ 20，零运行时依赖，中文 UI/文档，内部 Git 审计；默认策略参数必须与旧硬编码逐项一致；不引入外部网络调用；不直接修改真实 `.work`。

## Goals / Non-Goals

**Goals:**

- 用版本化策略包替代运行期硬编码参数，默认行为不变。
- 用不可改写的宪法层划定可调边界，防止策略递归绕过安全与治理不变量。
- 用冻结验证集与严格提升规则决定候选策略是否可接受，拒绝无提升或危险变更。
- 策略变更走 Git 提交、批次记录与现有回滚，可恢复上一版本。
- 覆盖流程、API 与 CLI 的自动化测试。

**Non-Goals:**

- 不自动修改 `fixtures/sandbox` 冻结验证集或评测真值。
- 不做在线学习、强化学习或需要外部 LLM/网络的策略优化。
- 不改变 7 种 PageOps 白名单、检测器规则、页面 schema 与评测口径。
- 不做多用户权限系统或远程策略分发。

## Decisions

### D1. 策略工作区与目录分离

- `.work/policy/constitution.json`、`validation-set.json`、`active.json`、`versions/<policy_id>.json` 放入受版本管理的 `policy/` 目录。
- 候选策略 `.work/state/policy-candidates/<policy_id>.json` 与事件 `.work/state/policy-events.jsonl` 放在 `state/`；只有 `acceptPolicy` 才写入 `policy/` 与 Git。
- `ensureWork` 调用 `ensurePolicyWorkspace`：缺失时创建默认宪法、冻结验证集、默认 active 包与版本快照；已有宪法被篡改时直接报错而不是静默覆盖。
- `state.mjs` 通过 `ensurePolicyWorkspace` 接入，`policy-config.mjs` 保持无重依赖读取，避免 query/review/candidates/gates 与 policy 之间形成运行时循环。

### D2. 宪法层是不可改写的不变量与边界

- `constitution.json` 包含 `invariants`（冻结真值不可改写、PageOps 白名单、保护页/门禁/回归/Git 审计、离线默认、高风险必须人工、策略变更需验证严格提升等）与 `knob_bounds`。
- checksum 为 `sha256(canonicalJson({invariants, bounds}))`；`validateConstitution` 校验结构、不变量与 checksum，篡改或非法配置抛出 `宪法层校验失败` 错误。
- `validatePolicyConfig` 检查：
  - `review.auto_risks` 只能包含 `low/medium`，`high` 不可自动通过；
  - `review.reject_gate_failed` 必须为 `true`；
  - 阈值落在安全边界内（如查询覆盖阈值 0.05–0.35、自动审核阈值 0.65–0.95）；
  - 置信度权重各自在 0.05–0.7 且和为 1（±0.001）；
  - 候选与门禁限额在允许区间且为整数；
  - 未知配置项被拒绝。
- 任何提案与验证阶段都先过宪法与配置校验，无法通过修改策略绕过门禁或把高风险交给自动审核。

### D3. 冻结验证集与纯函数评估

- 验证集 `.work/policy/validation-set.json` 含：
  - 24 条查询用例：由 `eval/queries.json` 与当前 store/query 计算 `should_answer`、`evidence_score`、`top3`；
  - 14 条审核用例 `REVIEW_VALIDATION_CASES`（RC01–RC14）：覆盖低/中/高风险、置信度边界、门禁失败与 `approve/manual/reject` 期望标签。
- checksum 由 canonical JSON 计算，加载时校验；篡改验证集会使验证/接受直接失败且不写 Git 批次。
- `evaluatePolicyOnValidationSet(config, set)` 为纯函数，输出 `query_accuracy/false_answers/false_gaps`、`review_accuracy/auto_approve_precision/auto_approve_count/manual_count/safety_violations` 与综合 `score = 0.5*query_accuracy + 0.5*review_accuracy`。
- 默认策略基线：`query_accuracy=0.9583`、`review_accuracy=1`、`safety_violations=0`、`score=0.9791`。

### D4. 严格提升门禁与自动探索

- `comparePolicyEvaluations(activeEval, candidateEval)`：
  - 候选综合分必须严格高于当前生效策略；
  - 禁止指标回退：`query_accuracy`、`review_accuracy`、`auto_approve_precision` 不下降，`query_false_answers`、`query_false_gaps`、`safety_violations` 不上升；
  - 任何自动通过但期望非 `approve` 的审核用例计为 `safety_violations` 并拒绝。
- 验证状态机：`candidate → validated | rejected`；只有 `validated` 才能被接受，接受时再次校验父版本仍为 active 且验证集 checksum 匹配。
- `policyIdFor(parentId, config)` 为确定性哈希；配置未变化时 `proposePolicy` 拒绝生成候选。
- `proposeAutoPolicy` 在单参数邻域内探索查询阈值、审核阈值与 `auto_risks` 变体，按 `score` 降序、`configDistance` 升序、label 字典序选择；默认策略已处于局部/验证集最优时返回 `{proposed: null}` 并给出原因，不强行制造变更。
- `collectPolicySignals` 聚合 reviews、interactions、candidates、claims 状态/决策与 batches kinds 等信号，写入候选证据用于解释性。

### D5. 策略生命周期复用 Git 与批次回滚

- `acceptPolicy`：备份 active/新旧版本/候选/log，写 `policy/active.json` 与新版本快照，旧版本等标记 `status: superseded` 并记录 `superseded_by/superseded_at`，追加 `wiki/log.md`，一次 `git.commitPaths(['policy/...', 'wiki/log.md'], 'policy(<id>): 策略升级 ...')`。
- 写入 `state/batches/batch-<stamp>-policy.json`：`kind: "policy"`、`candidate_ids: []`、`changed_pages: []`、`policy_id`、`parent_policy_id`、`validation`、`commit`；`rollbackBatch` 因候选为空而无须改动即可 `git revert` 恢复策略文件并移除新版本，日志冲突由现有逻辑处理。
- 失败时恢复备份文件，不产生半写入状态。

### D6. 运行期接入保持默认兼容

- `loadActivePolicyConfig(workDir)` 读 `policy/active.json`，缺失或解析失败时回退 `DEFAULT_POLICY_CONFIG`。
- 默认配置与 v0.5 硬编码一致：`review.auto_threshold=0.7`、`review.auto_risks=['low','medium']`、`review.reject_gate_failed=true`、`query.coverage_threshold=0.15`、`confidence.weights={evidence_score:0.45, attribution_coverage:0.35, self_consistency:0.2}`、`candidates={max_candidates:20, per_type_limit:8}`、`gates={max_per_page:3, max_batch:20, note_min_length:8}`。
- `autoReview` 中高风险候选始终 `continue` 保留人工，不因策略配置改变；门禁失败仍拒绝（`reject_gate_failed` 强制 true）。
- 运行期仅读取生效策略，不自动修改策略。

## 数据契约

### 策略包（`policy/active.json` 与 `policy/versions/<policy_id>.json`）

```json
{
  "policy_id": "pol-783de1b70093",
  "parent_id": null,
  "revision": 1,
  "status": "active",
  "config": {
    "query": { "coverage_threshold": 0.15 },
    "review": {
      "auto_threshold": 0.7,
      "auto_risks": ["low", "medium"],
      "reject_gate_failed": true
    },
    "confidence": {
      "weights": {
        "evidence_score": 0.45,
        "attribution_coverage": 0.35,
        "self_consistency": 0.2
      }
    },
    "candidates": { "max_candidates": 20, "per_type_limit": 8 },
    "gates": { "max_per_page": 3, "max_batch": 20, "note_min_length": 8 }
  },
  "rationale": "初始策略包（与默认硬编码一致）",
  "created_at": "2026-12-17T00:00:00.000Z",
  "updated_at": "2026-12-17T00:00:00.000Z",
  "activated_at": "2026-12-17T00:00:00.000Z"
}
```

### 验证结果（候选文件 `validation` 字段）

```json
{
  "validation_set_checksum": "sha256:...",
  "evaluated_at": "2026-12-17T00:00:00.000Z",
  "active": { "policy_id": "pol-...", "metrics": {}, "score": 0.9791 },
  "candidate": { "policy_id": "pol-...", "metrics": {}, "score": 0.9791 },
  "compare": {
    "accepted": true,
    "strict_improvement": true,
    "score_before": 0.9791,
    "score_after": 0.9791,
    "reasons": ["..."]
  }
}
```

## Risks / Trade-offs

- [验证集规模有限] → 冻结验证集只覆盖现有 fixtures 与审核边界；严格提升与安全违规规则偏保守，宁可拒绝无提升变更，也不接受风险变更。
- [自动探索只做单参数邻域] → 避免组合爆炸与过拟合；多参数改进需多次验证接受，改善必须逐步可审计。
- [验证集作为运行时目录可能被篡改] → checksum 校验使验证与接受失败并阻断 Git 写入。
- [策略历史文件与当前配置漂移] → 接受时写入完整版本快照与父版本，回滚通过 Git revert 一并恢复。
- [策略变更影响现有行为] → 默认配置逐项等于旧硬编码，现有测试与 demo 基线验证兼容。

## Open Questions

- 是否在未来版本把验证集拆分为冻结集与开发集，并支持人工审批不同参数范围。
- 是否将策略 ID 暴露到查询/审核结果 trace 中便于跨版本对比。
