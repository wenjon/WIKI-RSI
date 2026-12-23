# 阶段 B：目录模式、使用事件与最小运营大盘

## 背景

v1.0 的 A1（认证/决策链）与 A2（真实基线/知识包/智能成长）已交付并推送。阶段 B 在 v1.0 设计文档 §15 与 §16 G1/G9 前置修复完成后启动，目标是把单库工作区扩展为**可审计的目录式多空间**，同时把真实使用过程接成**只追加、默认关闭**的事件流，先交付 6–8 个可解释的运营指标。

本 change 按 B1/B2 两批执行，**同一 change 内分批勾任务**：

- **B1（本 change 主体）**：`directory` 模式（契约解析、只读审计、按需递归查询）、根投影与 `spaces scan --all` 扇出、`usage-events` 可选埋点与确定性检测器、最小运营大盘（6–8 指标 + 定义版本 + 最小聚合 + ACL）。
- **B2（同 change 后续任务组）**：L2/L3 模板各 1–2 个、影子/A-B 预登记、三类业务成品派生视图与技能包末段。B1 验收通过后才开工。

G1（`index.md` 受管区块被全文重写覆盖）与 G9（候选/决策两个采纳率混算）已作为阶段 B 前置提交修复，本 change 直接复用，不再重复实现。

## 变更内容

1. **空间配置与模式**：新增 `.work/state/spaces.json` 读写与校验；`spaces.mode` 显式解析（`single`/`directory`/`aggregated`/`full`），`auto` 只用于推荐不自动切换；默认无子空间时保持 `single` 与 v0.9 完全一致。
2. **契约与只读审计**：`spaces status / advise / audit / verify / repair` 的 B1 子集；审计只读、确定性、带精确修复行；修复只生成候选，走既有门禁与批次回滚。
3. **目录递归查询**：`directory` 模式下按需现场生成子空间摘要做有界 best-first 下钻，不写 `.work/views/spaces/`、不开成本折叠；`single` 查询路径字节与行为不变。
4. **根投影与扫描扇出**：决策窗口/门户从根账本 + 各空间只读投影读取（`partial=true` 显式缺失空间）；`spaces scan --all` 逐空间串行、各自 `scan.lock`，根级锁防并发。
5. **使用事件**：`.work/state/usage-events.jsonl` 只追加，`usage.enabled` 默认 `false`；7 类事件（query_result/answer_feedback/citation_event/agent_step/task_outcome/deliverable_feedback/skill_event）；字段白名单、脱敏、`event_id` 去重、写入失败不影响主链路。
6. **确定性检测器**：覆盖缺口、内容错误、系统问题分流；写入 `gaps-live.json`/候选/元反馈的证据，不直接建 Claim；提供本地回放夹具，重复回放结果一致。
7. **最小运营大盘**：`.work/views/ops/` 的 `manifest.json` + `adoption.json` + `quality.json` + `summary.md`，6–8 个指标，全部带 `definition_version`、分子/分母、窗口、最小聚合组 `ops.min_cohort=5` 与缺失数据语义；`GET /api/dashboard` 只读投影，遵守空间 ACL。
8. **演示开关**：`npm run demo:profile` 写入显式 demo/judge 配置，不改变默认基线与既有 14 页 demo。

## 范围边界（明确不做）

- 不落 `aggregated/full` 的 `views/spaces/` 物化视图，不做成本模型折叠，不实现跨库冲突 N 元裁决（C 阶段）。
- 不做外生情报（intel）抓取与闭环（C/D 阶段）。
- 不把使用事件变成事实账本，不进入 `wiki/`、`claims/` 或引文；不做个人排行榜，不做单一综合分。
- 不自动切换 `spaces.mode`；不自动创建子空间；`ensureWork` 行为不变。
- 不改 v0.1–v0.9 既有命令默认语义；新增命令在未显式启用时零额外文件。
- B2 的 L2/L3 模板、业务成品、影子 A/B 不在本轮实现，任务保留在本 change 后段。

## 影响

- **接口**：新增 `npm run spaces`、`npm run usage`、`npm run demo:profile` 与只读 `GET /api/spaces/status|audit`、`GET /api/dashboard`；仅 `directory` 或 `usage.enabled=true` 时可用。
- **数据**：`state/spaces.json`、`state/usage-config.json`、`state/usage-events.jsonl`、`views/usage/`、`views/ops/` 均默认不创建；`.work` 被 gitignore，不污染仓库。
- **兼容**：默认 `single` + `usage.enabled=false` + `evolution.mode=off` 下测试与 demo 输出不变；`wiki/index.md` 在 `single` 且无子库时字节不变。
- **权限**：`spaces.*` 管理命令走 `space_admin`，大盘按 `period × space × role` 聚合，小样本抑制，不暴露个人标识。
- **验证**：全量 `npm test`、`npm run demo` 基线不变、`openspec validate --all --strict`；新增测试覆盖目录契约、事件去重与脱敏、检测器回放、大盘定义版本与 ACL。
