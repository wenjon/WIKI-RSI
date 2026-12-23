# A1 任务清单

> 规格引用：`wiki-rsi-v1-0-subrecursive-kb` 的 `evolution-ledger`、`space-auth`。本 change `skip_specs: true`，验收以任务 + 测试为准。

## 1. 规格与登记

- [x] 1.1 建立 A1 change 并在 proposal 声明 `skip_specs` 与规格归属，验证：`openspec validate wiki-rsi-v1-0-a1-evolution-ledger-auth --strict` 通过

## 2. 认证与账号表

- [x] 2.1 `src/lib/users.mjs`：支持 `{actors, spaces}` 新 schema，v0.9 扁平 `users` 归一化并记 `migrated_from='v0.9'`，迁移幂等，验证：旧/新 users.json 各单测、二次调用不写文件
- [x] 2.2 `src/lib/auth.mjs`：`readAuthConfig/evaluateAuthPosture/assertAuthConfig`，`demo` 三条件 fail-closed、`local` 缺 scrypt 哈希/session secret 报 `AUTH_CONFIG_INVALID`
- [x] 2.3 `src/lib/auth.mjs`：`authorize/requireAuthorize` 空间 ACL 默认拒绝（root/子空间/business_grants/external 只读/space_admin），验证：越权组合单测
- [x] 2.4 `src/lib/auth.mjs`：`authenticate` —— `local` 不信任 `x-wiki-actor`，伪造 header 被拒（`UNAUTHENTICATED`）；`demo` 记 `identity_strength=demo|identity_source=header`
- [x] 2.5 `src/commands/auth.mjs`：`npm run auth -- check [--mode demo|local]`，未配置即失败（exit 1）并输出 `violations`
- [x] 2.6 `src/commands/serve.mjs`：启动接入 `assertAuthConfig`；`serve --check-auth`；`GET /api/whoami` 增加 `identity_strength`；`local` 登录 + CSRF 最小实现
- [x] 2.7 `src/commands/material-request` 路径改走 `authorize` 的 `space` 参数（G8 复核），验证：business 跨空间补料被拒、root 空间不受影响

## 3. 进化账本

- [x] 3.1 `src/lib/evolution-ledger.mjs`：`canonicalStringify`、`event_hash`、全局 `seq`、`prev_hash` 创世 `null`，验证：固定事件哈希快照单测
- [x] 3.2 锁：`O_EXCL` + TTL 过期接管 + `lock_takeover` 事件；并发两进程各追加 N 条无重复/空洞
- [x] 3.3 `appendLedgerEvent` 事件校验（未知字段/非法类型/`applied` 缺 batch_id 拒绝），坏行读取不抛
- [x] 3.4 写入协议 `beginApply/confirmApply/failApply`；账本不可写抛 `LEDGER_UNWRITABLE`（fail-closed）
- [x] 3.5 `reconcileLedger` 崩溃恢复：已提交补 `apply_confirmed(recovered=true)`、未提交补 `apply_failed`，重复执行幂等
- [x] 3.6 `self-manifest` 读写与从账本重建；manifest 不一致能被 verify 发现
- [x] 3.7 `verifyLedger`：链断裂、seq 重复/空洞、applied 未配对、批次缺失、A3 越权、manifest 不一致六类问题各有单测
- [x] 3.8 `replayFromLedger`：确定性字段比较、`replay_equal` 与首个不一致路径、`NONDETERMINISTIC_FIELDS` 固定白名单
- [x] 3.9 `evolution-config` 默认 off 零文件；`paused` 杀开关；A3 `grant/revoke/check` 与 `a3_not_granted`
- [x] 3.10 `src/commands/evolution.mjs`：`status|verify|replay [--json]`、`pause|resume`、`grant|revoke`、`decide`、`outcome`，全部走账本

## 4. 两条最小闭环

- [x] 4.1 链 1 夹具 `fixtures/evolution/feedback.json` + `holdout.json`（含 checksum）：确定性挖掘 `l1_rule` 候选，留出集回放（修改率降、误拦率不升、`safety_violations=0`）
- [x] 4.2 链 1 应用：人工接受 → `kind:"meta"` 批次（`meta/rules.json` + `wiki/log.md` + Git）→ 账本 `applied/apply_confirmed` → 回滚写 `rolled_back`
- [x] 4.3 链 2：复用 `detect → propose → gate → apply`，账本写 `evolution_opened/proposal_created/validation_completed/decision_recorded`，批次回滚联动
- [x] 4.4 `evolution tick`：`evolution.mode=off` 拒绝且零文件；`governed_auto` 无 grant 返回 `a3_not_granted`；无人授权时不自动应用（`assist` 永远停在提案，`governed_auto` 仅在 A3 grant 命中时自动应用且写 `decision.mode=auto`）

## 5. 调度与遗留修复

- [x] 5.1 `schedule.json` 新增顶层 `evolution_tick`/`intel_watch` 默认 `enabled=false`；缺键补齐不写回；非法值校验失败；既有 `mode/jobs[]` 不变
- [x] 5.2 `scheduler` 仅 `enabled=true` 且 `evolution.mode != off` 时执行 tick，取 `state/evolution.lock`，并发跳过 `skipped_locked`
- [x] 5.3 **G3**：`decision-window` 的 `approve` 生成候选并进入审核队列（幂等）；验证：approve 后 `staging/<candidate_id>.json` 出现 pending 候选、决策窗口不再重复投影该缺口（用例见 `tests/v09-decision.test.mjs`「G3」条）

## 6. 回归与验收

- [x] 6.1 新增 `tests/evolution-ledger.test.mjs`、`tests/auth.test.mjs`、`tests/evolution-loop.test.mjs`，覆盖 2–4 组行为
- [x] 6.2 `npm test` 全绿 155/155（既有 120 条不回退 + auth 12 + ledger 12 + evolution-loop 10 + G3 1），`npm run demo` 基线（16 页 / 22/24 / 2 pending）不变
- [x] 6.3 `openspec validate --all --strict` 全部通过；更新 README 与 v1.0 文档 §15/§16 的 A1 状态
