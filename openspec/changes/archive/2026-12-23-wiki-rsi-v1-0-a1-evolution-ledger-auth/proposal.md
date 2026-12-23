# 阶段 A1：进化账本与认证地基

## Why

v1.0 的自我进化能力建立在两个地基假设上：**每一分变化都可审计、可回放**，以及**每一次授权都来自可验证的身份**。v0.9 两者都不成立：

- `wiki/index.md` 之外没有任何统一账本，自进化计划里“信号 → 候选 → 验证 → 决策 → 应用 → 回滚 → 效果回收”的每一步都散落在 `state/events.jsonl`、`batches/`、`policy-events.jsonl` 里，既没有全局顺序，也没有哈希链，无法回答“这条规则是谁、凭什么、在哪个批次生效的”。
- 默认角色是 `system`，`x-wiki-actor` 只是声明字符串，没有 `auth.mode` 的启用条件，也没有空间 ACL。§7.5/§8.10 的“人类显式授权 A3”在可伪造身份上无法成立。
- G3（决策窗口 `approve` 只写审计、不生成候选）与 G8（checkpoint / 资料请求归属守卫缺失）让“裁决 → 候选 → 应用”链与 ACL 都无法闭环。

本 change 是 v1.0 七项能力中 `evolution-ledger` 与 `space-auth` 的**第一段实现**，只做地基与最小可验证闭环，不进入目录投影、聚合视图、真实评测与运营大盘（那些属于 A2/B/C）。

## What Changes

### 1. 进化账本与自我清单（`evolution-ledger`）

- 新增 `.work/state/evolution-ledger.jsonl`：只追加、全局单调 `seq`、`prev_hash / event_hash` 哈希链、文件锁 + TTL 过期接管，锁内完成“读尾 → 算 seq → 算 hash → 追加 → fsync”。
- 新增写入协议：`applied` 先于生效写入（带 `batch_id` 占位 commit），生效后补 `apply_confirmed`，失败补 `apply_failed` 并回滚；账本不可写时**禁止自动应用**（fail-closed，`ledger_unwritable`）。
- 新增崩溃恢复 `reconcile`：有 `applied` 无配对时按批次实际状态补 `apply_confirmed`（`recovered=true`）或 `apply_failed`。
- 新增 `.work/state/self-manifest.json`：仅登记可进化对象的 `kind/id/space_id/version/digest/owner/autonomy_level/last_evolution_id/rollback_ref`。
- 新增 `evolution verify`：校验哈希链、`seq` 连续性、`applied` 配对、批次引用是否存在、`A3` 是否越权、manifest 与账本是否一致。
- 新增 `evolution replay`：从账本重建记录、manifest 与确定性记分卡字段，输出 `replay_equal` 与首个不一致路径；非确定性字段白名单固定为 `at / event_id / actor_name / commit / error / duration_ms`，`--explain` 输出。
- 新增 `.work/state/evolution-config.json`：`mode = off | observe | assist | governed_auto`，默认 `off` 且**不生成任何文件**；`paused` 杀开关；A3 grant 存 `state/evolution-grants.json`，无有效 grant 时返回 `a3_not_granted`。

### 2. 认证地基与账号表（`space-auth`）

- 新增 `src/lib/auth.mjs`：`auth.mode`（默认 `demo`）+ fail-closed 启用条件（`demo` 仅当“无子空间 + 仅监听 localhost + 无外部挂载”三者同时成立），否则启动/命令失败；`local` 要求 `users.json` 含 `scrypt` 哈希与 session secret，`serve` 提供登录与 CSRF，CLI 从 `WIKI_RSI_TOKEN` 读取。
- 根 `users.json` schema 扩展为 `{ version, actors, spaces: { <space_id>: { admins, members, business_grants } }, migrated_from? }`，读取 v0.9 扁平 `users` 时按“全部 actor 对根空间有 system 权限、无子空间权限”补齐并记 `migrated_from: "v0.9"`；迁移幂等；子空间本地 `users.json` 判非法（`SPACE_ACL_LOCAL_TABLE`）并忽略。
- 新增单一鉴权点 `authorize(actor, action, space)`：默认拒绝；`business` 仅能查询与补料至授权空间，`system` 治理写权限也限定到被授权空间；`external` 空间只读；创建/注册空间与 ACL 变更需根级 `space_admin`；CLI 与 HTTP 共用，未知 actor 的写操作被拒。
- `GET /api/whoami` 增加 `identity_strength=demo|local`；`serve --check-auth` 与 `npm run auth -- check` 作为部署/CI 的 fail-closed 入口。

### 3. 两条最小闭环（允许夹具）

- 链 1 `feedback → L1 rule`：`fixtures/evolution/feedback.json` 的审核反馈 → 确定性挖掘 `l1_rule` 候选 → 冻结留出集离线回放（修改率降、误拦率不升、`safety_violations=0`）→ 人工接受 → `kind:"meta"` 批次应用（Git 提交 + `wiki/log.md`）→ 回滚可用 → `outcome` 到期审判 `retained/rolled_back`。
- 链 2 `gap → page/claim candidate`：复用既有 `detect → propose → gate → apply` 管线生成页面/Claim 候选并应用，全程写账本事件；批次回滚同步写 `rolled_back` 事件并更新 manifest。
- 两条链都必须经过账本写入协议；`evolution.mode=off` 时 `evolution tick` 拒绝执行且零额外文件。

### 4. 调度顶层键与遗留修复

- `schedule.json` 新增两个**独立于 `jobs[]` 的顶层任务** `evolution_tick`（默认 `enabled=false`，间隔执行一次 tick，只生成候选不自动应用）与 `intel_watch`（默认 `enabled=false`，A1 仅保留占位与校验，不实现抓取）；`mode` 语义与既有 `jobs[]` 不变；根锁 `state/evolution.lock` 防并发。
- **G3 修复**：决策窗口 `approve` 不再“只写审计”，必须生成候选并进入审核队列（`status=approved` 或 `pending` 按风险），账本写 `decision_recorded`。
- **G8 复核**：checkpoint 角色守卫、资料请求 owner 归属、上传归属校验已在上一提交完成，本 change 补 `material-request.create` 走 `authorize` 的空间 ACL 路径并加回归。

## Capabilities

> 本 change 声明 `skip_specs: true`：`evolution-ledger` 与 `space-auth` 的规格已在 `wiki-rsi-v1-0-subrecursive-kb` 中定义（`specs/evolution-ledger/spec.md`、`specs/space-auth/spec.md`）。本 change 只实现 A1 子集并以 tasks + 测试作为验收，不再复制规格，避免同一能力在两个 change 中重复 ADDED 造成归档冲突。

### New Capabilities（承接 v1.0 change）

- `evolution-ledger`（A1 子集：账本协议、verify/replay、manifest、config、A3 grant）
- `space-auth`（A1 子集：auth.mode、根 users.json schema 与迁移、authorize、CLI/HTTP 单一鉴权点）

### Modified Capabilities

- 无。既有 `decision-window` / `enterprise-roles` / `schedule` 的行为变化以本 change 的 design 与 tasks 记录（G3 修复、`material-request.create` 授权路径、调度两个顶层键），不新增 delta 规格。

## Impact

- **代码**：新增 `src/lib/evolution-ledger.mjs`、`src/lib/evolution.mjs`、`src/lib/auth.mjs`、`src/commands/evolution.mjs`、`src/commands/auth.mjs`、`src/commands/meta.mjs`（A1 最小）；修改 `src/lib/users.mjs`、`src/lib/users-defaults.mjs`、`src/lib/state.mjs`、`src/lib/schedule-defaults.mjs`、`src/lib/schedule.mjs`、`src/lib/scheduler.mjs`、`src/lib/decision-window.mjs`、`src/lib/material-request.mjs`、`src/commands/serve.mjs`、`package.json`。
- **数据**：新增路径仅在 `evolution.mode != off` 或 `auth.mode=local` 时创建；默认配置（`off` + `demo`）与 v0.9 行为逐字节一致，零额外文件。
- **测试**：新增 `tests/evolution-ledger.test.mjs`、`tests/auth.test.mjs`、`tests/evolution-loop.test.mjs`；既有 120 测试保持全绿；`npm run demo` 基线（16 页 / 22/24 / 2 条 pending）不变。
- **文档**：A1 完成后更新 `docs/V1.0.0_SUBRECURSIVE_KB.md` §15/§16 状态标注与 README（说明 `evolution` / `auth` 命令已可用，其余 v1.0 命令仍待实现）。
