# Wiki RSI v0.1–v0.9 设计速读

> 完整设计在 [OpenSpec v0.1 变更](../openspec/changes/wiki-rsi-v0-1/design.md)、[v0.2 回归预检变更](../openspec/changes/wiki-rsi-v0-2-regression-gate/design.md)、[v0.3 扫描计划变更](../openspec/changes/wiki-rsi-v0-3-scan-schedule/design.md)、[v0.4 交互捕获变更](../openspec/changes/wiki-rsi-v0-4-interaction-capture/design.md) 与 [v0.5 事实递归变更](../openspec/changes/wiki-rsi-v0-5-fact-recursion/design.md)。这份文档用大白话解释系统怎么运转、每个关键数字怎么来的、为什么这样取舍。

## 1. 一句话架构

把知识库当成一个**有状态的 Wiki**：页面是事实，来源是证据，术语表负责对齐叫法。系统只做"发现差异 + 生成结构化修补提案"，**内容判断始终留给人**。

```text
来源文档（只读）──► 页面库（可写）──► 问答/检索 ──► 缺口 ──► 候选 ──► 门禁 ──► 审核 ──► 批次 ──► 复测
                         ▲                                                                    │
                         └──────────────────── Git revert 回滚 ◄──────────────────────────────┘
```

## 2. 为什么先冻结真值

检测器最危险的失败不是"漏检"，而是"为了指标好看而对着答案写规则"。因此流程固定为：

1. `fixtures/sandbox/eval/defects.json` 预埋 14 条缺陷，写入时计算 `sha256(JSON.stringify(defects))`。
2. 检测器只接收页面库、术语表、查询结果，**不接收真值文件**。
3. 评测阶段加载真值并校验 checksum；校验失败直接报错。
4. 报告里的召回率/精确率都从这份冻结真值算，检测阶段无法偷看。

14 条真值的构成（按缺口类型计）：

| 类型 | 条数 | 说明 |
| --- | --- | --- |
| 断链 | 2 | `D01` 指向不存在页面；`D02` 指向旧页面 id |
| 缺少别名 | 2 | 用户口语（开天窗、车机升级）检索不到正式页 |
| 来源过期 | 2 | 页面仍引用已被新版本替代的来源 |
| 术语缺页 | 2 | 术语表有实体，但没有对应页面 |
| 跨页冲突 | 4 | 2 组矛盾，涉及 4 个页面（冷却液型号、SOC 阈值、报警温度） |
| 覆盖不足 | 2 | 两个问题在现有页面里找不到足够证据 |

检测器实际输出 15 条，多出的 1 条是"未来版本提醒"（2027 年才生效的来源），属于刻意保留的误报，用来验证 `effective` 门禁。

## 3. 六类缺口怎么检测

| 检测器 | 判据 | 输出 |
| --- | --- | --- |
| `broken_link` | `[[target]]` 在页面 id/别名索引里找不到 | 目标名、所在页面、上下文 |
| `alias_missing` | 来源文档/用户查询里的口语词，页面别名里没有 | 建议别名、最相近页面 |
| `stale_content` | 页面 `sources[].version` 不是最新版本 | 旧/新版本、生效日期；未来版本单独标记 |
| `entity_missing` | 术语表实体被来源提及，但没有页面承载 | 实体 id、定义、相关页面 |
| `cross_page_conflict` | 同一 `attributes[].key` 在不同页面取值不同 | 两个页面、两个值、各自来源 |
| `coverage_gap` | 24 条冻结查询中，Top-3 证据覆盖率低于阈值且答不出 | 查询文本、Top 页面、覆盖率 |

所有检测器都是**确定性**的：同样输入、同样顺序、同样输出，方便做快照测试。

## 4. 检索与回答

- 中文按 **bigram** 切分（"电池热失控" → 电池/池热/热失/失控），英文按词切分；NFKC + 小写归一化。
- BM25 参数 `k1=1.2`、`b=0.75`；字段加权用重复 token 实现：标题/别名 ×3、标签/摘要 ×2、正文 ×1。
- 查询流程：索引路由（按标题/别名/标签先缩小范围）→ BM25 → 别名精确命中加分 → 链接扩展 → 页面读取。
- 回答是**抽取式**的：从页面"核心结论/证据与适用条件"里取句子，附页面 id 与来源 doc_id；不生成新句子。
- 证据覆盖率校准为 **0.15**：24 条查询中 20 条能答、4 条答不出。阈值太高会正常问题也答"不知道"，太低会硬答。

> 这个 0.15 是用沙箱查询集标定的工程参数，不是理论最优值；真实语料需要重新标定并写进配置。

## 5. 候选为什么只能是这几种操作

白名单操作：`ADD_ALIAS`、`REPLACE_LINK`、`UPDATE_SOURCE`、`MARK_STALE`、`ADD_CONFLICT`、`CREATE_PAGE`，以及 v0.4 新增的 `APPEND_SECTION`（只追加工程师备注章节）。

理由：

- 这些操作都能用结构化数据表达，便于 diff、门禁和回滚。
- **正文改写**不在白名单：自动改写正文风险最高，v0.1 明确不做；未来若要引入 LLM 改写，应作为独立提案类型并强制人工。
- 每个候选都带证据束（来源段落、页面 id、查询文本）和三个置信度分量，可独立复算。

置信度：

```text
confidence = 0.45 × evidence_score
           + 0.35 × attribution_coverage
           + 0.20 × self_consistency
```

- `evidence_score`：来源权威等级 + 证据完整度。
- `attribution_coverage`：结论要点中被来源覆盖的比例；冲突候选看"两个取值是否都在证据里出现"。
- `self_consistency`：多来源/多检测器是否互相印证。
- 冲突候选的置信度因此可达 0.9 左右，才有资格自动通过；无来源新建页只有 0.21 左右，必须人工。

## 6. 门禁规则

| 规则 | 拦截什么 |
| --- | --- |
| `whitelist` | 非白名单操作 |
| `schema` | 候选字段不完整/类型错 |
| `create` | 新页面 id 非法或重复 |
| `target` | 目标页面不存在（`CREATE_PAGE` 除外） |
| `source` | 来源 doc_id 不存在或版本不合法 |
| `monotonic` | 页面版本回退 |
| `effective` | 来源尚未生效（未来版本） |
| `protected` | 保护页被自动修改 |
| `link` | 替换后产生新死链 |
| `conflict` | 冲突属性与现有属性不兼容 |
| `alias` | 别名与现有页面/别名重复 |
| `rate` | 单轮提案超过限流 |
| `note_content` | 工程师备注少于 8 字符（v0.4） |
| `note_duplicate` | 目标页正文已包含同一备注（v0.4） |

（实现里把 link/conflict/alias/rate 与基础规则合并为同一份检查列表，报告按规则名逐条展示。）

门禁失败不会"丢掉"候选，而是带着失败原因进入审核/驳回记录，保证可解释。

## 7. 审核与应用

三种决定：

- `approve`：通过。
- `reject`：驳回，**必须**从 6 个原因里选一个（证据不足、属性错配、表述冗余、重复、门禁失败、其他）。
- `modify`：人工改 `proposed_value` 后通过。

演示策略：

- 门禁失败 → 自动驳回（`gate_failed`）。
- `risk=high` → 留人工。
- 其余 `confidence ≥ 0.70` → 自动通过，审核人 `auto-demo`。
- 否则留人工。

> 0.70 是演示策略参数；设计文档中建议真实环境用 0.75 起步并逐条人工，二者差异已记录在 design.md。

应用一个批次时：

1. 回归预检：复制整个工作区到临时目录，在副本里真实应用候选并复算终态，和当前最新指标比较；下降超过容差就阻断，正式目录不动（详见第 10 节）。
2. 按顺序执行候选操作，全部在内存里先算一遍，任何一步失败则整批不写。
3. 写页面、重建 `index.md`、追加 `wiki/log.md`（不写旧链接，避免新死链）。
4. 一个 Git commit；批次 JSON 记录 commit、候选、变更页面、审核人、回归预检结果。
5. 候选状态改为 `applied`。

回滚：

- `git revert <commit>` 生成反向提交，页面恢复；批次记录 `rolled_back`，事件流追加回滚事件。
- 回滚日志用 `commit --amend` 并入反向提交，所以连续回滚不会留下未提交的 `wiki/log.md`。
- 只能从最新未回滚批次开始倒序回滚；回滚后候选回到“已通过”，可修正后重新应用。
- 应用/回滚成功后自动重算终态报告，控制台指标与报告数字跟着页面走，不沿用 demo 初始快照。
- 不删除历史，审计链完整。

## 8. 过期为什么只标记

来源过期（例如冷却液规格从 v1 升到 v2）时，页面内容可能已经错了，但**系统不知道新内容该写什么**。自动改写只能靠猜，所以：

- `MARK_STALE` 把页面状态改为 `stale`，记录旧/新来源与生效日期。
- 正文修订进入人工队列。
- 指标上"过期缺口检出"和"过期页面已标记"分开统计；修复率不把"标记"算成"修复"。

这也是终态修复率是 71.4%（10/14）而不是 100% 的原因。

## 9. 指标定义

| 指标 | 公式/口径 |
| --- | --- |
| 缺口召回率 | 命中真值的缺口数 / 真值总数（14） |
| 缺口精确率 | 命中真值的缺口数 / 检出缺口数（15） |
| 候选采纳率 | 被通过并应用的候选 / 候选总数 |
| 过期页面已标记数 | 状态变为 `stale` 且来源已过期的页面数 |
| 缺陷修复率 | 终态复检不再出现的真值缺陷 / 真值总数 |
| 查询 Top-3 命中率 | Top-3 含期望页面的查询 / 24 |
| 回答引用覆盖率 | 有 citation 且 citation 带来源的回答 / 有回答的查询 |
| 未覆盖查询数 | `coverage_gap=true` 的查询数 |
| 未决候选数 | 仍为 `pending` 的候选数 |
| 非真值提案数 | 未匹配真值的缺口/候选数 |

对比报告固定输出 before/after/delta；所有数字可由 `npm run eval` 复算。

## 10. 回归预检（v0.2）

为什么不在提交后再回滚？事后回滚会在 Git 历史里留下有害提交，候选也要经历 applied → approved 的抖动；预检把问题挡在提交前。

实现要点：

- `state/policy.json` 配置 `enabled`、`metrics`、`tolerance`、`require_baseline` 和逐指标方向（默认越高越好，计数类可配 `lower`）。
- 默认检查 `query_hit_rate` 与 `repair_rate`；参照 `reports/final.json`，没有终态时参照 `reports/baseline.json`。
- 预检在 `fs.cpSync` 出来的临时副本里调用同一套 `applyApprovedBatch` 与 `recomputeFinalReport`，结果不是估算；结束时删除临时目录。
- 阻断返回 409 + 结构化 `regression`，候选仍为 `approved`，事件记录 `regression_blocked`；通过后批次记录 `regression.passed` 与前后值。
- 所有入口共用 `applyWithRegressionGate`：demo、CLI、HTTP、控制台按钮，避免绕过。

边界：单机单人；没有并发锁、事务队列、强制绕过；数据规模变大后应换 Git worktree 或内存快照。

## 11. 扫描调度（v0.3）

为什么调度默认关闭？因为"自动扫描"很容易在演示或测试时留下看不见的后台任务，污染工作区和运行记录。v0.3 把"计划"和"执行"分开：

- `state/schedule.json` 默认 `mode: manual`。启动控制台、跑 demo、跑测试都**不会创建执行扫描的计时器**；只有配置监听在运行。
- 人工把 `mode` 改成 `active` 后，`fs.watch` 发现配置变化，去抖 150ms 后重新加载；如果当前有已到期的每日/每周任务，立刻执行一次，然后启动 interval。
- 改回 `manual` 会立刻清掉计时器；无效配置保留上一份有效配置并记录 `last_error`，不会让控制台崩溃。
- 计划器 `planSchedule()` 是纯函数：传配置和当前时间，算下一次运行、预算和是否需要 LLM；不写文件、不改 Git。`npm run schedule:plan` 只调用它。
- 真正执行由 `runScan()` 负责：先抢 `state/scan.lock`，重叠触发直接跳过；执行成功、跳过、失败都追加 `state/scan-runs.jsonl`，锁在 `finally` 释放。
- 扫描产生的候选合并到 `staging/candidates.json`，已有 `pending`/`approved` 状态不覆盖；扫描只提案，不自动审核、不自动应用。
- `quick` 只看自上次成功运行以来变更的页面及其反链；`nightly` 做确定性全量；`deep` 需要 LLM，未配置时返回 `skipped`，不会假装执行。
- 页数/时长/LLM 调用预算超限时记录 `truncated`；默认三层计划的预算见 [README](../README.md) 和规格。

边界：这是单进程、本机、可选启用的调度器，不是系统级 cron，也不保证进程重启后的补跑；扫描锁不覆盖审核与应用。真实生产应把调度交给外部任务系统，并给扫描/审核/应用分别加幂等和队列。

## 12. 交互捕获与缺口报告（v0.4）

为什么要把提问和备注接进来？因为扫描器只能看到页面自身的缺陷，看不到“工程师在现场问了什么、哪些问题答不上来、哪些经验只存在口头”。v0.4 把使用现场变成缺口来源，但仍不绕过治理：

- **提问是事实，不是答案。** 每次 `query` / `followup` 都追加到 `state/interactions.jsonl`，保存原始文本、实际检索问题、置信度、证据覆盖、Top 页面和 `coverage_gap`。追问把父问题和追问文本拼在一起，避免“追问单独检索”丢失上下文。
- **低置信度提问自动进缺口。** 只有查询返回 `coverage_gap=true` 才生成实时缺口，阈值和证据评分沿用查询模块。同一归一化问题只保留一条缺口，累计 `occurrences` 和交互 id，不制造重复噪声。
- **缺口报告是只读投影。** `buildGapReport()` 每次合并 `gaps.json` 与 `gaps-live.json`，为每条缺口生成“缺什么 / 为什么缺 / 建议从哪补”、证据、目标页标题、关联候选和状态；不写第三份缓存文件。候选状态变化后刷新即可同步。
- **备注先变候选。** 未选页面生成高风险 `CREATE_PAGE` 草稿候选；选已有页面生成中风险 `APPEND_SECTION` 候选。候选进 `staging/` 和 `candidates.json`，立即跑门禁，状态保持 `pending`；页面和 Git 都不会被直接改。
- **追加章节不是自由改写。** `APPEND_SECTION` 只允许在目标页正文末尾追加“工程师备注”章节和变更记录，新增 `note_content`（至少 8 字符）与 `note_duplicate`（正文不得已包含同一备注）门禁。审核通过后仍走回归预检和 Git 提交，其他正文保留。
- **报告可以点回审核台。** 缺口详情列出关联候选和状态，点击只切换视图并选中候选，不自动批准、不自动应用。

边界：交互日志只追加、没有归档/清理策略；重复提问永久累计，没有时间衰减窗口；备注候选不自动补正式来源；没有外部聊天渠道、语音转写、多用户或权限模型。P0-4 的“根据缺口自动扩查询集”留到后续版本。

## 13. 事实递归（v0.5）

为什么要把事实从页面里拆出来？页面适合人读，但不适合当唯一事实源：同一个属性散落在多个页面、改一处漏一处，历史结论被覆盖后不可追溯，冲突只能靠跨页检测事后发现。v0.5 让**事实独立于页面**：Claim/Evidence/Decision 账本放在 `.work/claims/`，页面和索引退化为账本的派生视图，后续的策略递归与结构递归都以账本为输入。

- **三份文件。** `claims.json` 是 Claim 快照（`claim_id`、`logical_key(entity::key::scope)`、`value`、`state`、`authority`、`valid_from/to`、`sources[{doc_id,version,effective,locator,quote,quote_hash}]`、`supersedes/superseded_by`、`disputed_with/disputed_by` 等）；`decisions.jsonl` 只追加决策；`ingest-state.json` 记录每篇源文档的 SHA-256、已选版本、产生或触及的 claim/decision id。三者位于内部 Git 仓库内，随摄入提交与回滚一起变化。
- **先选版本再抽取。** 只选 `status=active` 且 `effective ≤ today` 的最高版本（`thermal-safety-002` 会选 v2.1 而不是 2027 年才生效的 v2.2）；源文件 SHA-256 与 `ingest-state.json` 相同直接 `skipped/unchanged`，不写文件不提交 Git；废止文档没有可用版本时跳过并给出原因。
- **抽取器可插拔、校验同一套。** `createExtractor(mode, options)` 返回 `{name, mode, available, extract(context)}`。默认 `rule` 离线读取 `raw/index.json` 的 `attributes`，在原文中按归一化精确子串优先、行级 token 覆盖率（≥0.5）回退定位证据行，输出 `quote/locator/line/match`；无 `attributes` 且单实体提及的文档解析 `key: value` / `key：value` 行；无实体文档返回空 claims 和警告。`llm` 适配器调用 OpenAI 兼容 `/chat/completions`（环境变量 `OPENAI_API_KEY`，可选 `OPENAI_BASE_URL`、`WIKI_LLM_MODEL`），严格 JSON 解析；显式选择 `llm` 但缺少密钥时直接报错，不静默降级。抽取结果必须通过确定性校验：实体可解析到 glossary 或现有页面、key/value 非空、`evidence.quote` 归一化后是原文子串、来源版本 active 且已生效、源路径位于 `raw/` 内；失败条目进入 `rejected`，不落账。
- **六类确定性决策（纯函数 `planClaimOps`）。** 同一 `logical_key` 有 active Claim 时：值归一化后相同 → `NOOP`（合并来源，不新建 Claim）；值不同且新来源按“权威等级 → 版本号 → 生效日期”严格更优 → `UPDATE`（旧 Claim 置 `superseded` 并写 `valid_to/superseded_by`，新 Claim 记录 `supersedes`）；否则 → `DISPUTE`（新 Claim 为 `disputed` 并记录 `disputed_with`，旧 Claim 保持 `active` 并记录 `disputed_by`，不静默覆盖）。没有 active Claim 时：同 entity/key 存在其他 scope → `COEXIST`；否则 → `ADD`。此外，active Claim 的全部来源版本在来源索引中已废止且本次文档未覆盖其逻辑键 → `INVALIDATE`。`claim_id` 与 `decision_id` 由规范化输入哈希得到，相同输入产生相同 id。
- **页面是投影，不是事实源。** 受管区块插在 `## 变更记录` 之前：`## 事实清单（自动生成）` 包裹在 `<!-- claims:begin -->` 与 `<!-- claims:end -->` 之间；重复投影只替换标记之间的内容，正文与 frontmatter 的 `attributes/sources` 保留原样（已有页面只重写正文并同步 `updated_at`）。`disputed` Claim 与 active Claim 同列并标注冲突对象；缺页实体按 glossary 标题/类型生成 `status: draft` 草稿页；投影后重建 `wiki/index.md` 并追加 `wiki/log.md`。
- **一个文档一个批次。** 正式摄入在一次提交里写入 `claims/*`、受影响页面、`index.md` 与 `log.md`，生成 `state/batches/batch-<ts>-ingest.json`（`kind: "ingest"`、`candidate_ids: []`、`doc_id`、`decision_ids`、`changed_pages`、`commit`）并追加 `ingest` 事件；写入异常时按快照恢复受影响文件。批次复用现有 `rollbackBatch`，`git revert` 同时撤销账本、决策、源状态、页面与日志。`--dry-run` 只返回将产生的决策，不写文件、不提交。
- **查询兼容。** `query()` 在有账本时于结果追加 `claims`、在 citation 追加 `claim_ids`；账本为空或无账本时返回空集合，答案抽取、其他字段与 24 条查询评测口径不变；未运行 ingest 的工作区 `npm run demo` 指标保持 14→16 页、22/24 命中、2 条 pending。

边界：只处理 `raw/index.json` 声明的实体属性级 Claim，不改写页面正文，不改 frontmatter 的 `attributes/sources`；`DISPUTE` 只标注不裁决；`rule` 抽取器依赖索引元数据或简单 `key: value` 行，不解析复杂表格/嵌套语义；`llm` 适配器只是可选路径，未配置密钥时明确失败，测试用注入的 `fetchImpl` 验证协议与校验而不访问网络。

## 14. 策略递归（v0.6）

为什么要有策略层？v0.5 让事实可以增量维护，但影响治理行为的参数——查询覆盖阈值、自动审核阈值与风险范围、置信度权重、候选与门禁限额——仍硬编码在代码里。直接改数值或改代码没有验证基线、没有审计、没有回滚路径，也无法把审核积压、交互缺口、账本状态与评测结果变成可验证的改进。v0.6 把参数收敛成**版本化策略包**，并用宪法层和冻结验证集约束递归本身。

- **策略工作区。** `.work/policy/` 保存宪法层 `constitution.json`、冻结验证集 `validation-set.json`、生效策略 `active.json` 与版本快照 `versions/<policy_id>.json`；候选策略在 `.work/state/policy-candidates/`，事件追加到 `.work/state/policy-events.jsonl`。`ensureWork` 为新工作区初始化或为旧工作区补建；`policy-config.mjs` 的 `loadActivePolicyConfig` 缺失时回退默认配置。默认策略各项数值与 v0.5 硬编码完全一致，所以不升级策略时行为不变。
- **宪法层不可改写。** `constitution-v1` 包含不变量（冻结真值不可改写、PageOps 白名单、保护页/门禁/回归/Git 审计、离线默认、高风险必须人工、拒绝门禁失败候选、策略变更必须验证与严格提升等）与参数边界 `knob_bounds`，checksum 为 `sha256(canonicalJson({invariants, bounds}))`。篡改宪法或提交越界配置（例如把 `high` 加入 `auto_risks`、关闭 `reject_gate_failed`、查询阈值低于 0.05、置信度权重和不为 1、未知配置项）都会被拦截；提案与接受阶段都不能绕过。
- **冻结验证集与纯函数评估。** 验证集由现有 `eval/queries.json` 与当前 store/query 计算 24 条查询用例，并内置 14 条审核边界用例（低/中/高风险、置信度边界、门禁失败与 approve/manual/reject 期望标签），带 canonical checksum；被篡改时加载、验证与接受全部失败且不写 Git 批次。`evaluatePolicyOnValidationSet` 输出查询/审核指标与综合分 `0.5*query_accuracy + 0.5*review_accuracy`；默认策略基线为 `query_accuracy=0.9583`、`review_accuracy=1`、`safety_violations=0`、`score=0.9791`。
- **严格提升门禁。** 候选综合分必须严格高于当前生效策略，且准确率类指标不下降、误答/漏答/安全违规不上升；任何自动通过但期望非 `approve` 的审核用例计为安全违规并拒绝。默认策略在验证集上已无严格提升空间，自动探索返回 `proposed=null` 而不是制造变更；历史落后策略（如查询阈值 0.25）可被 `propose --auto` 找到 0.15 的严格提升候选。候选在单参数邻域内探索查询阈值、审核阈值与风险范围，按综合分降序、配置改动距离升序、标签字典序选择。`collectPolicySignals` 聚合 review/interaction/candidate/claim/batch 摘要作为提案证据。
- **生命周期与回滚。** `proposePolicy` 只写候选文件，不改 Git；`validatePolicyCandidate` 产出 `validated` 或 `rejected` 与比较结果；`acceptPolicy` 校验候选已验证、父版本仍为 active 且验证集 checksum 匹配，然后写 active 与新版本快照、旧版本标记 `superseded`、追加 `wiki/log.md`、一次 `policy(...)` Git 提交、`kind:"policy"` 批次与 `policy_accept` 事件。`rollbackBatch` 直接复用：`git revert` 恢复 active/旧版本并移除新版本，日志冲突按现有逻辑处理，测试验证回滚后 `wiki/log.md` 无未提交残留。
- **运行期接入。** 查询覆盖阈值、自动审核阈值与风险范围、候选置信度权重与上限、门禁限额与备注最小长度、交互查询缺口阈值与备注最小长度均读取生效策略；高风险候选无论策略如何始终人工；旧工作区或缺策略文件时等同默认值。

边界：自动探索只做单参数邻域，不做在线学习、多参数组合搜索或远程策略分发；验证集规模有限，判定偏保守；策略包与宪法位于运行时 `.work/policy/`，宪法被篡改会拒绝加载；手动直接编辑 active 文件不会留下验证与批次审计，推荐 CLI/API 流程。

## 15. 结构递归（v0.7）

为什么要有结构层？账本与策略解决“事实怎么维护”和“治理参数怎么演进”，但工程师仍需要从整体看清知识库：有哪些领域、页面怎样聚类、事实处于什么状态。手工维护 overview/综述页会制造第二事实源，容易与页面和账本漂移，也难以审计与回滚。v0.7 只做**派生结构视图**：从页面、术语表与 Claim 账本确定性渲染，放在 `.work/views/`，不发明新事实、不写回 wiki。

- **视图内容。** `views/manifest.json` 记录 `structure_version`、`view_id`（`view-` + 源摘要哈希前缀）、`source_digest`、`policy_id`、`inputs`（页面/领域/社区/Claim 数与状态分布/实体数/来源数）、`files[{path,kind,sha256}]`、`generated_from`（页面 ids、claim ids、账本更新时间）与 `generated_at`。生成 `overview.md`（摘要与导航）、`domains/<domain>.md`（按一级标签分领域、按二级标签分子领域，列页面、解析后的链接与映射到的相关 Claim）、`communities.md`（页面链接权重 2、共享来源文档每篇 +1，保留权重 ≥ 2 的边取连通分量，按大小与页面 id 确定性编号）与 `synthesis.md`（按实体分组列出所有状态 Claim、值、来源 locator/引文、disputed/invalidated/superseded 说明与结构缺口提示；空账本明确说明）。
- **受管边界与确定性。** 每个 Markdown 视图以 `<!-- structure:managed:begin ... -->` 开头、以 `<!-- structure:managed:end -->` 结束，整文件由派生器管理；文件内容不含时间戳，`source_digest` 由规范化输入快照（页面字段、链接、Claim 全量状态与来源、实体元数据）经稳定序列化后哈希得到，同输入重建逐字节一致。
- **完整性与幂等。** `verifyStructureViews` 校验 manifest、文件存在性、sha256、清单外多余文件与路径安全，并比较当前输入摘要给出 `fresh`；被篡改时 `ok=false` 并列出问题，`build` 会检测到完整性失败并重建修复；源变化未重建时 `fresh=false` 提示过期。相同版本/摘要/视图 id 且完整时再次 `build` 返回 `changed=false/status=unchanged`，不重写文件、不追加日志、不新增 Git 提交或批次。
- **生命周期与回滚。** 有变化时全量重写 `views/`、追加 `wiki/log.md`（含 view_id、输入计数、源摘要与批次号）、一次 `structure(view-...): ...` Git 提交、写 `kind:"structure"` 批次（`candidate_ids: []`、`changed_pages: []`、`view_id`、`source_digest`、`files`、`commit`）与 `structure_build` 事件；写入异常时恢复视图目录与日志快照。复用 `rollbackBatch`：回滚最近一次结构构建恢复上一版 manifest 与文件，回滚首次构建删除 views；回滚后 `wiki/log.md` 无未提交残留。
- **隔离与 CLI。** `loadStore` 仍只读 `wiki/*.md`，`views/` 不进入索引、查询、检测器与评测；构建前后 14 个内容页、24 条查询 results/totals 与缺口集合不变；`ensureWork` 不自动生成视图。CLI `npm run structure -- build|status|verify`（缺省 `build`）支持 `--work`、`--json`、`--reviewer`，未知子命令与校验失败返回非零中文错误。

边界：结构视图是只读派生展示，不写回 wiki、不做新事实抽取或 LLM 摘要；领域与社区规则简单可解释，没有引入图数据库或复杂社区发现；不自动定时重建，需要显式命令；Claim 与页面映射不完整时在综合视图列出结构缺口提示而不隐藏。

## 16. 企业智能体（v0.8）

v0.5–v0.7 解决了"事实、策略、结构"三层递归，但整个系统还是离线确定性沙箱：文档只能来自本地 fixtures，策略只能被静态宪法约束，问答只能做 Top-1 抽取，治理循环要人一步步手动执行。v0.8 把它升级为**企业级自维护与外接指引驱动的自递归知识库智能体**，核心是把"人驱动"变成"系统自驱动"，同时保持所有离线路径可用。

- **可选 LLM 适配层（`llm-provider`）。** 统一支持商业 OpenAI 兼容接口（OpenAI / DeepSeek / 通义千问 / vLLM）与本地 Ollama（默认 `qwen2.5:14b`），带调用预算熔断（`LLM_BUDGET_EXCEEDED`）与无 Key 优雅降级。没有 Key、没有 Ollama、预算超限时，调用方明确降级到规则路径，离线功能与既有测试完全不受影响。
- **真实文档同步（`external-source-sync`）。** 这就是上一轮讨论的"导入机制"入口：`npm run sync` / `POST /api/sync` 从三类来源——腾讯 IMA 知识库（复用 `tools/ima-mcp/ima-client.mjs`，可注入 mock 测试）、在线 URL（Markdown/HTML/纯文本，HTML 自动转文本）、本地目录（Markdown/TXT）——把文档同步进 `raw/docs/` 并登记 `raw/index.json`。按内容 SHA-256 去重、变化自动递增版本，全部走 Git 留痕与可回滚批次。同步器只负责"文档到达 raw/"，抽取仍由 v0.5 的 `ingest` 负责，版本生效校验、证据定位、Claim 入账全部复用。
- **外接指引驱动策略（`guideline-policy`）。** `npm run guideline` / `POST /api/guideline/apply` 接受 URL / 本地 Markdown / JSON 指引，经确定性规则解析（`coverage_threshold`、`auto_threshold`、`allow_break` 指令行与"允许联网/高风险自动"等中文语义）更新企业策略，可显式打破 6 条 v0.7 规则（`OVERRIDABLE_V07_RULES`：离线默认、严格提升、KNOB 边界、指引授权的高风险自动审批（置信度 ≥ 0.92）、LLM 正文合成、动态评测集）。同时死守 `IMMUTABLE_TCB`：Git 留痕与 LIFO 回滚、指引原文落盘 `.work/policy/guidelines/` + SHA-256、门禁执行与突破清单审计日志——这三项任何指引都关不掉。
- **企业混合问答（`agent-query`）。** `npm run agent -- query` / `GET /api/query/agent`：混合召回（BM25 + 别名 + 链接 + 活跃事实账本）→ LLM 基于 Top-K 召回严格溯源合成 → 确定性引文防幻觉校验；任一引文未命中真实召回页判定 `llm_ungrounded_citation` 并整体降级为 v0.7 抽取式回答，`fallback_reason` 明确返回。
- **自递归闭环（`agent-loop`）。** `npm run agent -- run` / `POST /api/agent/run` 每轮执行"同步 → 指引更新策略 → 事实入账 → 规则检测 + LLM 语义反思 → 门禁审核与回归应用 → 结构视图重建 → 动态挑战集沉淀"，每轮独立 Git 批次与运行记录；无可应用变化时以 `converged_plateau` 早停，`max_cycles`（默认 2）兜底。低置信度提问与语义反思盲区沉淀到 `.work/eval/challenge-queries.json`（`CH-*` 去重编号），打破 v0.7 冻结评测集上限用于后续补全。

边界：LLM 与外部网络全部是可选能力，未配置时默认完全离线；`schedule.mode` 仍默认 `manual`，agent 不会自动启动；不做多租户、远程 Git、外部聊天渠道或生产级模型网关（沿用架构图演进方向，本轮不做）；高风险候选默认仍必须人工，只有指引明确授权且置信度达标才可自动审批并留痕。

## 17. 企业知识工作流（v0.9）

v0.8 让系统能自驱动，但入口仍然只有治理控制台：业务用户查不了、补不了；系统用户被「该不该替换」的决策淹没；缺资料时没有从「发现缺口」到「资料回传并入库」的闭环。v0.9 不新增事实源、不改治理链路，只补**角色、入口与协作**三层。

- **双角色（`enterprise-roles`）。** `business`（知识 Owner）能查、能补料、能认领；`system`（系统用户）能扫、能审、能应用、能回滚、能替换远程内容。角色来自 `.work/state/users.json`，未登记 actor 回落 `default_role`（默认 `system`），既有 CLI 与测试不受影响。所有治理动作带 `actor` + `role` 写审计；越权返回 `403 FORBIDDEN_ROLE`。默认 `system` 是给既有路径留的兼容后门，生产必须显式配置。
- **业务查询门户（`query-hmi`）。** `GET /portal` 是独立页面，所有用户都能查全量 Wiki，默认 `llm=0` 纯本地检索；每轮结果旁可直接发起资料补充。门户只渲染查与补，不渲染任何治理控件；控制台 `/` 保持系统用户专用。
- **全量扫描（`full-scan`）。** 每天定时 1 次 + 手动触发，串行分片（`shard_size 20`、`concurrency 1`）、每片落检查点、`--resume` 跳过「已完成且页哈希未变」的分片；时间窗口与页数预算超出时写 `stop_reason` 并置 `truncated`，不假装扫完。锁过期可接管并记录 `lock_takeover.reason`。完整扫描全量替换 `gaps.json`，部分扫描合并，`gap_diff` 区分 new / persistent / resolved。
- **决策窗口（`decision-window`）。** 三类状态 `auto_updated` / `manual_decision_required` / `still_missing` 只在单一投影里定义，控制台与 API 读同一份。门禁通过 + 回归无退化 + 置信度达阈值 → 自动写入**仅告知**；其余进决策窗口，`approve` / `reject`（强制原因）/ `modify` / `request-material` / `ignore` 五类动作。驳回已自动写入的条目会自动批量回滚并返回批次号。
- **资料补充（`business-user-material-request`）。** 状态机 `requested → notified → uploaded → validating → linked → closed`（任意阶段可 `cancelled`）。上传限 `docx/md/pptx/pdf/xlsx`、≤ 20 MB，服务端校验扩展名、大小、魔数、SHA-256，隔离存到 `.work/uploads/<request_id>/`；只做技术校验，内容正确性靠后续扫描发现。系统用户可代发起，业务视角与系统视角列表隔离。
- **联合知识库（`joint-knowledge-base`）。** 远程 RAG 原文证据层 + 本地 SAG 结构化索引层，检索融合、统一引用并标注来源。远程替换优先 API，不可用时人工替换并记录 `fallback_reason`；无论哪条路径，进入本地后都必须走 `sync → ingest → 候选 → 审核 → Git`。联合查询日志脱敏，只落问题哈希与计数。
- **通知与时限（并入 `decision-window` / `material-request` 规格）。** 邮件必选、IM 具备时启用；超时提醒、升级、认领、SLA 全流程落 `.work/state/notifications.jsonl`，话术平白，回答「要做什么 / 何时截止 / 不做会怎样」。

边界：角色是文件配置不是账号体系，`x-wiki-actor` 可伪造，仅供本机演示；**不做部门 / 车型 / 保密等级隔离**，门户开放全量范围；通知默认只记日志、不真发邮件；远程 RAG 的 API 侧需要真实对端，未配置时一律走人工替换；上传内容不做人工审核。

## 18. v0.1–v0.9 的取舍与已知问题

**做了**：确定性检测、结构化提案、按操作组合的确定性门禁、三态审核、批次 Git、回滚、评测、分组侧栏治理控制台、回归预检、默认手动的扫描计划与执行记录、交互日志、实时缺口、备注候选与缺口报告、v0.5 事实账本/可插拔抽取器/确定性对账/受管区块投影/摄入批次回滚、v0.6 宪法层/冻结验证集/严格提升策略生命周期与运行期接入、v0.7 派生结构视图/完整性校验/幂等重建/批次回滚、v0.8 可选 LLM 适配层/外部来源同步/外接指引动态策略/企业混合问答/自递归闭环、v0.9 双角色与审计守卫/业务查询门户/全量扫描分片与检查点/决策窗口三类状态/资料补充状态机与上传校验/远程 RAG 替换与降级/联合召回与脱敏日志。

**没做/刻意不做**：

- 不接真实文档源（避免把演示变成数据工程）。
- 不调用 LLM 生成/改写正文（先证明流程可信，再谈生成）。
- 不做多用户、权限、并发锁（本地单进程）；回归预检也没有并发保护。
- 不做系统级常驻调度/错过补跑；扫描锁只覆盖扫描本身，不覆盖审核与应用。
- 默认不接真实 LLM 深度检查；`weekly` 任务默认关闭，LLM 未配置时明确跳过。
- 不做交互归档/清理、反馈自适应扩查询集、外部聊天渠道、备注来源自动补全、多用户权限。
- 不做增量索引（14 页规模用全量重建更简单）。
- 不做策略在线学习、多参数组合搜索、远程策略分发或外部 LLM 调参；策略自动探索只覆盖单参数邻域并依赖冻结验证集严格提升。
- 不做结构视图写回 wiki、LLM 综述、图数据库或自动定时重建；结构层只做确定性派生展示。
- v0.9 不做真实账号体系、SSO、部门 / 车型 / 保密等级隔离、真实邮件与 IM 投递、上传内容人工审核；远程 RAG 的 API 侧依赖外部服务，未配置时只能人工替换。
- LLM 输出不稳定 → 引文必须过确定性校验、预算熔断、无源即降级；外部源内容不可信 → 仍需走 ingest 版本生效与门禁，指引只能突破白名单规则。
- 自动通过策略是演示值，不是生产策略；高风险候选始终必须人工。
- UI 无 CSRF/鉴权，仅供本机使用。

**已知误报**：未来版本提醒 1 条；设计上保留，用来展示门禁价值。

## 19. 如何验证

```bash
npm test
npm run demo
npm run serve     # http://127.0.0.1:8787
npm run schedule:plan
npm run scan -- --tier nightly --trigger manual
npm run ingest -- --doc coolant-spec-v2 --dry-run
npm run ingest -- --doc coolant-spec-v2
npm run ingest -- --all
npm run policy -- status
npm run policy -- propose --auto
npm run structure -- build
npm run structure -- status
npm run structure -- verify
npm run scan -- full                            # 全量扫描（可 --resume 续扫）
curl http://127.0.0.1:8787/portal              # 业务用户查询门户（需先 npm run serve）
curl http://127.0.0.1:8787/api/decision-window  # 决策窗口投影
openspec validate wiki-rsi-v0-1 --strict
openspec validate wiki-rsi-v0-2-regression-gate --strict
openspec validate wiki-rsi-v0-3-scan-schedule --strict
openspec validate wiki-rsi-v0-4-interaction-capture --strict
openspec validate wiki-rsi-v0-5-fact-recursion --strict
openspec validate wiki-rsi-v0-6-policy-recursion --strict
openspec validate wiki-rsi-v0-7-structure-recursion --strict
openspec validate wiki-rsi-v0-8-enterprise-agent --strict
openspec validate wiki-rsi-v0-9-enterprise-knowledge-workflow --strict
openspec validate --all --strict
```

测试覆盖：frontmatter 往返、中文分词、BM25、14 页加载与 2 条断链、24 条查询基线、15 条缺口与 14 条真值匹配、候选/门禁/三态审核、应用 16 页、连续两批回滚与重新应用、回归判定/阻断/放行、BOM 策略与缺基线策略、HTTP 控制台 API 与报告自动刷新、默认手动/计划纯函数/扫描锁/预算/增量/热加载/CLI、交互日志、低置信度缺口去重、追问上下文、备注候选、`APPEND_SECTION` 应用和交互 HTTP 闭环，v0.5 的账本初始化与旧工作区补建、rule/llm 抽取与无元数据回退、哈希幂等与未来版本过滤、六类决策与三级优先级、伪造引文/未知实体/路径越界拒绝、dry-run、受管区块人工正文与 frontmatter 保护、缺页草稿页、摄入批次回滚、查询 claim 引用与 CLI 参数校验，以及 v0.6 的宪法层初始化/篡改拦截/越界配置拒绝、冻结验证集校验和与默认基线评估、严格提升与安全违规拒绝、策略生命周期与 Git 批次回滚、自动探索保守选择、验证集篡改阻断、运行期查询/审核/门禁/备注阈值生效与高风险强制人工、策略 CLI；v0.7 的空账本结构构建、摄入后 Claim 与争议/失效状态展示、领域与社区确定性、受管边界、幂等重建、篡改校验与修复、结构批次回滚、CLI，以及构建不改变 wiki 页面与查询/检测基线的隔离断言；v0.8 的 LLM 适配与预算熔断、外部同步器（mock IMA/URL/本地去重版本递增）、外接指引与 TCB、混合问答溯源与无源降级、自递归闭环端到端收敛。

## 20. 后续版本建议

1. **v0.2 已完成**：回归预检、策略外置、阻断审计。
2. **v0.3 已完成**：默认手动的扫描计划、热加载、锁、运行记录、预算截断。
3. **v0.4 已完成**：交互日志、低置信度实时缺口、备注候选与 `APPEND_SECTION`、缺口报告和“缺口与交互”视图。
4. **v0.5 已完成**：Claim/Evidence/Decision 账本、rule/llm 可插拔抽取器、确定性对账、受管区块投影、摄入批次提交与回滚。
5. **v0.6 已完成**：版本化策略包、不可改写宪法层、冻结验证集与严格提升门禁、策略生命周期复用 Git 批次回滚、运行期读取生效策略。
6. **v0.7 已完成**：从页面/术语表/Claim 账本确定性派生 overview/领域/社区/综合视图到 `.work/views/`，manifest 校验、受管边界、幂等重建、批次回滚与 CLI。
7. **v0.8 已完成**：可选 LLM 适配层（OpenAI 兼容 + Ollama + 预算熔断 + 无 Key 降级）、外部来源同步（IMA/URL/本地 + SHA-256 去重 + 版本递增）、外接指引动态策略（6 条可突破规则 + TCB 死守）、企业混合问答（溯源合成 + 防幻觉降级）、自递归闭环（同步→指引→入账→反思→应用→结构重建→挑战集→早停）。
8. **下一步**：真实 Markdown 目录接入 + 增量索引、并发锁与批次幂等、多人审核与权限模型、审计导出、策略验证集冻结/开发集拆分、控制台智能体视图与策略版本对比、生产级模型网关与多租户。
