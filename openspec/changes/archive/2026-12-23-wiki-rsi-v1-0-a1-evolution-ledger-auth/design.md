# A1 设计：进化账本与认证地基

## Context

- v1.0 正文：`docs/V1.0.0_SUBRECURSIVE_KB.md` §7.5（权限与 ACL）、§8.6（账本与自我清单）、§8.6.1（调度顶层键）、§8.10（A3 与杀开关）、§15 阶段 A1 出口条件、§16 G2/G3/G8。
- 规格归属：`evolution-ledger`、`space-auth` 已在 `openspec/changes/wiki-rsi-v1-0-subrecursive-kb/specs/` 定义；本 change `skip_specs: true`，只实现 A1 子集。
- v0.9 现状：纯 Node ESM `.mjs`、零依赖、JSON/JSONL 文件状态、Git 批次 + `kind` 缺失、`schedule.json` 三层契约、`users.json` 扁平 actors、`serve` 手写路由。

## Goals / Non-Goals

**Goals**

1. 账本协议可验证：全局 `seq`、哈希链、锁 + 崩溃恢复、applied 配对、verify/replay 可复现。
2. 默认 `evolution.mode=off` / `auth.mode=demo` 时**零新增文件、零行为变化**，`npm test` 与 demo 基线不变。
3. 认证 fail-closed：未配置即失败、`local` 伪造 header 被拒、空间 ACL 默认拒绝。
4. 两条最小闭环以夹具端到端跑通，且所有状态迁移都进账本。

**Non-Goals**

- 不做目录投影、`aggregated/full` 聚合、真实工作区评测（A2/B）。
- 不做 A3 真实运行：只实现 grant 存储、越权判定与单测，`governed_auto` 未 grant 时一律 `a3_not_granted`。
- 不做账本轮转/归档（后续独立 change）。
- 不实现 SSO/OIDC、不实现 `intel_watch` 抓取（仅配置占位）。

## Decisions

### D1 账本文件与锁

- 文件：`.work/state/evolution-ledger.jsonl`（JSONL，一行一事件），锁 `.work/state/evolution-ledger.lock`（`{ owner, acquired_at, ttl_ms }`，默认 TTL 60s）。
- 锁采用 `O_CREAT|O_EXCL` 原子创建；已存在且 `now - acquired_at > ttl_ms` 时接管并写 `lock_takeover` 事件（`from_owner`/`to_owner`），否则抛 `LEDGER_LOCKED`。
- 追加在锁内串行：读尾 → `seq = last_seq + 1` → 算 `prev_hash` → `event_hash` → `append` → `fsync` → 释放锁。并发测试用两个子进程各追加 N 条，断言 `seq` 无重复、无空洞。

### D2 canonical 序列化与哈希

- `canonicalStringify(v)`：对象键按字典序、无缩进、数组保序、`null` 显式、字符串原样、布尔/数字用 `JSON.stringify`。
- 时间归一：键名属于 `TIME_KEYS = ['at','acquired_at','created_at','updated_at','applied_at','observed_at','confirmed_at']` 且值为合法 ISO-8601 字符串时统一转为 `toISOString()`（UTC 毫秒）。
- `event_hash = "sha256:" + sha256(canonicalStringify(eventWithoutHash))`；创世事件 `prev_hash = null`。
- 事件字段固定：`event_id, seq, evolution_id, event, space_id, object?, trigger?, candidate?, experiment?, decision?, apply?, outcome?, at, prev_hash, event_hash`。未知顶层字段在 append 时拒绝（`LEDGER_EVENT_INVALID`），保证 replay 可复算。

### D3 事件类型与配对

- `EVENT_TYPES = ['evolution_opened','proposal_created','validation_completed','trial_started','decision_recorded','applied','apply_confirmed','apply_failed','outcome_recorded','retained','rolled_back','rejected','expired','grant_changed','paused','resumed','lock_takeover','reconciled']`。
- `applied` 必须含 `apply.batch_id` 与 `apply.rollback_ref`，`apply.commit` 允许占位 `null`；`apply_confirmed` 必须含真实 `commit`；`apply_failed` 必须含 `apply.error`。
- `rejected`/`rolled_back`/`expired` 必须含 `decision.reason`（非空）或 `apply.reason`。

### D4 写入协议 API（`src/lib/evolution-ledger.mjs`）

- `appendLedgerEvent(workDir, event, { owner = 'cli', now = new Date(), lock = true })` → 完整事件（含 `seq/prev_hash/event_hash`）。
- `beginApply(workDir, { evolutionId, spaceId, batchId, rollbackRef, object, trigger, candidate, experiment, decision, mode })` → 写 `applied`；账本不可写时抛 `LEDGER_UNWRITABLE`（fail-closed）。
- `confirmApply(workDir, { evolutionId, batchId, commit })` → 写 `apply_confirmed`；`failApply(...{ error })` → 写 `apply_failed`。
- `reconcileLedger(workDir, { batchStatus })`：扫描悬空 `applied`，`batchStatus(batchId)` 返回 `'committed'|'missing'|'rolled_back'|'unknown'`，据此补 `apply_confirmed`（`recovered=true`）/`apply_failed`；幂等。
- `verifyLedger(workDir)` → `{ ok, issues: [{ code, seq?, evolution_id?, detail }], events, last_seq, last_event_hash, dangling_applies }`；`code` ∈ `LEDGER_CHAIN_BROKEN|LEDGER_SEQ_DUPLICATE|LEDGER_SEQ_GAP|LEDGER_APPLY_UNPAIRED|LEDGER_BATCH_MISSING|LEDGER_A3_UNAUTHORIZED|LEDGER_MANIFEST_MISMATCH|LEDGER_EVENT_INVALID|LEDGER_LOCKED`。
- `readLedger(workDir)` → 事件数组（坏行计入 `invalid_lines`，不抛）。
- `materializeRecords(workDir)`：写 `.work/evolution/records/<evolution_id>.json`（每个 evolution 的确定性投影：状态迁移序列、对象版本/digest、实验协议与结果、批次引用、决定、结果、计数）与 `self-manifest`。
- `replayFromLedger(workDir)` → `{ replay_equal, first_mismatch, compared: {records, manifest, scorecard} }`；对 records/manifest 去除 `NONDETERMINISTIC_FIELDS` 后深比较；`--explain` 静态导出 `NONDETERMINISTIC_FIELDS = ['at','event_id','actor_name','commit','error','duration_ms']`。
- `readManifest(workDir)` / `upsertManifestEntry(workDir, entry)` / `rebuildManifest(workDir)`（从账本 + 批次重建）。
- `readEvolutionConfig(workDir)` → `{ mode:'off', paused:false, max_ledger_events:200000 }` 默认值（**不落盘**）；`ensureEvolutionConfig(workDir, patch)` 仅在显式变更/启用时写。
- A3：`readGrants(workDir)`、`grantA3(workDir,{objectKind,spaceId,level,by})`、`revokeA3(workDir,{grantId})`、`checkA3(workDir,{objectKind,spaceId})` → `{ granted, reason: 'a3_not_granted'|'a3_paused'|'a3_scope_mismatch'|'ok' }`；`governed_auto` + 无 grant 时拒绝自动应用。

### D5 认证与账号表（`src/lib/auth.mjs` + `src/lib/users.mjs`）

- `readAuthConfig(workDir)` → `{ mode:'demo', require_local_for_space_actions:true, trust_proxy:false, session_ttl_ms: 8h }`（默认不落盘，`state/auth.json` 可选）。
- `evaluateAuthPosture(workDir, { host = '127.0.0.1', spaces = null, externalMounts = [] })` → `{ mode, demo_allowed, violations: [...] }`；`demo` 三条件：`spaces.length === 0`、host 属 `127.0.0.1|localhost|::1`、`externalMounts.length === 0`；违反时 `violations` 含 `demo_requires_single_local_workspace|demo_requires_localhost|demo_requires_no_external_mount`。
- `assertAuthConfig(workDir, { host, spaces, externalMounts })` → 违反抛 `AUTH_MODE_VIOLATION`；`local` 模式缺 `users.json`、缺 `scrypt` 哈希、缺 session secret 抛 `AUTH_CONFIG_INVALID`。
- `readUsers` 支持两种 schema：旧 `{ users: [...] }` 归一化为 `actors` 并返回 `migrated_from: 'v0.9'`；新 `{ actors: [...], spaces: {...} }` 原样；`writeUsers`/`ensureUsers` 幂等（第二次不写文件）。
- `resolveActor(workDir, actorId)` → `{ actor, role, known, spaces: { '<sid>': { admin?:bool, member?:bool, business?:bool } } }`；未知 actor 在 `demo` 下视为本机维护者（`role=system, known=false, identity_source='header'`）以保持 v0.9 兼容；`local` 下未知 actor 直接拒（`UNKNOWN_ACTOR`）。
- `authorize(workDir, { actor, action, space = 'root', auth })` → `{ allowed, role, reason? }`，默认拒绝；抛错版本 `requireAuthorize(...)` 带 `FORBIDDEN_ROLE|FORBIDDEN_SPACE|SPACE_READ_ONLY|UNKNOWN_ACTOR`。规则：
  - `root` 空间：`system` 可写，`business` 仅查询类动作；
  - 子空间：`system` 需在 `spaces[space].admins` 或 `members`（治理写需 admins），`business` 需 `business_grants`，否则 `FORBIDDEN_SPACE`；
  - 空间 `external=true`：任何角色仅读；
  - `space_admin` 动作（`spaces.register|spaces.acl`）仅根级 `admins` 可执行。
- `authenticate(workDir, { headers, token, auth })` → `{ actor, role, identity_strength:'demo'|'local', identity_source }`：`local` 下 `x-wiki-actor` 不被信任，必须 `Authorization: Bearer` 或 `WIKI_RSI_TOKEN`；无凭证抛 `UNAUTHENTICATED`（测试断言伪造 header 被拒）。

### D6 两条闭环（`src/lib/evolution.mjs` + `src/commands/meta.mjs`）

- 链 1：`mineL1RuleCandidates(workDir, { feedback })` → 确定性候选（`l1_rule`，`schema`、`rule`、支撑数）；`validateL1Candidate(candidate, { holdout, baseline })` → `{ protocol:'offline_holdout', result:'pass'|'fail'|'insufficient_data', metrics }`；`acceptL1Candidate(workDir, { candidate, actor })` 需人类 actor（`authorize` + 记录 `decision_recorded`）→ `applyMetaBatch(workDir, { candidate, actor })`：写 `.work/meta/rules.json`、`wiki/log.md`、`kind:"meta"` 批次 + Git 提交，`beginApply/confirmApply` 包裹；`rollbackMetaBatch` 复用 `pageops.rollbackBatch` 并写 `rolled_back`。
- 链 2：`runEvolutionTick(workDir, { chain, now })`：`chain='feedback'` 走链 1；`chain='gap'` 调用既有 `detectGaps/proposeCandidates` 产出候选并写 `proposal_created/validation_completed`，不自动应用。人工 `代码`：`evolution decide --id <id> --action accept|reject --actor <id> --reason`；accept 时链 2 调 `applyWithRegressionGate`，链 1 调 `applyMetaBatch`；批次回滚写 `rolled_back`。
- `outcome`：`evolution -- outcome --id <id> --status retained|rolled_back|insufficient_data`，要求记录时刻 ≥ `applied_at + observation_window_ms`（默认 0 便于夹具，真实配置由 `evolution-config.outcome_window_ms`）。
- 夹具：`fixtures/evolution/feedback.json`（≥6 条反馈：采纳/驳回/修改 + 依据 + 空间）与 `fixtures/evolution/holdout.json`（冻结留出集，含 checksum 字段）。

### D7 调度顶层键（`src/lib/schedule-defaults.mjs` / `src/lib/schedule.mjs` / `src/lib/scheduler.mjs`）

- `evolution_tick`：`{ enabled:false, interval_minutes: 60, chain:'feedback' }`；`intel_watch`：`{ enabled:false, interval_minutes: 360, offline:true }`（A1 只校验不执行）。
- `schedule.json` 缺键时 `loadSchedule` 用默认补齐但**不写回**（保持 v0.9 文件字节不变）；非法值进 `validateSchedule` 错误列表；`mode` 与 `jobs[]` 语义不变。
- 执行：`scheduler` 仅在 `enabled=true` 且 `evolution.mode != off` 时跑 tick，先取 `state/evolution.lock`，同 tick 并发第二个进程跳过并记 `skipped_locked`。

### D8 G3 决策窗口修复

- `applyDecisionAction` 的 `approve`：若条目对应 gap（无候选）→ 生成 `approved` 候选（`reason_code='decision_approved'`）写入 `state/candidates.json` 与 `staging/`，写 `decision_recorded`；若条目已对应候选且 `pending` → 置 `approved` 供 `apply` 消费。重复 approve 幂等（同 candidate_id）。

## Risks / Trade-offs

- **兼容性风险**：`users.json` 新 schema 改动面广（`serve`、`material-request`、`scan`、`policy` 均读 `readUsers`）。缓解：`readUsers` 归一化两套 schema，旧字段 `users/default_role` 保留输出；迁移单测 + 全量回归。
- **身份语义风险**：`demo` 未知 actor 仍按维护者处理，等于保留“声明身份”，但写入审计带 `identity_source=header`、`identity_strength=demo`；真正安全边界在 `local` 与空间 ACL，且 `demo` 被三条件锁死。
- **账本膨胀**：只告警不裁剪（`max_ledger_events=200000`），后续独立 change 处理归档。
- **replay 等价性**：只比较确定性字段，避免时间戳/提交哈希造成假失败；`--explain` 输出白名单，测试固定白名单。

## Migration Plan

1. 先落账本模块与单测（纯新增文件，零回归面）。
2. 再落 auth 模块与 `users.json` 归一化，跑既有 120 测试；旧工作区自动 `migrated_from='v0.9'`。
3. 接 `serve`：`--check-auth` 与 mode fail-closed；默认 `demo` + 单库时行为不变。
4. 接闭环与命令（`evolution`/`meta`/`auth`）+ `package.json` 脚本。
5. G3/G8 与调度顶层键。
6. 全量回归 + demo 基线 + `openspec validate --all --strict`。

回滚：本 change 的代码全部由开关控制，默认关闭；出现回归可 `git revert` 单批次（改动集中在新增文件 + 少量既有文件），不影响既有批次。

## Open Questions

- `local` 模式的会话建议采用无状态签名 cookie（HMAC）而非 `sessions.json`，避免新增状态文件；若需要强制登出列表再落盘。
- 链 2 的「Claim 候选」在 A1 只验证券商路径（Claim 投影由 v0.5 ingest 负责），是否需要 A1 直接生成 Claim 候选，待实现后按代码量决定；默认先页面候选 + Claim 引用，Claim 编辑候选留给 A2。
