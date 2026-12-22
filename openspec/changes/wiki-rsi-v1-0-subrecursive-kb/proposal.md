# Proposal

## Why

v0.9 已把“企业知识工作流”落在代码里（多角色、全量扫描、决策窗口、资料请求、门户、联合检索），但知识库仍是**单层工作区**：一个根库、一套治理队列、一套指标，规模一旦超阈值就只能整库重写 `index.md`、整库扫描、整库评测。v1.0 要证明的不是“再维护一个知识库”，而是**知识库能自我进化并支撑多空间递归治理**：子空间可独立演进、父空间只做契约与投影、每次行为变化都有可验证的账本、可回滚的批次与可解释的评测。

现在做这件事的原因有两个：一是 v0.9 的身份、审批与自动更新仍是“声明式”的（默认 role=system、`approve` 只记录不落库、`buildIndexMarkdown` 会覆盖导航契约），不先把地基修到 fail-closed，任何“自动进化”都不可信；二是当前实现已有 19 个 CLI 脚本、几十个测试和真实 demo 基线，具备在不回退的前提下增量落地的条件。

## What Changes

- 新增**子空间契约与递归检索**：`spaces.json` 注册、`index.md` 受管区块（`<!-- spaces:begin -->…<!-- spaces:end -->`）、四级复杂度模式（`single / directory / aggregated / full`）、确定性路由与 `spaces.trace`、外部挂载健康度（`commit / source_digest / degraded`）。**BREAKING**：`buildIndexMarkdown` 由“全文重写”改为“提取—校验—回填”，`single` 模式输出必须与 v0.9 逐字节一致。
- 新增**认证地基与空间 ACL**：`auth.mode = demo | local`，`demo` 仅在“无子空间 + 仅 localhost + 无外部挂载”时可用，否则启动失败；`users.json` 根库唯一权威（`actors` + `spaces{admins,members,business_grants}`），子空间本地账号表非法；CLI 与 HTTP 走同一 `authorize(actor, action, space)`；`approve` 必须生成候选并进入审核队列。**BREAKING**：删除默认 `role=system` 兜底。
- 新增**多空间治理投影**：根决策窗口按 `space=all` 投影各空间条目（id 前缀 `c:/g:/xc:/m:`）、动作路由到目标空间、`spaces scan --all` 逐空间持锁扇出、根权威表（账号/调度/注册表）与每空间权威表（缺口/候选/锁/批次）边界。
- 新增**统一进化账本与可验证机制**：`.work/state/evolution-ledger.jsonl` + `.lock` + canonical 哈希链 + 全局 `seq` + `applied/apply_confirmed/apply_failed` 配对 + 崩溃自愈 + `verify/replay`（确定性字段一致）；`self-manifest`、`evolution.mode`、A1/A2 两条端到端链路。
- 新增**使用事件与外生情报回路**（默认关闭）：`usage-events.jsonl`、指标口径拆分（`candidate_adoption_rate` vs `decision_adoption_rate`）、白名单抓取/快照/差异/影响、`schedule.json` 顶层 `evolution_tick` / `intel_watch` 与既有 `jobs` 分离并共享锁互斥。
- 新增**交付物与导出**：三类业务产出（选型建议/演进路线/量化评估报告）、AI 知识包、可安装技能包，全部派生、带 checksum/ACL/stale、不写回 `wiki/` 与 `claims/`。
- 新增**智能成长与真实评测**：双轨评测（沙箱/真实分离）、盲标协议与 L0–L3 降级阶梯、能力问题库、知识健康与知识债、遮蔽来源自测、智能记分卡；单用户环境下的 L2/L3 用离线代理指标。
- **范围收敛**：A3 自主等级**不进入 v1.0 验收**，只交付接口、单测与审计字段；阶段 A 拆为 A1（账本+认证地基）与 A2（真实基线+智能成长最小版）；认证迁移从阶段 C 提前到 A1。
- 文档与流程：`docs/V1.0.0_SUBRECURSIVE_KB.md` 纳入 Git；清理 v0.9 change 残留（`*** End Patch` 16 处、design 状态描述、指标与权限口径）；修复 `GET /api/scan/full/checkpoint` 无角色守卫、上传不校验归属、远程 RAG/通知/二进制抽取的降级未标注。

## Capabilities

### New Capabilities

- `subrecursive-spaces`: 子空间契约、`index.md` 受管区块、目录布局、结构审计与修复、递归查询路由与剪枝、复杂度模式分级、外部挂载与降级可见。
- `space-auth`: `auth.mode` 的 fail-closed 启用条件、根 `users.json` schema 与 v0.9 迁移、session/CSRF、单一鉴权点与空间 ACL、职责分离。
- `multi-space-governance`: 跨空间冲突（N 元）与决策项 id、根决策窗口投影与动作路由、`spaces scan` 扇出与锁、根权威/空间权威数据边界、批次清单与仓库边界。
- `evolution-ledger`: 账本写入协议（锁/canonical/seq/哈希链/配对/自愈）、`verify`/`replay` 语义、`self-manifest`、自进化状态机与 A1/A2 链路、失败记忆与冷却、A3 接口范围、分层配额。
- `usage-and-intel`: 使用事件 schema 与默认关闭、指标定义版本化与口径拆分、外生情报白名单/快照/差异/影响/来源健康、`evolution_tick` 与 `intel_watch` 调度与锁互斥、外部内容不可信。
- `knowledge-delivery`: 三类业务产出、AI 知识包、可安装技能包、评估标准版本化、派生隔离与失效标记。
- `smartness-and-eval`: 双轨评测与报告分离、盲标缺口集与真实选型任务集、L0–L3 降级阶梯、能力问题库、知识健康与知识债、自测与智能记分卡。

### Modified Capabilities

无既有 spec（项目此前只有 change 内 specs，未沉淀主 specs）；本次全部为新增能力。

## Impact

- 代码：`src/*` 新增 `spaces` / `auth` / `evolution` / `meta` / `usage` / `intel` / `deliverable` / `export` / `smartness` / `eval` 模块；改造 `store.mjs` / `pageops.mjs` / `ingest.mjs`（生成器受管区块）、`serve.mjs`（鉴权守卫、投影路由）、`decision-window.mjs`（approve 落库）、`users.mjs`（schema 迁移）、`schedule-defaults.mjs`（顶层键）。
- API：新增 `/api/spaces/*`、`/api/decision-window?space=all`、`/api/evolution/*`、`/api/usage/*`、`/api/intel/*`、`/api/smartness/*`、`/api/auth/login`；既有治理 API 增加可选 `space` 参数。
- 依赖：**零新增 npm 依赖**，纯 Node ESM；不外联（情报默认离线夹具）。
- 数据：新增 `.work/spaces.json`、`.work/state/{evolution-ledger.jsonl,self-manifest.json,evolution-config.json,usage-events.jsonl,intel-sources.json}`、`.work/{meta,eval,exports,evolution,intel,views/*}`；默认配置下全部惰性创建、零额外文件。
- 流程：新建本 OpenSpec change 与其 7 个规格；`docs/V1.0.0_SUBRECURSIVE_KB.md` 作为设计正文入库；修复 v0.9 文档/change 残留；不删除、不回退既有测试断言。
