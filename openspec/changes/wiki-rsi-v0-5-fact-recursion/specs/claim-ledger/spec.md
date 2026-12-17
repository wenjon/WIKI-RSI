# Spec Delta

## Purpose

定义事实递归内核的 Claim / Evidence / Decision 数据契约、状态机与确定性决策规则，使事实可以独立于页面被增量维护、追溯和回滚。

## ADDED Requirements

### Requirement: 账本必须独立于页面存储

系统 SHALL 在 `.work/claims/` 下维护 `claims.json`、`decisions.jsonl` 与 `ingest-state.json` 三个文件，并由 `ensureWork` 在新建或重置工作区时初始化；账本文件 MUST 位于内部 Git 仓库内，随摄入提交与回滚一起变化。

#### Scenario: 新工作区初始化空账本
- **WHEN** 调用 `ensureWork` 创建或重置工作区
- **THEN** 存在 `claims/claims.json`（`claims` 为空数组）、空的 `claims/decisions.jsonl` 与 `claims/ingest-state.json`（`docs` 为空对象）

#### Scenario: 旧工作区缺失账本文件
- **WHEN** 对 v0.4 遗留工作区调用 `ensureWork`
- **THEN** 缺失的账本文件被补建为空结构，现有页面、候选与报告不被修改

### Requirement: Claim 必须携带证据与状态

每条 Claim SHALL 包含 `claim_id`、`logical_key`、`entity`、`key`、`value`、`scope`、`state`、`authority`、`valid_from`、`valid_to`、`sources`、`supersedes`、`superseded_by`、`disputed_with`、`disputed_by`、`created_at`、`updated_at`、`last_decision_id`；每个来源项 MUST 包含 `doc_id`、`version`、`effective`、`locator`、`quote`、`quote_hash`。

#### Scenario: 新事实写入账本
- **WHEN** 摄入管线接受一条此前不存在的实体属性
- **THEN** 账本新增一条 `state=active` 的 Claim，`sources` 包含来源文档、版本、定位与引文哈希，且 `logical_key` 由 `entity + key + scope` 规范化得到

#### Scenario: 旧结论保留历史
- **WHEN** 一条 active Claim 被新证据更新或失效
- **THEN** 旧 Claim MUST NOT 被物理删除，而是置为 `superseded` 或 `invalidated`，写入 `valid_to` 与 `superseded_by`（或保留失效指向），新 Claim 记录 `supersedes`

### Requirement: 决策日志必须只追加且可复算

每次摄入决策 SHALL 追加写入 `decisions.jsonl`，包含 `decision_id`、`at`、`doc_id`、`source_hash`、`extractor`、`action`、`logical_key`、`claim_id`、`previous_claim_id`、`value`、`previous_value`、`reason`、`evidence`；`action` MUST 属于 `ADD / NOOP / COEXIST / UPDATE / DISPUTE / INVALIDATE`。

#### Scenario: 决策按顺序追加
- **WHEN** 一次摄入产生多条决策
- **THEN** `decisions.jsonl` 在原有内容末尾追加对应 JSON 行，已有行不被改写

#### Scenario: 决策可关联账本
- **WHEN** 读取任意决策记录
- **THEN** 其 `claim_id` 能在 `claims.json` 中找到对应 Claim，`ingest-state.json` 中对应文档的 `decision_ids` 包含该决策 id

### Requirement: 事实对账必须按证据优先级确定性判定

对同一 `logical_key` 的现有 Claim，系统 SHALL 按以下规则确定性决策：无同键且无同 entity/key 其他 scope 判 `ADD`；无同键但存在其他 scope 判 `COEXIST`；归一化值相同判 `NOOP`；值不同且新来源按“权威等级 → 版本号 → 生效日期”严格更优判 `UPDATE`；否则判 `DISPUTE`；旧 Claim 全部来源版本已废止且新文档未覆盖其键判 `INVALIDATE`。

#### Scenario: 同值不重复建账
- **WHEN** 新文档对同一实体、属性、适用范围给出相同归一化值
- **THEN** 判为 `NOOP`，不新增 active Claim，旧 Claim 保持 active

#### Scenario: 更高优先级来源更新事实
- **WHEN** 新文档的权威等级更高，或同权威下版本号更高/生效日期更晚，且取值不同
- **THEN** 判为 `UPDATE`：旧 Claim 置 `superseded` 并指向新 Claim，新 Claim 置 `active`

#### Scenario: 不更优的新值进入冲突
- **WHEN** 新来源不严格优于现有 active Claim 且取值不同
- **THEN** 判为 `DISPUTE`：新 Claim 置 `disputed` 并记录 `disputed_with`，旧 Claim 保持 active 并记录 `disputed_by`，不静默覆盖旧值

#### Scenario: 不同适用范围并存
- **WHEN** 同一实体与属性已有 `scope=all` 的 Claim，新文档给出 `scope=front` 的不同值
- **THEN** 判为 `COEXIST`，新 Claim 置 `active`，旧 Claim 不受影响

#### Scenario: 来源废止触发失效
- **WHEN** 某 active Claim 的全部来源版本在来源索引中已变为 `superseded`，且本次摄入的文档未给出同一逻辑键的新 Claim
- **THEN** 判为 `INVALIDATE`，该 Claim 置 `invalidated` 并写入 `valid_to`
