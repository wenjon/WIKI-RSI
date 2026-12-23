# 阶段 A2：真实基线、双轨评测与智能成长最小版

## Why

A1 已完成进化账本、双链闭环与 fail-closed 认证，但所有验收都在合成沙箱上：没有真实工作区接入路径，没有冻结盲标缺口集与真实选型任务，评测只有一套沙箱指标；知识库「更聪明」也只有设计表，没有可复算的能力问题库、知识健康诊断与自测。结果是：

- 进化引擎可以改规则、改页面，却无法回答「这次变化让真实任务变好了吗」；指标只对沙箱成立。
- 没有盲标与留出隔离，补料/扫描发现的问题与人工先标注的真值无法分开度量，容易自证。
- AI 知识包（对外交付物）只停留在设计里，没有 manifest/checksum/stale/disputed/ACL 过滤，也没有可复现重建。
- 知识健康、知识债、下一最佳问题、自测与记分卡都没有确定性实现，「更聪明」不可验证。

本 change 是 v1.0 阶段 A2：只做**真实基线接入、双轨评测、AI 知识包与智能成长最小版**，不进入目录模式、聚合视图、使用事件运营大盘与外生情报（B/C/D）。所有派生结果只读、可复算、可校验，不写 Claim 事实账本、不自动调参。

## What Changes

### 1. 双轨评测与真实工作区（`smartness-and-eval`）

- 新增 `src/lib/eval-workspace.mjs`：`resolveEvalWorkspace(baseWorkDir,{workspace})` 解析 `sandbox|real|<path>`，返回目标工作区、轨道、存在性与降级原因；`evaluateWorkspace` 产出统一报告。
- 新增 `src/lib/gap-labels.mjs`：冻结盲标缺口集 schema、canonical checksum、`freezeGapLabels`、`loadGapLabels`（checksum 不符即失败）、`scoreGapLabels`（P/R/FPR、按 train/holdout、正/负样本、样本不足返回 `insufficient_data`）。
- 新增 `src/lib/selection-tasks.mjs`：真实选型任务 schema、checksum、证据存在率与缺失项、专家结论一致性（只有提供系统输出时才计算，否则 `insufficient_data`）。
- 扩展 `src/commands/eval.mjs`：保留默认沙箱行为不变；新增 `--workspace sandbox|real|<path>`、`--report`、`--json`、`--freeze-labels`、`--labels <path>`；报告写 `eval/reports/<sandbox|real>/latest.json` + `latest.md`，沙箱与真实严格分开。
- 降级阶梯（报告里必须显式给出）：`L0` 真实语料 + 冻结盲标 + 选型任务；`L1` 真实语料 + 冻结盲标；`L2` 真实语料仅查询评测；`L3` 真实语料未接入（`status=pending_validation`，不得伪造指标）。

### 2. AI 知识包与可安装包（`knowledge-delivery`）

- 新增 `src/lib/knowledge-pack.mjs`：从 Claim 账本、页面、术语表确定性导出 AI 知识包（`claims.jsonl`/`pages.jsonl`/`glossary.json`/`links.json`/`manifest.json`），带 schema 版本、pack checksum、每文件 sha256 与字节数、来源 commit/claims 版本、`stale/disputed` 标记、ACL 过滤与失效标记。
- 新增 `src/commands/export.mjs`：`npm run export -- knowledge-pack [--verify] [--space root] [--json]`；重建幂等，`--verify` 重算 checksum 并检出漂移。
- 知识包只读派生：不改 `wiki/`、`claims/`、`raw/`，不生成 Git 批次，不进引文；包内条目保留 `evidence_refs` 与 `source_digest`。

### 3. 智能成长最小版（`smartness-and-eval`）

- 能力问题库：`.work/state/competency-questions.json`，字段与枚举按 §8.13；支持从现有评测查询确定性 seed、schema 校验、`checksum`、按空间/领域/split 复算覆盖矩阵（complete/partial/missing）。
- 知识健康与知识债：`src/lib/health.mjs` 输出 `views/smartness/health.json`，覆盖未覆盖 CQ、单来源 Claim、矛盾、过时、孤立页、重复 Claim、术语冲突、超限页面、坏链接；每条带 `issue_id/severity/evidence_refs/suggested_action/related_cq`，按「影响面 × 紧急性 ÷ 修复成本」排序；系统降级单独成类，不混入知识缺口。
- 主动提问：`src/lib/question-backlog.mjs` 输出 `views/smartness/question-backlog.json`，确定性打分 `priority = impact × uncertainty × reuse ÷ cost`，去重签名、配额、冷却、过期、忽略原因。
- 自测：`src/lib/quiz.mjs` 从 CQ + 抽样 Claim/页面生成遮蔽来源的自测题（公开题不泄露证据 locator，答案是私有 checksum），跑题库按「覆盖缺失 / 检索失败 / 合成失败 / 评分器错误」分类，不写回 Claim、不作为唯一验收。
- 记分卡：`src/lib/scorecard.mjs` 输出 `views/smartness/scorecard.json`，分维度给出指标、样本量、状态（`complete|insufficient_data`）与来源，不输出单一综合分；`insufficient_data` 明确标注。
- 术语索引：`src/lib/terms.mjs` 从 glossary + Claim 派生确定性别名/缩写/冲突索引到 `views/smartness/terms.json`，随 `ingest` 与 `smartness diagnose` 重建；关系与索引是派生元数据，不写入 Claim、不进引文。
- 新增 `src/commands/smartness.mjs`：`diagnose|quiz|report [--space] [--json]`，只读诊断，不自动改库（修复仍走候选 → 门禁 → 审核）。

## 明确不做（本阶段边界）

- 不做目录模式、空间树、聚合视图、多空间 Git 边界（阶段 B/C）。
- 不做使用事件埋点、运营大盘、外生情报抓取（阶段 B/D）。
- 不做 HTTP 只读端点（`/api/eval/report`、`/api/smartness/*`）；与运营大盘同批在阶段 B 落地。
- 不做真实语料自带：仓库不携带用户真实知识库；真实轨道以 `--workspace <path>` 或 `.work/real` 接入，未接入时报告显式 L3。
- 不做 LLM 调参、自动训练、自动改评估集；自测只作诊断与回归。

## Impact

- 新增库：`eval-workspace / gap-labels / selection-tasks / knowledge-pack / competency / health / question-backlog / quiz / scorecard / terms`。
- 修改：`src/commands/eval.mjs`（默认行为不变）、`src/commands/ingest.mjs`（ingest 后重建术语索引，失败不阻塞摄入）、`package.json`（`export`、`smartness` 脚本与测试登记）、README、v1.0 文档 §15/§16 A2 状态。
- 新增测试：`tests/a2-eval-track.test.mjs`、`tests/knowledge-pack.test.mjs`、`tests/smartness.test.mjs`；既有 155 条不得回退。
- 默认零额外文件：不执行新命令时不产生 `eval/reports/real/`、`views/smartness/`、`views/knowledge-pack/`。
