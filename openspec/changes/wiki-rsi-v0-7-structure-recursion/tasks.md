# Tasks

## 1. 结构派生与视图生成

- [x] 1.1 新增 `src/lib/structure.mjs` 的 `collectStructureInputs`：读取页面、术语表与 Claim 账本，构建规范化快照并计算 `source_digest`；验证同输入摘要稳定、页面链接解析与排序确定
- [x] 1.2 实现领域视图：按 `tags[0]` 分组、slug 冲突处理、子领域、页面清单、已解析链接与相关 Claim（实体别名索引映射）；验证 fixture 生成热管理/电子电气/底盘三个领域
- [x] 1.3 实现社区视图：链接权重 2、共享来源文档 +1、阈值 ≥ 2 连通分量、确定性排序与编号；验证社区覆盖全部页面且重复构建结果一致
- [x] 1.4 实现事实综合视图：按实体分组展示 Claim 状态、值、来源、disputed/invalidated/superseded 说明、空账本提示与结构缺口提示；验证争议与失效 Claim 显式可见
- [x] 1.5 实现总览与 manifest：`structure_version`、`view_id`、`source_digest`、`policy_id`、`inputs`、`files` sha256、`generated_from`；所有 Markdown 文件包裹 `structure:managed` 边界且无时间戳

## 2. 完整性、幂等与生命周期

- [x] 2.1 实现 `verifyStructureViews`：校验 manifest、文件存在性、sha256、清单外文件、路径安全与源摘要新鲜度；验证篡改/缺失返回问题列表
- [x] 2.2 实现幂等构建：相同版本/摘要/视图 id 且完整性通过时返回 `unchanged`，不重写文件、不追加日志、不产生 Git 提交或批次；篡改但源未变时重建修复
- [x] 2.3 实现构建写入与提交：全量重写视图目录、追加 `wiki/log.md`、`git.commitPaths(['views/...','wiki/log.md'])`、写入 `kind:"structure"` 批次、`structure_build` 事件与失败恢复
- [x] 2.4 实现 `getStructureStatus` 与 `readStructureView`；验证状态字段、新鲜度与非法路径拒绝
- [x] 2.5 复用 `rollbackBatch`：验证第二次构建可回滚到上一版 manifest 与文件、首次构建可回滚删除视图且 `wiki/log.md` 无未提交残留

## 3. CLI 与隔离

- [x] 3.1 新增 `src/commands/structure.mjs`：`build`（默认）/`status`/`verify`、`--work/--json/--reviewer`、中文错误与非零退出码；加入 `package.json` 的 `structure` 脚本
- [x] 3.2 验证隔离边界：构建前后 wiki 内容页文件内容与数量不变、`loadStore` 仍为 14 个内容页、24 条查询结果与 totals 不变、`detectAll` 缺口集合不变
- [x] 3.3 验证 `ensureWork` 不自动创建 `views/`，结构构建仅由显式 API/CLI 触发

## 4. 测试、文档与验证

- [x] 4.1 新增 `tests/structure.test.mjs` 覆盖空账本构建、摄入后 Claim/争议/失效展示、受管边界、幂等重建、篡改校验与修复、批次回滚、CLI，并加入 `npm test`
- [x] 4.2 更新 `package.json` 版本与描述；更新 `README.md` 与 `docs/DESIGN-NOTES.md` 的 v0.7 说明、命令示例、目录契约与三层递归边界
- [x] 4.3 运行全量测试（含 `tests/structure.test.mjs`）与临时工作区 demo/ingest/structure 冒烟，确认基线指标（14→16 页、查询命中、覆盖缺口、修复率、pending 等）保持不变
- [x] 4.4 执行 `openspec validate wiki-rsi-v0-7-structure-recursion --strict` 与 `openspec validate --all --strict`，确认通过
- [x] 4.5 确认真实 `.work` 工作区未被本轮结构测试修改，且未执行 Git commit/push

## Workflow follow-up

- 实现与验证完成后，按项目流程归档本变更。
