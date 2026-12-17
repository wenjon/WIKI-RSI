# Spec Delta

## Purpose

定义结构视图的幂等重建、Git 审计提交、批次记录与回滚契约。

## ADDED Requirements

### Requirement: 结构构建必须幂等

当 manifest 的 `structure_version`、`view_id`、`source_digest` 与当前输入一致且完整性校验通过时，`buildStructureViews` SHALL 返回 `{changed:false, status:'unchanged'}`，MUST NOT 重写视图文件、追加 `wiki/log.md`、产生 Git 提交或新批次记录；若文件被篡改但源数据未变，则 MUST 重建修复。

#### Scenario: 连续两次构建第二次无副作用
- **WHEN** 在相同输入上连续调用两次结构构建
- **THEN** 第二次返回 `changed=false`，Git HEAD、批次数量与 manifest `generated_at` 保持不变

#### Scenario: 篡改后重建修复
- **WHEN** 视图文件被手工修改后再次构建
- **THEN** 返回 `changed=true`，文件恢复为确定性内容且校验通过

### Requirement: 结构变更必须产生 Git 提交与可回滚批次

有变化的构建 SHALL 全量重写 `.work/views/` 与 manifest，追加含 view_id 与批次号的 `wiki/log.md` 审计行，执行一次 `structure(<view_id>): ...` Git 提交，写入 `state/batches/batch-<stamp>-structure.json`（`kind:"structure"`、`view_id`、`source_digest`、`files`、`changed_files`、`candidate_ids:[]`、`changed_pages:[]`、`commit`）并追加 `structure_build` 事件；写入或提交失败 MUST 恢复视图目录与日志快照。

#### Scenario: 构建产生批次与审计记录
- **WHEN** 执行有变化的结构构建
- **THEN** Git 最新提交主题以 `structure(view-` 开头，批次文件 `kind=structure` 且候选/页面变更列表为空，事件流包含 `structure_build`

#### Scenario: 结构批次可回滚恢复上一版或删除首次构建
- **WHEN** 依次对最新结构批次调用 `rollbackBatch`
- **THEN** 第二次构建回滚后 manifest 与文件恢复到上一版；首次构建回滚后 `views/manifest.json` 不再存在，且各次回滚后 `wiki/log.md` 无未提交残留
