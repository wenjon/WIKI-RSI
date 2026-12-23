# 阶段 B 设计：目录模式与使用事件

## D0 批次与验收边界

- **B1**：D1–D7 与 T1–T6 任务组；验收 = 默认零额外文件、directory 契约审计可复现、事件夹具回放一致、大盘指标带定义版本。
- **B2**：T7–T9（L2/L3 模板、业务成品、影子 A/B）；B1 全绿后才开工，不阻塞 B1 提交。
- 每个任务组独立提交，提交说明包含验收命令与结果；文档与代码同一提交更新状态。

## D1 模式解析（默认 single，显式生效）

- `spaces.mode` 读取顺序：`.work/state/spaces.json` 的 `mode` → 策略包同名键 → 缺省 `single`。
- 合法值 `single | directory | aggregated | full`；`auto` **不是生效值**，仅供 `spaces advise` 推荐。
- 不静默改配置：`advise` 只输出推荐 + 理由，`status` 输出生效模式与预算；切换必须人工编辑配置或走策略提案。
- `single` 下不得创建 `state/spaces.json`（除非显式 `spaces init`），不得创建 `views/spaces/`、`views/usage/`、`views/ops/`；查询路径与 v0.9 字节等价。
- `directory` 下允许读取子空间、现场生成摘要，**不写缓存视图**；`aggregated/full` 不在 B1 实现，配置为这两值时报 `SPACE_MODE_UNSUPPORTED`（显式降级，不假装支持）。

## D2 空间配置 schema

```json
{
  "version": 1,
  "mode": "directory",
  "external_roots": ["../shared"],
  "spaces": {
    "thermal": { "path": "spaces/thermal", "kind": "owned", "priority": 500, "sync_policy": "on_demand", "enabled": true },
    "battery-ext": { "path": "../../shared/battery", "kind": "external", "priority": 300, "sync_policy": "daily", "enabled": true, "commit": "...", "source_digest": "...", "degraded": false }
  }
}
```

- `kind` 缺省 `owned`，路径解析后必须位于工作区 `.work/spaces/` 内；`external` 必须落 `external_roots` 内，realpath 防环。
- 外部挂载缺少 `commit`/`source_digest` → `SPACE_EXTERNAL_UNHEALTHY`；`degraded=true` 的空间在查询与聚合里显式标 `external_degraded`，不静默使用。
- 未知 `sync_policy`、kind 与路径不一致 → `SPACE_ATTRIBUTE_INVALID`。

## D3 导航契约与审计

- 唯一契约载体是 `wiki/index.md` 的 `<!-- spaces:begin -->…<!-- spaces:end -->` 区块（G1 已修复生成器原样回填，D3 只读取与校验）。
- 审计只读：`spaces audit` 从文件系统真相与契约双向比对，错误退出码 1，绝不写文件；每个问题带 `code`、`path`、`message`、`fix`（可直接粘贴的行）。
- 错误码 B1 实现：`SPACE_BARE_INDEX`、`SPACE_INVALID_ENTRY`、`SPACE_PATH_ESCAPE`、`SPACE_DUPLICATE_ENTRY`、`SPACE_STALE_ENTRY`、`SPACE_MISSING_ENTRY`、`SPACE_CROSS_BOUNDARY`、`SPACE_UNREGISTERED_MOUNT`、`SPACE_ATTRIBUTE_INVALID`、`SPACE_CYCLE_OR_ALIAS`、`SPACE_EXTERNAL_UNHEALTHY`、`SPACE_UNREADABLE`、`SPACE_TOO_SMALL`；`SPACE_FILE_OVER_CAP` 在 B1 只校验 `index.md`/`log.md` 两个上限，其余留给 C。
- 条目规则：只列直接子空间且穷尽；目标必须是子空间 `wiki/index.md`；相对路径、percent-encode；拒绝绝对路径、scheme、原始 `#`；owned 子空间链接不得含 `..`；external 链接 `..` 解析后必须仍在声明根内。
- 路径锚点固定为根空间目录；边界判定统一走 `boundarySpace()`（B1 只实现 owned/external 两类，不实现 submodule/symlink 的自动信任域，遇到即 `SPACE_UNREADABLE` 并给说明）。
- 修复：`spaces repair` 只生成**受管区块差异候选**（复用 `buildCandidate` 白名单），经门禁/审核/批次/回滚；审计本身永不写。

## D4 目录递归查询（不落盘）

- `query()` 增加可选 `spaces` 上下文：`single` 完全走旧路径；`directory` 先查根，再按预算 best-first 下钻直接子空间。
- 预算：`max_depth`（默认 4，B1 directory 实际最多 1 层）、`max_nodes_per_query`（40）、`score_decay`（0.85）、`child_min_score`（0.15）、`local_min_hits`（2）、`local_sufficient_score`（0.35）。
- 每个子空间用现场确定性摘要（标题 + 页/Claim 计数 + 状态分布 + 关键条目），不读/不写 `views/spaces/`；摘要只用于路由，不进入引文。
- 下钻结果必须标 `space_id` 与路由 trace 摘要（节点、截断、stop_reason）；外部空间默认不进入（`allow_external_query=false`），显式开启才进入并附 `external_degraded` 标记。
- 预算截断属于可观测性问题，写入事件 `fallback_reason`，不误报为知识缺口。

## D5 根投影与扫描扇出

- 根决策窗口/门户读取：根账本 + 各空间只读投影（`items` 合并时按前缀去重：`c:<candidate_id>`、`g:<gap_id>`、`xc:<hash>`、`m:<request_id>`），任一空间不可读 → `partial=true` 并列出缺失空间。
- `spaces scan --all`：串行遍历启用空间，逐空间获取自己的 `state/scan.lock`，并额外持有根 `state/spaces.scan.lock`；锁被占则跳过并记 `skipped_locked`，不中断其余；预算取根级与单空间预算的较小值。
- 根 `full_scan` 语义保持“只扫根”；子空间扫描不塞进 `schedule.jobs`，独立任务承载。

## D6 使用事件

- 文件：`.work/state/usage-events.jsonl`（只追加，不重写）；配置 `.work/state/usage-config.json`；`usage.enabled=false` 时**不创建任何文件、不读取事件**。
- schema v1 公共字段：`schema_version:"1.0"`、`event_id`（`sha256(event_type + occurred_at + actor_key + payload 摘要)[0..16]`，服务端确定性生成）、`event_type`、`occurred_at`（ISO）、`space_id`、`actor_key`（哈希/脱敏）、`role`、`channel`（`portal|api|cli|agent`）、`agent_id`/`agent_version`（仅认证登记时）、`skill_pack_id`/`version`（适用时）。
- 七类事件字段严格白名单（见 proposal 第 2.5 条与 v1.0 §10.1）；未知字段拒绝写入并计数；原文/密钥/token 一律不落盘。
- `event_id` 去重：同 id 已存在则丢弃并计 `deduplicated`；按天分片不做，单文件足够 B1 规模。
- 写入失败：捕获异常、累加 `.work/state/usage-errors.json` 计数，主链路继续；关闭时错误文件也不创建。
- 回放夹具：`fixtures/usage-events/*.jsonl`（正常/降级/截断/负反馈/重复追问/重复 event_id/敏感字段），重复回放输出逐字节一致。

## D7 确定性检测器

| 信号 | 条件 | 去向 |
| --- | --- | --- |
| 覆盖缺口 | 低置信度 / `missing_material` / `wrong_answer` / 引用缺失 / 重复追问 / 任务放弃，按查询特征聚合 | `views/usage/gaps-live.json` + 合并进 `state/gaps-live.json`，后续走资料请求/扫描/候选 |
| 内容错误 | `stale_content` / `unsupported_citation` / `conflict` 且绑定 `claim_id` | 争议/更新候选（复用 `buildCandidate`），无绑定对象则归覆盖缺口 |
| 系统问题 | `fallback_reason` / 外部降级 / 预算截断 / 剪枝 | `views/usage/system.json` + 事件；**不写成知识缺口** |
| 元反馈 | 负反馈与驳回/修改原因码 | `.work/meta/feedback.jsonl`，`source:"usage"`；只作证据，不单独触发规则生效 |

- 聚类键：查询特征哈希（问题归一化 + 空间 + 路由 trace 摘要）；同一键累计 support、首次/最近时间、受控原因码分布；输出按 `support desc, key asc` 确定性排序。
- 检测器阈值写入 `usage-config.json`（`min_support` 默认 2），可显式调整；不读 LLM。
- 系统问题与知识缺口分开统计，防止把路由预算不足误报成缺资料。

## D8 最小运营大盘

- 指标（6–8 个，全部可从现有事实/事件派生，不新增事实源）：
  1. `human_active_rate`：本期至少 1 次成功查询/补料/决策的已授权业务用户 ÷ 已授权业务用户（需 `users.json`）。
  2. `agent_active_rate`：本期至少 1 次成功任务的已登记 Agent ÷ 已启用 Agent 数。
  3. `candidate_adoption_rate`：复用 G9 的 `candidate_adoption_rate`（approve÷全部候选），同值旧名兼容。
  4. `decision_adoption_rate`：复用 G9 的 `computeDecisionAdoption`（approve÷approve+modify+reject）。
  5. `deliverable_adoption_rate`：`adopted ÷ (adopted+partially_adopted+rejected)`，仅来自显式 `deliverable_feedback`。
  6. `material_completion_rate`：`linked ÷ requested`，来源 `material-requests.json`。
  7. `ungrounded_citation_rate`：`agent_step.llm_ungrounded_citation=true ÷ citation_event 总数`。
  8. `task_success_rate`：`task_outcome.success ÷ 全部 task_outcome`。
- 输出 `.work/views/ops/manifest.json`（`source_digest`、`data_cutoff`、`definition_version:"1.0.0"`、checksums、`partial`）、`adoption.json`、`quality.json`、`summary.md`；幂等重建，源变化标 `stale`。
- 每个指标必须带 `{value, numerator, denominator, definition_version, window, insufficient_data}`；分母为 0 或无数据 → `null` + `insufficient_data=true`，不显示 0。
- 最小聚合组 `ops.min_cohort=5`：组样本 <5 抑制为 `<5`；聚合维度 `period × space × role × channel`；`business` 只看授权空间，`space_admin` 看空间，`system` 看全局；不做个人排行榜。
- 防刷：`event_id` 去重、人类/Agent 分列、采纳率与质量/安全并排；不提供单一综合分。
- API `GET /api/dashboard?period=7d[&space=<id>]` 只读，遵守 ACL；无 `views/ops/` 时返回 `built:false`，不即时重算写盘。

## D9 演示开关与零文件

- `npm run demo:profile` 写 `.work/state/demo-profile.json`（`{profile:"demo"|"judge", spaces:{mode:"directory"}, usage:{enabled:true}, evolution:{mode:"assist"}}`），并显式调用 `spaces init` 建夹具子空间；不修改 `fixtures/sandbox` 与默认 demo 基线。
- 默认 demo 仍 `single + usage=false + evolution=off`：`ensureWork` 后 `.work` 文件清单与 v0.9 一致；`usage-events`、`views/ops`、`views/usage`、`spaces.json` 都不创建。
- judge profile 用固定夹具与固定种子，事件时间戳由 `occurred_at` 显式注入，保证回放逐字节一致。

## D10 失败与兼容

- 配置坏掉：`spaces.json` JSON 解析失败 / version 不支持 → 明确错误码并拒绝 build/scan；不静默回退到 single 而丢子库。
- 区块坏掉：受管区块标记异常时 `audit` 报 `SPACE_INVALID_ENTRY`/`SPACE_BARE_INDEX`，生成器保留原文（G1 已实现），绝不静默删除。
- 权限：`spaces init/repair/build/scan` 需 `space_admin`；审计与 status 只读；大盘 API 按 ACL。
- 兼容：所有新增命令/接口只在 `directory` 或显式 `usage.enabled` 下产生行为；关闭时与 v0.9 输出一致。
