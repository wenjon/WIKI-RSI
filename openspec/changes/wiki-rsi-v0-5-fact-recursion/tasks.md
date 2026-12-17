# Tasks

## 1. 账本存储与纯函数对账

- [x] 1.1 在 `state.mjs` 增加 `claims/` 路径（`claims.json`、`decisions.jsonl`、`ingest-state.json`），`ensureWork` 初始化空账本并兼容旧工作区；验证重置与旧工作区补建都不报错且不影响页面
- [x] 1.2 实现 `claims.mjs` 的账本/决策/摄入状态读写、`logicalKey`、claim/decision 确定性 id 与 `normalizeValue`；验证相同输入产生相同 id
- [x] 1.3 实现 `planClaimOps` 纯函数：ADD、NOOP、COEXIST、UPDATE、DISPUTE、INVALIDATE 六类决策与旧 claim 保留/指向；用单元测试覆盖权威/版本/生效日期三级优先级与同权威冲突

## 2. 可插拔抽取器

- [x] 2.1 实现 `extractor.mjs` 的 `createExtractor(mode, options)` 与 rule 适配器：消费 `raw/index.json` 属性，按精确子串/行级 token 覆盖定位原文证据，输出 `quote/locator/line/match`；验证 `dfmea-003`、`coolant-spec-v2` 等 fixture 文档抽取出正确属性与可定位引文
- [x] 2.2 实现 rule 适配器的无元数据回退：无 `attributes` 且单实体提及的文档解析 `key: value` / `key：value` 行；验证键值行被抽取且无实体文档返回空 claims 与警告
- [x] 2.3 实现 llm 适配器：OpenAI 兼容 `/chat/completions`、严格 JSON 解析、`response_format`、超时与错误信息；支持注入 `env/fetchImpl`；验证缺 `OPENAI_API_KEY` 时 `available=false` 且 ingest 明确报错，mock 响应可产出合法 claims

## 3. 摄入管线与投影

- [x] 3.1 实现 `ingest.mjs` 的单文档摄入：路径安全校验、源 SHA-256 幂等跳过、active 且已生效版本选择、抽取、schema/实体/引文/版本校验与 rejected 记录；验证重复摄入跳过、未来版本不参与
- [x] 3.2 实现确定性校验门禁与 `--dry-run`：失败 claim 不落账，dry-run 不写文件不提交 Git；验证伪造引文与未知实体被拒绝
- [x] 3.3 实现事务写入与批次：备份/写入/失败恢复、`claims/*` + 页面 + index + log 一次 Git 提交、`kind:"ingest"` 批次记录与 `ingest` 事件；验证 `rollbackBatch` 可恢复账本、页面与日志
- [x] 3.4 实现页面投影：`## 事实清单（自动生成）` 受管区块插入/替换、争议事实标注、人工正文保护、缺页实体创建 `draft` 页、重建 `wiki/index.md`；验证二次投影不重复标题且人工正文不变
- [x] 3.5 实现 `ingestAll` 与 CLI `src/commands/ingest.mjs`（`--doc/--all/--dry-run/--extractor/--work`），在 `package.json` 增加 `ingest` 脚本；验证参数缺失/未知文档返回非零与中文错误

## 4. 查询引用与兼容

- [x] 4.1 `query.mjs` 读取账本并在结果中追加 `claims`、在 citation 追加 `claim_ids`，不改变答案抽取与既有字段；验证摄入 `coolant-spec-v2` 后查询出现 `G13` claim 引用，无账本时 24 条查询评测不变
- [x] 4.2 运行现有 `npm test` 全部 46 项与 `npm run demo` 指标检查，确认未执行 ingest 的工作区行为完全兼容

## 5. 测试、文档与验证

- [x] 5.1 新增 `tests/fact.test.mjs` 覆盖 rule/llm 抽取、哈希跳过、六类决策、校验拒绝、受管区块与人工正文保护、草稿页、Git 提交与回滚、查询 claim 引用，并加入 `npm test`；验证全部通过
- [x] 5.2 执行 `openspec validate wiki-rsi-v0-5-fact-recursion --strict` 与 `openspec validate --all --strict`；验证全部通过
- [x] 5.3 更新 `README.md`（v0.5 说明、`npm run ingest` 用法、目录与测试数）与 `docs/DESIGN-NOTES.md`（事实递归章节与边界）；验证命令示例可运行
- [x] 5.4 在临时工作区运行 `ingest --all` 与 `ingest --doc` 冒烟，确认 `.work` 保持干净基线（未运行 ingest 时账本为空且 16 页/2 pending 状态不变）

## Workflow follow-up

- 实现与验证完成后，按项目流程归档本变更。
- v0.6 策略递归、v0.7 结构递归不在本变更范围。
