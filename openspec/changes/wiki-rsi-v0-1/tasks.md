# Tasks

## 1. 工程骨架与数据契约

- [x] 1.1 创建 `package.json`（`"type": "module"`、无依赖脚本入口），运行 `node -p "require('./package.json').type"` 确认模块类型，`npm test` 确认脚本入口可用。
- [x] 1.2 实现 `src/lib/frontmatter.mjs`：YAML 子集解析与规范序列化，`tests/core.test.mjs` 覆盖标量、数组、嵌套对象、引号、列表映射的往返。
- [x] 1.3 实现 `src/lib/state.mjs` 的路径与工作区常量、`src/lib/git.mjs` Git 包装，`tests/pipeline.test.mjs` 在临时目录初始化 Git 基线并提交、回滚。

## 2. 合成沙箱 fixtures

- [x] 2.1 编写 `fixtures/sandbox/raw/index.json`（14 份文档、版本状态、权威等级、实体提及、属性）与 `raw/docs/*.md` 正文，`tests/core.test.mjs` 验证来源加载与版本查询。
- [x] 2.2 编写 14 个内容页 + `index.md`/`log.md`（底盘 5、热管理 4、电子电气 5），`tests/core.test.mjs` 验证加载无 schema 错误、链接/别名索引构建成功。
- [x] 2.3 编写 `fixtures/sandbox/glossary.json` 与预埋缺陷（断链 2、别名 2、过期 2、实体缺失 2、跨页矛盾 2 组/4 页、覆盖不足 2），`tests/pipeline.test.mjs` 断言缺口数量与类型分布，`tests/core.test.mjs` 断言 14 条真值。
- [x] 2.4 编写 `fixtures/sandbox/eval/defects.json`（含冻结时间与 SHA-256 校验和）与 `eval/queries.json`（24 条查询），`tests/core.test.mjs` 验证校验和格式与真值总数，`tests/pipeline.test.mjs` 验证 4 条覆盖不足查询。

## 3. Wiki Kernel

- [x] 3.1 实现 `src/lib/store.mjs` 页面加载、必填校验、重复 id 拒绝、链接/别名/来源/反向链接索引与 `index.md` 重建，`tests/core.test.mjs` 覆盖 14 页合法加载、2 条断链记录与反向链接。
- [x] 3.2 实现 `src/lib/glossary.mjs` 来源索引加载与版本状态查询（superseded/effective/authority），`tests/core.test.mjs` 与检测器测试覆盖最新版本/替代链判定。

## 4. 检索与问答

- [x] 4.1 实现 `src/lib/tokenize.mjs`（中文 bigram、英文词、停用词）与 `src/lib/bm25.mjs` 字段加权索引，`tests/core.test.mjs` 验证分词与大/小分数差异，`npm run demo` 重复运行排序一致。
- [x] 4.2 实现 `src/lib/query.mjs`（Index Router、混合检索、Page Reader、抽取式答案与引用、覆盖率信号），`tests/core.test.mjs` 验证 20/24 命中与 4 条证据不足查询，`tests/server.test.mjs` 验证回答/引用 API。
- [x] 4.3 提供 `npm run query -- "<问题>"` CLI，示例问题输出合法 JSON 且 `answer/citations/pages/confidence/coverage_gap` 字段齐全（控制台同样调用该逻辑）。

## 5. 缺口检测

- [x] 5.1 实现断链、别名缺失、实体缺失检测器，`tests/pipeline.test.mjs` 对沙箱分别检出 2/2/2 条且证据含定位。
- [x] 5.2 实现内容过期、跨页矛盾检测器，对沙箱检出 3 条过期（2 条真值 + 1 条未来版本提醒）、4 条跨页冲突（2 组×2 页），未来版本被 `effective` 门禁拦截。
- [x] 5.3 实现覆盖不足检测（由固定查询集与低分查询触发、按查询文本去重），检出 2 条且重复运行缺口集合与顺序一致。

## 6. 候选生成与门禁

- [x] 6.1 实现 `src/lib/candidates.mjs`：六类缺口到白名单操作的模板映射、证据束、三置信度分量与合成、单轮限流，`tests/pipeline.test.mjs` 覆盖 15 条候选、置信度范围与 `REWRITE_PAGE` 非白名单拒绝。
- [x] 6.2 实现 `src/lib/gates.mjs` 12 条按操作组合的门禁规则，`tests/pipeline.test.mjs` 验证未来版本 `effective` 拦截、门禁失败原因可展示，无失败批次不写入。

## 7. 审核、应用、审计与回滚

- [x] 7.1 实现审核存储与决策记录（通过/驳回/修改后通过、驳回原因必填），`tests/pipeline.test.mjs` 覆盖三态、非法驳回、修改后通过。
- [x] 7.2 实现 `src/lib/pageops.mjs` 白名单操作、原子批次、`wiki/log.md` 追加、Git commit，`tests/pipeline.test.mjs` 验证成功批次产生 commit、页面从 14 变 16、失败时不写半成品。
- [x] 7.3 实现 `npm run rollback -- --batch <id>` 回滚，`tests/pipeline.test.mjs` 验证页面恢复 14 页、批次记录回滚、Git 出现反向提交；补充两批连续回滚、回滚后候选回到 `APPROVED` 可重新应用、LIFO 拒绝越序回滚、回滚后 `wiki/log.md` 不再脏。

## 8. 控制台

- [x] 8.1 实现 `src/commands/serve.mjs`（127.0.0.1:8787、静态资源、`/api/health`、`/api/state`、`/api/query`）与 `src/ui/` 审核台/缺口地图/知识库/变更历史/评测报告五屏；`tests/server.test.mjs` 断言状态码、JSON 结构与静态页；浏览器实测通过。
- [x] 8.2 实现 `POST /api/review`、`POST /api/apply`、`POST /api/rollback`、`POST /api/gate` 并复用 CLI 同一套 lib；`tests/server.test.mjs` 在临时 `--work` 目录验证非法候选/非法 JSON 400、应用后报告自动刷新、越序回滚 400、回滚后报告同步回退；UI 代码与 pipeline 测试共享审核/应用/回滚路径。

## 9. 指标 harness 与报告

- [x] 9.1 实现 `src/lib/metrics.mjs`：冻结真值加载与校验、缺口匹配（含覆盖不足查询匹配）、11 项指标与按类型分列，`tests/pipeline.test.mjs` 用沙箱手算核对召回/精确/采纳/修复/标记数。
- [x] 9.2 实现基线/终态/对比报告写出 `reports/*.json` 与人类可读 `reports/summary.md`，`npm run demo` 验证报告包含快照 commit、公式说明与变化量，重置后重复运行数值一致。

## 10. 端到端演示与文档

- [x] 10.1 实现 `src/commands/demo.mjs` 与 `npm run demo`（reset → freeze → 基线 → 检测 → 提案 → 门禁 → 审核 → 应用 → 终态 → 对比），一次运行输出全部阶段与最终指标；每次 reset 后基线 commit 变化、指标一致。
- [x] 10.2 编写 `README.md`（快速开始、演示路径、指标解释、目录说明、v0.1 边界），其中 `npm run demo`、`npm run serve`、`npm test`、`npm run query` 均实测。
- [x] 10.3 编写 `docs/DESIGN-NOTES.md`（中文速读版，链接 OpenSpec 文档与架构图），链接与命令有效。

## 11. 集成验证

- [x] 11.1 运行 `npm test` 全量 13 个测试全部通过；运行 `npm run demo` 后启动控制台，人工核对审核台/缺口地图/知识库/变更历史/评测报告五屏均有数据，并用无头浏览器截图检查渲染。
- [x] 11.2 运行 `openspec validate wiki-rsi-v0-1 --strict` 与 `openspec validate --all --strict` 确认变更与六个能力规格全部通过（无错误、无严格模式告警）。
- [x] 11.3 检查生成的 `.work/wiki` 页面 diff、`wiki/log.md`、`reports/compare.json` 与冻结真值一致，确认无密钥、检测器不读 eval 真值文件。

## 12. 自查加固（2026-12-14）

- [x] 12.1 浏览器逐项 E2E：待审通过、驳回（原因分类）、修改后通过、应用、连续两批回滚、重新应用、问答、页面/修改弹窗；核对页面数、候选状态、报告数字与 Git 日志。
- [x] 12.2 修复连续回滚脏 `wiki/log.md`、回滚后候选不可重应用、手动应用/回滚后报告陈旧、报告静态结论文案、历史正序与越序按钮、UTC 日期、查询答案内部链接与零证据候选、计数指标百分比格式。
- [x] 12.3 测试隔离：demo/serve 支持 `--work`，HTTP 测试在临时目录完整跑 demo；README 与 OpenSpec 的测试数量/行为描述一致；`npm test` 13/13、`openspec validate --strict` 通过。

## Workflow follow-up

- 归档变更（`openspec archive wiki-rsi-v0-1`）需在用户确认演示效果后执行。
