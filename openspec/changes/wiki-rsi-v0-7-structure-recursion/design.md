# Design

## Context

v0.5 的 Claim 账本与 v0.6 的策略包分别提供了事实层与治理层。v0.7 需要提供第三层“结构视角”：让工程师能快速理解知识库的领域分布、页面聚类与事实综合状态，同时绝不把这些视图变成第二个可写事实源。约束：Node.js ≥ 20，零运行时依赖，中文文档与 CLI，离线可运行；默认不改变页面数、查询评测、检测器与 demo 指标；真实 `.work` 不自动生成视图。

## Goals / Non-Goals

**Goals:**

- 从现有页面、术语表与 Claim 账本确定性派生结构视图，同输入得到逐字节相同内容。
- 视图文件带受管边界与 manifest checksum，可验证篡改、缺失、多余文件与源数据过期。
- 构建幂等、可审计（Git commit + 批次 + 事件）且可通过现有 `rollbackBatch` 回滚到上一版或删除首次构建。
- 显式 CLI 与 API 入口，错误中文提示与非零退出码。

**Non-Goals:**

- 不做新的抽取、推理或事实写入；不把结构视图投影回 `wiki/` 页面。
- 不把视图内容纳入 `loadStore`、检索索引或查询评测。
- 不引入图数据库、向量库或 LLM 摘要。
- 不自动定时重建结构视图，也不在 `ensureWork` 时生成空视图。

## Decisions

### D1. 视图放在 `.work/views/`，由生成器全量管理

- 目录结构：`views/manifest.json`、`views/overview.md`、`views/domains/<slug>.md`、`views/communities.md`、`views/synthesis.md`。
- 每个 Markdown 文件以 `<!-- structure:managed:begin ... -->` 开头、`<!-- structure:managed:end -->` 结尾，整个文件内容由派生器管理；重建会全量覆盖。
- `views/` 不在 `wiki/` 下，`loadStore` 只读取 `wiki/*.md`（不含子目录），因此不会改变 14 个内容页、查询索引、检测器与 demo 指标。
- `buildStructureViews` 先在内存中计算完整文件内容与 manifest，再原子式替换目录（失败时从快照恢复）。

### D2. 输入快照与源摘要

- 输入来自 `loadStore` 的内容页、`loadGlossary` 的实体与 `loadClaims` 的账本；不直接读取未解析的原始文件。
- 页面快照字段：`id/title/type/status/tags/aliases/updated_at/valid_from/valid_to/protected/source_doc_ids/links`；链接通过 `store.resolve` 解析为页面 id 并去重排序。
- Claim 快照字段包含值、状态、scope、权威、有效期、来源（doc/version/effective/locator/quote_hash）、`supersedes/superseded_by/disputed_with/disputed_by`。
- `source_digest = sha256(stableStringify(snapshot))`，`stableStringify` 递归按 key 排序；文件内容不含时间戳，确保时间无关的确定性。
- `view_id = view-${sha256(`${STRUCTURE_VERSION}|${source_digest}`).slice(0,12)}`；manifest 记录 `policy_id` 仅供溯源，不进入 `source_digest`。

### D3. 领域与社区的确定性规则

- 领域：按页面 `tags[0]` 分组，缺省 `未分类`；领域 slug 由 `normalizeKey` 保留英数与中文并替换分隔符，冲突时追加 `-2`；领域文件内按 `tags[1]` 分组建子领域，页面、链接、Claims 均排序。
- Claim 到页面映射：使用页面 id/标题/别名与 glossary 实体 id/title/surface_forms 构建别名索引；未映射实体在 synthesis 的“结构缺口提示”中列出。
- 社区：节点为内容页；有向页面链接每条权重 2，共享来源文档每篇每对页面权重 +1；无向聚合后仅保留权重 ≥ 2 的边，取连通分量。分量按大小降序、首页面 id 升序排序并编号 `community-01...`，同输入结果确定。
- 保留 `bridges` 结构但按阈值连通分量定义跨社区边为空，视图说明聚类规则与保留边数。

### D4. 事实综合显式呈现状态，不隐藏争议与失效

- `synthesis.md` 按 glossary 实体标题（缺失时用实体 id）分组，组内按 key/scope/state/claim_id 排序。
- 每条 Claim 标注 `[active]`/`[disputed]`/`[invalidated]`/`[superseded]`、值与来源列表；对 disputed 列出 `disputed_with`，对 invalidated 标注失效日期，对 superseded 标注 `superseded_by`。
- 账本为空时明确说明“账本为空”并提示运行 `npm run ingest -- --all`，不虚构事实。
- 始终提示结构视图是派生展示，以 `claims/claims.json` 与 `claims/decisions.jsonl` 为准。

### D5. Manifest 校验和与完整性验证

- `manifest.files` 每项含 `path/kind/sha256`（领域项附带 `domain`）；`manifest.inputs` 记录页面数、领域数、社区数、Claim 总数与状态分布、术语表实体数、来源文档数；`generated_from` 记录页面 ids、claim ids 与账本更新时间。
- `verifyStructureViews` 校验：manifest 存在、每个声明文件存在、重算 sha256 一致、目录中不存在清单外文件；并比较当前输入 `source_digest` 给出 `fresh`。
- 路径安全检查拒绝绝对路径与 `..` 穿越。
- 幂等判定：`structure_version`、`source_digest`、`view_id` 一致且文件完整性校验通过时直接返回现有 manifest，不写文件、不追加日志、不提交 Git。若文件被篡改但源数据未变，则重建修复。

### D6. Git 审计提交、批次与回滚

- 有变化时：全量重写 `views/` 与 `manifest.json`，在 `wiki/log.md` 追加包含 `view_id`、输入计数、源摘要与批次号的行，`git.commitPaths([...views..., 'wiki/log.md'], 'structure(<view_id>): 重建派生结构视图')`。
- 批次文件 `state/batches/batch-<stamp>-structure.json`：`kind: "structure"`、`view_id`、`structure_version`、`source_digest`、`files`、`changed_files`、`candidate_ids: []`、`changed_pages: []`、`commit`、`reviewer`；并追加 `structure_build` 事件。
- `rollbackBatch` 对 structure 批次无需特殊修改：`git revert` 恢复上一版视图文件（首次构建则删除），`candidate_ids` 为空跳过候选恢复，日志冲突沿用现有 ours 处理并 amend 提交。
- 写入/提交异常时恢复视图目录快照与 `wiki/log.md` 原文。

### D7. CLI 与只读状态

- `src/commands/structure.mjs` 支持 `build`（缺省）、`status`、`verify`，`--work <dir>`、`--json`、`--reviewer <审核人>`。
- `status` 展示 view_id、结构版本、生成时间、源摘要新鲜度、输入计数、生效策略 id、文件校验和与完整性结果；未构建时明确提示。
- `verify` 完整性失败退出码非零；源数据已变化但文件完整时仅提示重新构建，不判为篡改失败。

## 数据契约

### 视图清单（`views/manifest.json`）

```json
{
  "structure_version": 1,
  "view_id": "view-1a2b3c4d5e6f",
  "source_digest": "sha256:...",
  "policy_id": "pol-783de1b70093",
  "inputs": {
    "pages": 14,
    "domains": 3,
    "communities": 2,
    "claims": 0,
    "claim_states": { "active": 0, "disputed": 0, "invalidated": 0, "superseded": 0 },
    "glossary_entities": 18,
    "sources": 11
  },
  "files": [
    { "path": "overview.md", "kind": "overview", "sha256": "sha256:..." },
    { "path": "domains/热管理.md", "kind": "domain", "domain": "热管理", "sha256": "sha256:..." },
    { "path": "communities.md", "kind": "communities", "sha256": "sha256:..." },
    { "path": "synthesis.md", "kind": "synthesis", "sha256": "sha256:..." }
  ],
  "generated_from": {
    "pages": ["battery-thermal-management", "..."],
    "claim_ids": [],
    "claim_ledger_updated_at": null
  },
  "generated_at": "2026-12-17T00:00:00.000Z"
}
```

### 结构批次（`state/batches/batch-<stamp>-structure.json`）

```json
{
  "batch_id": "batch-2026-12-17T00-00-00-000Z-structure",
  "kind": "structure",
  "applied_at": "2026-12-17T00:00:00.000Z",
  "reviewer": "structure-cli",
  "candidate_ids": [],
  "changed_pages": [],
  "changed_files": ["views/overview.md", "views/manifest.json", "wiki/log.md"],
  "view_id": "view-1a2b3c4d5e6f",
  "structure_version": 1,
  "source_digest": "sha256:...",
  "files": [{ "path": "overview.md", "kind": "overview", "sha256": "sha256:..." }],
  "commit": "abc1234",
  "rolled_back": null
}
```

## 实现映射

| 模块 | 职责 |
| --- | --- |
| `src/lib/structure.mjs` | 输入收集、领域/社区/综合渲染、manifest、幂等构建、完整性校验、状态与安全读取 |
| `src/commands/structure.mjs` | `build/status/verify` CLI、参数解析、文本/JSON 输出与退出码 |
| `src/lib/pageops.mjs` | 复用现有 `rollbackBatch`/`readBatches`，无行为改动 |
| `tests/structure.test.mjs` | 空账本/摄入后/幂等/篡改/回滚/CLI 与隔离保证测试 |

## Risks / Trade-offs

- [视图文件手工编辑或缺失] → 受管边界 + manifest sha256 校验；`verify` 报告问题，重建自动修复。
- [输入变化但未重建导致视图过期] → `status/verify` 报告 `fresh=false` 并提示重建，不自动提交。
- [社区聚类规则简单] → 只依赖页面链接与共享来源，可解释、确定性、无外部依赖；未来可替换为更复杂社区发现而不破坏 manifest 契约。
- [结构构建改写 wiki/log.md] → 与现有批次一致，日志仅追加审计行；回滚复用现有日志冲突处理。
- [Claim 与页面映射不完全] → 未映射实体与无 Claim 页面在综合视图明确列为结构缺口提示，不静默隐藏。

## Open Questions

- 未来是否提供跨领域综合或主题页模板，以及如何在不引入新事实源的前提下支持人工批注。
- 是否在控制台侧栏增加结构视图只读页面与一键重建入口。
