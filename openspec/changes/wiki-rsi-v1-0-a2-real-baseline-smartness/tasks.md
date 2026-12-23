# 任务：阶段 A2 真实基线、AI 知识包与智能成长最小版

引用本 change 所服务的 v1.0 规格：`smartness-and-eval`（§8.12–§8.16、§9.1、§12）与 `knowledge-delivery`（§9.3、§11）。验收以本任务清单 + 测试为准；`skip_specs: true` 表示不在本 change 内重写 spec delta，规格主体在 `wiki-rsi-v1-0-subrecursive-kb`。

## 1. 双轨评测与真实工作区

- [x] 1.1 `src/lib/eval-workspace.mjs`：`resolveEvalWorkspace` 支持 `sandbox|real|<path>`，拒绝 `..`/根路径，返回 `track/target_exists/has_corpus/has_queries/has_gap_labels/has_selection_tasks/degradation_level/limitations`
- [x] 1.2 降级阶梯 L0–L3 判定：无语料=L3 `pending_validation`；有语料+查询=L2；+冻结盲标=L1；+选型任务=L0
- [x] 1.3 `evaluateWorkspace`：sandbox 复用既有查询评测与 `reports/final.json`，真实轨道独立评测；报告字段按 design D1；`checksum` 排除 `generated_at/source_digest`
- [x] 1.4 `writeEvalReport` 写 `eval/reports/<track>/latest.json` + 时间戳副本 + `latest.md`；原子写；沙箱与真实目录严格分离
- [x] 1.5 改 `src/commands/eval.mjs`：默认行为与输出不变；新增 `--workspace/--report/--json`；`--freeze-labels --labels <file>` 冻结盲标
- [x] 1.6 `src/lib/gap-labels.mjs`：冻结 schema/checksum、`freezeGapLabels`、`loadGapLabels`（篡改/非法即失败）、`scoreGapLabels`（P/R/FPR、train/holdout、正负样本、<5 返回 `insufficient_data`）
- [x] 1.7 `src/lib/selection-tasks.mjs`：schema/checksum/冻结、证据引用 `page:`/`claim:` 校验、证据存在率与缺失项、无系统输出时专家一致率 `insufficient_data`
- [x] 1.8 `tests/a2-eval-track.test.mjs`：L3 不伪造指标、L2/L1/L0 判定、盲标不足、篡改失败、轨道报告分离、CLI `--workspace` 输出

## 2. AI 知识包

- [x] 2.1 `src/lib/knowledge-pack.mjs`：`buildKnowledgePack` 按 D4 白名单字段导出 claims/pages/glossary/links，`stale/disputed` 标记、ACL、来源 digest
- [x] 2.2 `exportKnowledgePack` 写 `views/knowledge-pack/current/`（jsonl + manifest），manifest 含每文件 sha256/bytes 与 pack checksum；重建幂等
- [x] 2.3 `verifyKnowledgePack`：缺失/篡改/多余文件/HEAD 漂移问题码；`--verify` 不改写
- [x] 2.4 非 root 空间无授权时显式失败 `FORBIDDEN_SPACE`，不得静默导出空包
- [x] 2.5 `src/commands/export.mjs` + package.json `export` 脚本：`knowledge-pack [--verify] [--space] [--json]`
- [x] 2.6 `tests/knowledge-pack.test.mjs`：条目完整性、stale/disputed、幂等、篡改检出、漂移告警、非 root 拒绝、默认零文件

## 3. 能力问题库与知识健康

- [x] 3.1 `src/lib/competency.mjs`：schema/枚举校验、版本与 checksum、`writeCompetencyQuestions`、从评测查询 seed
- [x] 3.2 `coverageMatrix`：解析 `page:/claim:/entity:` 证据，complete/partial/missing，写 `views/smartness/competency.json`；空集 `insufficient_data`
- [x] 3.3 `src/lib/health.mjs`：九类缺陷（uncovered_cq/single_source_claim/disputed/stale/orphan_page/duplicate_claim/term_conflict/oversized_page/broken_link）+ 知识债排序 + 系统降级分离
- [x] 3.4 `src/lib/question-backlog.mjs`：确定性打分、去重签名、配额、冷却/过期、忽略状态；写 `views/smartness/question-backlog.json`
- [x] 3.5 `src/lib/terms.mjs`：glossary + Claim + 页面别名生成术语索引，冲突检测，写 `views/smartness/terms.json`
- [x] 3.6 `src/commands/ingest.mjs` 在 ingest 成功后重建术语索引，失败只告警不阻塞
- [x] 3.7 `tests/smartness.test.mjs`（上半）：CQ schema/覆盖矩阵、九类缺陷至少覆盖 6 类预埋缺陷、债排序、系统降级不进缺口、待办去重配额冷却、术语冲突、ingest 挂钩

## 4. 自测、记分卡与 CLI

- [x] 4.1 `src/lib/quiz.mjs`：从 CQ/Claim/页面生成遮蔽来源自测题，公开题不含证据 locator，答案文件 checksum
- [x] 4.2 `runQuiz`：走现有 query 检索，按 `coverage_missing/retrieval_failure/synthesis_failure/scorer_error` 分类，写 `views/smartness/quiz-report.json`，不写回 Claim
- [x] 4.3 `src/lib/scorecard.mjs`：六维度指标、样本量、`complete|insufficient_data`、来源与 limitations，不输出综合分
- [x] 4.4 `src/commands/smartness.mjs` + package.json `smartness` 脚本：`diagnose|quiz|report [--space] [--json] [--work]`
- [x] 4.5 `tests/smartness.test.mjs`（下半）：自测遮蔽/分类、记分卡 insufficient_data、CLI 三个子命令、默认零文件

## 5. 回归、文档与验收

- [x] 5.1 README 增补真实轨道命令、知识包导出/校验、`smartness` 子命令与 A2 状态说明
- [x] 5.2 更新 `docs/V1.0.0_SUBRECURSIVE_KB.md` §15 A2 实施状态、§16 G9 修复登记（`adoption_rate` 拆分若涉及本阶段，需明示未做项）
- [x] 5.3 `npm test` 全绿 191/191（既有 155 条不回退 + a2-eval-track 14 + knowledge-pack 10 + smartness 12）；`npm run demo` 基线（16 页 / 22/24 / 2 pending）不变
- [x] 5.4 `openspec validate --all --strict` 12/12 通过；A2 tasks 勾选并在 v1.0 tasks 4.2 回填
- [x] 5.4 `openspec validate --all --strict` 通过；A2 tasks 勾选并在 v1.0 tasks 4.2 回填
- [x] 5.5 默认零额外文件核对：不跑新命令时无 `views/smartness/`、`views/knowledge-pack/`、`eval/reports/real/`（测试断言）
