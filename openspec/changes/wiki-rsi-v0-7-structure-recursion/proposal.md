# Proposal

## Why

v0.5 建立了 Claim 账本，v0.6 建立了可验证的策略层，但知识库仍缺少对自身整体结构的派生视图：领域分布、页面社区与事实综合只能靠人逐个翻页面或查账本。直接手工维护 overview/综述页会引入第二事实源，容易与页面和账本漂移，也无法审计、重建或回滚。

本变更落地“事实 → 策略 → 结构”的第三层 **v0.7 结构递归**：从 Claim 账本、页面与术语表**确定性派生**结构视图（总览、领域、社区聚类、事实综合），存放在 `.work/views/`，带 manifest 校验和与受管边界，可幂等重建、审计校验与批次回滚；不新增事实源，不写回 wiki 页面，默认不改变页面数、查询评测与 demo 指标。

## What Changes

- 新增 `src/lib/structure.mjs`：
  - `collectStructureInputs(workDir)`：读取 store、glossary、claims，生成规范化输入快照与 `source_digest`；
  - `buildStructureViews(workDir, options)`：确定性生成 `.work/views/`：
    - `manifest.json`：`structure_version`、`view_id`、`source_digest`、`policy_id`、`inputs`、`files[{path,kind,sha256}]`、`generated_from`、`generated_at`；
    - `overview.md`：页面/领域/社区/Claim 状态摘要与导航；
    - `domains/<domain>.md`：按页面一级标签分领域，列子领域、页面、链接与相关 Claim；
    - `communities.md`：按页面链接（权重 2）与共享来源文档（+1）构成无向图，保留权重 ≥ 2 的边并取连通分量，确定性社区编号；
    - `synthesis.md`：按实体分组展示 Claim（含 active/disputed/invalidated/superseded 状态、来源 locator/引文与结构缺口提示）；
  - 所有生成文件使用 `<!-- structure:managed:begin ... -->` / `<!-- structure:managed:end -->` 受管边界，视角内容确定性（文件内不含时间戳）；
  - 幂等：相同输入与完整文件返回 `{changed:false,status:'unchanged'}`，不重写文件、不新增 Git 提交与批次；
  - 变更时全量重写视图目录，追加 `wiki/log.md`，一次 `git commit`（消息前缀 `structure(<view_id>):`），写 `kind: "structure"` 批次记录（`candidate_ids: []`、`changed_pages: []`），复用现有 `rollbackBatch` 回滚；
  - `verifyStructureViews(workDir)`：校验文件存在性、sha256、清单外多余文件与新鲜度；`getStructureStatus(workDir)` 汇总状态；`readStructureView(workDir, relPath)` 安全读取视图文件。
- 新增 CLI `npm run structure -- build|status|verify`（缺省 `build`），支持 `--work`、`--json`、`--reviewer`；校验失败返回非零。
- 隔离保证：`loadStore` 仍只读取 `wiki/*.md`，`views/` 不会被当作 wiki 页面；结构构建仅显式触发，`ensureWork` 不自动生成视图；不新增/修改页面、不改变查询评测与检测器输入。
- 新增 `tests/structure.test.mjs` 覆盖空账本构建、摄入后含 Claim/争议/失效状态、受管边界、幂等、篡改校验与修复、页面与查询评测不变、Git 批次回滚与 CLI。

## Capabilities

### New Capabilities

- `structure-views`: 从页面、术语表与 Claim 账本确定性派生总览、领域、社区与事实综合视图，遵守受管边界且不引入新事实源。
- `structure-integrity`: manifest 源摘要、文件 sha256、清单外文件与新鲜度校验，检测篡改、缺失与过期。
- `structure-lifecycle`: 幂等重建、Git 审计提交、`kind: "structure"` 批次与现有 `rollbackBatch` 回滚。
- `structure-cli`: `build/status/verify` 命令、`--work/--json/--reviewer` 参数与中文错误处理。

### Modified Capabilities

（无。现有 `wiki-kernel`、`gap-detection`、`candidate-review`、`retrieval-qa`、`eval-harness`、`review-console` 与 `claim-*`/`policy-*` 行为保持不变。）

## Impact

- 代码：新增 `src/lib/structure.mjs`、`src/commands/structure.mjs`、`tests/structure.test.mjs`；修改 `package.json`（`structure` 脚本、版本、测试列表）、`README.md`、`docs/DESIGN-NOTES.md`。
- 数据：`.work/views/` 为新增派生目录与 `state/batches/` 的 structure 批次；可由输入重建；`fixtures/sandbox/` 不预置视图。
- 依赖：保持零运行时依赖与完全离线；不调用 LLM 或外部网络。
- 兼容性：结构构建不写 wiki 页面文件（仅追加 `wiki/log.md` 审计行），不改变 14 页、24 条查询评测、检测器结果与 demo 指标；真实 `.work` 不自动构建。
