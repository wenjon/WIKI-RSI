# 设计：阶段 A2 真实基线、AI 知识包与智能成长最小版

本设计是 A2 实现的权威契约。实现与测试不得偏离 D1–D10；若必须偏离，先改本文并说明理由。

## D0 通用约束

- 纯 Node ESM `.mjs`，零新增 npm 依赖；时间用 ISO 字符串注入（函数接受 `now = new Date().toISOString()` 选项，便于测试确定性）。
- 所有派生结果只读：不写 `wiki/`、`claims/`、`raw/`、Git 批次；修复仍走候选 → 门禁 → 审核。
- 所有 JSON 落盘用 `state.mjs` 的 `writeJson`；写派生视图前 `mkdirSync(dir,{recursive:true})`。
- 默认零额外文件：不调用新命令时不得创建 `eval/reports/real/`、`views/smartness/`、`views/knowledge-pack/`。
- 所有报告/视图带 `schema_version`、`checksum`（`sha256:<hex>`）、`generated_at`、`source_digest`（当前 Git HEAD，取不到则为 `null`）与 `limitations: string[]`。
- 任何「样本不足」必须显式 `status:'insufficient_data'`，不得用 0 或空数组冒充完整。
- 中文 UI 文案；错误用 `Error` 且 `error.code` 为稳定字符串（见各节）。

## D1 双轨评测工作区（`src/lib/eval-workspace.mjs`）

导出：

```js
export const EVAL_TRACKS = ['sandbox', 'real'];
export const DEGRADATION_LEVELS = ['L0', 'L1', 'L2', 'L3'];
export function resolveEvalWorkspace(baseWorkDir, options = {}) -> {
  track: 'sandbox' | 'real',
  requested: 'sandbox' | 'real' | absolute path string,
  target_work_dir: absolute path,
  target_exists: boolean,
  has_corpus: boolean,      // 目标存在 wiki/ 且 loadStore 能解出至少 1 个页面
  has_queries: boolean,     // 目标存在 eval/queries.json
  has_gap_labels: boolean,  // 目标存在 eval/real/gap-labels.json 且 checksum 校验通过
  has_selection_tasks: boolean,
  degradation_level: 'L0'|'L1'|'L2'|'L3',
  limitations: string[],
}
export function evaluateWorkspace(baseWorkDir, options = {}) -> report // 见下
export function writeEvalReport(baseWorkDir, report) -> {json_path, markdown_path}
export function loadEvalReport(baseWorkDir, {track='sandbox'} = {}) -> report|null
```

解析规则：
- `options.workspace` 缺省或 `'sandbox'` → 目标 = `baseWorkDir`，`track='sandbox'`。
- `'real'` → 目标 = `baseWorkDir/real`（不存在也不报错，按 L3 处理）。
- 其他字符串 → 视作路径：`path.resolve(options.cwd ?? process.cwd(), workspace)`；`track='real'`。
- 路径含 `..` 或解析后为根目录 → 抛 `Error`，`code='EVAL_WORKSPACE_INVALID'`。

降级判定（只在 `track='real'` 有意义；sandbox 恒为 `L0`）：
- 无目标目录、无 `wiki/`、页面数 0 → `L3`，`status='pending_validation'`。
- 有语料 + 有查询 → 至少 `L2`。
- 冻结盲标通过 → `L1`。
- 冻结盲标 + 选型任务都通过 → `L0`。

`evaluateWorkspace` 报告（写入 `baseWorkDir/eval/reports/<track>/latest.json` 与 `latest.md`，同时写带时间戳副本 `<YYYYMMDDTHHMMSSZ>.json`）：

```json
{
  "schema_version": "wiki-rsi-eval-report/1",
  "track": "sandbox|real",
  "workspace_path": "绝对路径",
  "generated_at": "ISO",
  "source_digest": "git HEAD 或 null",
  "degradation_level": "L0..L3",
  "status": "complete|pending_validation|insufficient_data",
  "sample_size": {"pages":0,"claims":0,"queries":0,"gap_labels":0,"selection_tasks":0},
  "queries": {"total":0,"hit":0,"hit_rate":0,"coverage_gaps":0,"details":[]},
  "gap_labels": {"status":"complete|insufficient_data|pending_validation","precision":null,"recall":null,"fpr":null,"positives":0,"negatives":0,"splits":{}, "checksum":null},
  "selection_tasks": {"status":"complete|insufficient_data|pending_validation","evidence_presence":null,"missing_evidence":[],"expert_consistency":null,"checksum":null},
  "metrics_source": "reports/final.json|eval/reports/real/...|none",
  "limitations": ["..."],
  "checksum": "sha256:..."
}
```

- sandbox：复用现有 `loadStore/loadGlossary/loadQueries/evaluateQueries` 与 `reports/final.json` 的 totals，`status='complete'`；不得写 `reports/final.json`。
- real 有查询：对目标工作区跑同样的查询评测；`queries.details` 只保留 `query_id/hit/coverage_gap`。
- checksum 计算：对报告去掉 `checksum`、`generated_at`、`source_digest` 后的 canonical JSON 取 `sha256:`。
- `writeEvalReport` 原子写（临时文件 + rename），`latest.md` 含轨道、降级、样本、限制与复跑命令。

CLI（改 `src/commands/eval.mjs`）：
- 无参数 = 现有行为（沙箱评测，写 `state/eval-latest.json`，打印表格与 totals），不得破坏既有测试。
- `--workspace sandbox|real|<path>` 或 `--report` 时：调用 `evaluateWorkspace`，写报告，打印摘要（轨道/降级/状态/样本/限制）；退出码：`pending_validation` 仍为 0，但 stderr 提示「真实语料未接入」。
- `--json` 打印报告 JSON。
- `--freeze-labels --workspace <path> --labels <file>`：读取原始 labels JSON，调用 `freezeGapLabels` 写 `<path>/eval/real/gap-labels.json` 并打印 checksum。

## D2 盲标缺口集（`src/lib/gap-labels.mjs`）

文件：`<targetWorkDir>/eval/real/gap-labels.json`

```json
{
  "schema_version": "wiki-rsi-gap-labels/1",
  "version": 1,
  "space_id": "root",
  "frozen_at": "ISO",
  "checksum": "sha256:...",
  "split": {"train": 0, "holdout": 0},
  "labels": [
    {"label_id":"L01","gap_type":"broken_link","page_id":"p1","entity":"e1",
     "expected":"positive","split":"holdout","annotator":"a1",
     "evidence":{"doc_ids":["doc1"],"quotes":["..."]},"notes":""}
  ]
}
```

- `expected` 仅 `positive|negative`；`split` 仅 `train|holdout`；`gap_type` 与检测器输出一致（至少 `broken_link|missing_claim|contradiction|coverage_gap`）。
- `positive` 表示「确实存在该缺口」，`negative` 表示「该位置不应报缺口」（反例）。
- checksum 计算：对 `{schema_version,version,space_id,split,labels}` canonical JSON 求 sha256；`frozen_at` 与 checksum 不参与。`freezeGapLabels(targetDir, {labels, actor, now})` 校验后写文件并返回 `{path, checksum, counts}`。
- `loadGapLabels(targetDir)`：缺文件返回 `null`；schema/枚举/重复 `label_id`/`checksum` 不符抛 `Error`，`code` 分别为 `GAP_LABELS_INVALID`、`GAP_LABELS_CHECKSUM_MISMATCH`。
- `scoreGapLabels(labelsDoc, {predictions})`：`predictions` 为 `state/gaps.json` 的 `gaps` 数组（字段 `gap_id/gap_type/page_id/entity/...`）。匹配键 = `gap_type + '\u0000' + (page_id ?? '') + '\u0000' + (entity ?? '')`；positive 命中为 TP，positive 未命中 FN，negative 命中 FP，negative 未命中 TN。
  - 输出 `{status, precision, recall, fpr, positives, negatives, tp, fp, fn, tn, splits:{train:{...},holdout:{...}}}`；`positives < 5 || negatives < 5` → `status='insufficient_data'`，指标 `null`。
  - FPR 在 negatives=0 时为 `null`，不得写 0。

## D3 真实选型任务（`src/lib/selection-tasks.mjs`）

文件：`<targetWorkDir>/eval/real/selection-tasks.json`

```json
{"schema_version":"wiki-rsi-selection-tasks/1","version":1,"frozen_at":"ISO","checksum":"sha256:...",
 "tasks":[{"task_id":"T01","intent_class":"compare|lookup|decision|quantitative|procedure",
   "question":"...","required_evidence":["page:chassis-noise-troubleshooting","claim:<claim_id>"],
   "expected_next_action":"answer|ask_clarification|request_material|escalate","split":"train|holdout",
   "expert_conclusion":"可选文本"}]}
```

- 证据引用格式：`page:<page_id>` 或 `claim:<claim_id>`；其他前缀 → `SELECTION_TASKS_INVALID`。
- checksum 同 D2 规则（去 `frozen_at/checksum`）。
- `freezeSelectionTasks(targetDir,{tasks,actor,now})`，`loadSelectionTasks(targetDir)`，`scoreSelectionTasks(doc,{store,claims,answers})`：
  - `evidence_presence` = 存在的证据引用数 / 总引用数（按任务平均再按总体）。
  - `missing_evidence` 列出缺失引用与任务。
  - 若 `answers`（`{task_id: {next_action, cited_evidence[]}}`）未提供 → `expert_consistency=null`、`status='insufficient_data'`；提供时计算 `next_action` 一致率与引用覆盖率。
  - 任务数 < 3 → `insufficient_data`。

## D4 AI 知识包（`src/lib/knowledge-pack.mjs`）

`buildKnowledgePack(workDir, options={})` → 内存包：

```json
{"schema_version":"wiki-rsi-knowledge-pack/1","pack_id":"kp_<source digest 前 12 位>","space_id":"root",
 "generated_at":"ISO","source":{"commit":"...","claims_version":0,"pages":0,"claims":0,"glossary":0},
 "items":{
   "claims":[{"claim_id","logical_key","entity","key","scope","value","status","evidence_grade",
              "qualifiers":{}, "validity":{}, "evidence_refs":[doc_id...], "stale":false,"disputed":false,
              "relations":[]}],
   "pages":[{"page_id","title","type","version","updated_at","body_md","sources":[],"links":[page_id...],
             "stale":false,"disputed":false}],
   "glossary":[{"id","title","type","surface_forms":[],"summary"}],
   "links":[{"from":"p1","to":"p2","kind":"page|claim"}]
 },
 "counts":{"claims":0,"pages":0,"glossary":0,"links":0},
 "acl":{"space_id":"root","filtered":false,"denied_spaces":[]},
 "limitations":[]}
```

- 默认只导出 `root` 空间；若 `options.spaceId !== 'root'`：无认证上下文时 `authorize` 拒绝 → `Error` `code='FORBIDDEN_SPACE'`（本阶段不实现多空间导出，显式失败优于静默空包）。
- Claim 条目只拷贝白名单字段，不复制原始引文全文；`stale = status in ['superseded','invalidated']`，`disputed = status==='disputed'`。
- 页面按 `page.id` 字典序，Claim 按 `claim_id` 字典序，glossary 按 `id`，links 按 `from,to`；保证同输入同输出（除 `generated_at`）。
- `exportKnowledgePack(workDir, options={})`：写 `<workDir>/views/knowledge-pack/current/` 下 `claims.jsonl`（每行一个 JSON）、`pages.jsonl`、`glossary.json`、`links.json`、`manifest.json`。
  - `manifest.json` 含 `schema_version/pack_id/space_id/generated_at/source_digest/counts/checksum/files[{path,sha256,bytes}]/stale_count/disputed_count/acl/limitations`。
  - `checksum` = 对 `files` 各文件 sha256 按 `path` 字典序拼接后再 sha256。
  - 重建同输入时 `files` checksum 必须一致（`generated_at` 只写 manifest 不改文件字节）。
- `verifyKnowledgePack(workDir, {packPath})`：默认 `views/knowledge-pack/current`；重算文件与 manifest，返回 `{ok, checksum, actual, issues[], stale_count, disputed_count}`；问题码 `PACK_MISSING|PACK_MANIFEST_INVALID|PACK_CHECKSUM_MISMATCH|PACK_FILE_MISSING|PACK_FILE_EXTRA`。
- `invalidateKnowledgePack` 不实现自动失效；`stale` 标记靠 Claim 状态与页面 `updated_at`，`verify` 对比 `source.commit` 与当前 HEAD 不一致时给 `PACK_SOURCE_DRIFT` 警告（`ok` 仍 true）。

CLI `src/commands/export.mjs`：`node src/commands/export.mjs knowledge-pack [--verify] [--space root] [--json] [--work <dir>]`；`--verify` 只校验现有包（缺包 exit 1），默认重建并打印路径/条目/checksum/漂移计数。

## D5 能力问题库（`src/lib/competency.mjs`）

文件：`.work/state/competency-questions.json`

```json
{"schema_version":"wiki-rsi-competency-questions/1","version":1,"checksum":"sha256:...",
 "questions":[{"cq_id":"CQ01","space_id":"root","question":"...",
   "intent_class":"lookup|compare|decision|quantitative|procedure",
   "required_evidence":["page:<id>","claim:<id>","entity:<id>"],
   "scope":"...","priority":"high|medium|low","split":"train|holdout|online",
   "source":"real_task|blind_label|owner|intel",
   "linked_claims":[],"answer_grade":"complete|partial|missing","version":1}]}
```

- `validateCompetencyQuestion(q,{existingIds})` 校验字段与枚举、`required_evidence` 前缀、`cq_id` 唯一；返回规范错误列表（不抛）。
- `seedCompetencyQuestionsFromQueries(workDir)`：从 `eval/queries.json` 生成 `CQxx`，`source='real_task'`（评测查询不是真实任务，seed 时标 `source='blind_label'`? 采用规则：若查询有 `expected_pages` 则 `source='real_task'`，只用于占位）；`answer_grade` 先按覆盖矩阵计算。
- `coverageMatrix(workDir, {spaceId, split})`：逐 CQ 解析证据引用：page 存在 store、claim 存在 claims、entity 存在 glossary；全部存在=complete，部分=partial，全缺=missing；输出 `{schema_version, checksum, spaces, questions:[{...answer_grade, missing_evidence}], summary:{total,complete,partial,missing,coverage_rate}}`；空问题集 `status='insufficient_data'`。
- 写盘用 `writeCompetencyQuestions`；覆盖矩阵输出 `views/smartness/competency.json`（同 checksum 规则，去 generated_at）。

## D6 知识健康、知识债与问题待办（`src/lib/health.mjs`、`src/lib/question-backlog.mjs`）

`diagnoseKnowledgeHealth(workDir,{spaceId,now})` 检查（全部确定性、只读）：

| 类型 | 触发 | severity |
| --- | --- | --- |
| `uncovered_cq` | CQ `answer_grade=missing` | high |
| `single_source_claim` | active Claim 的 `evidence_refs` 去重后 < 2 | medium |
| `disputed_claim` | Claim `status='disputed'` | high |
| `stale_claim` | Claim `status in superseded/invalidated` 且仍有 active 页面引用 | high |
| `orphan_page` | 页面无出链且无入链且无 Claim 引用 | low |
| `duplicate_claim` | 同 `logical_key` 有 >1 条 active Claim | high |
| `term_conflict` | 同一 normalized 别名映射到 >1 个 glossary 实体 | medium |
| `oversized_page` | `body_md.length > 4000` | low |
| `broken_link` | `state/gaps.json` 中 `gap_type='broken_link'` | high |

每条：`issue_id = 'KH_' + sha256(type + '\u0000' + key).slice(0,10)`；`{type,severity,evidence_refs,suggested_action,related_cq,impact(1-5),urgency(1-5),cost(1-5),priority_score=(impact*urgency)/cost, system_degradation:false}`。

系统降级（`system_degradation:true`，不进入知识债排序）：真实语料未接入（`eval/reports/real` 不存在或 L3）、LLM 未配置、外部连接器关闭。写 `views/smartness/health.json`：`{schema_version, checksum, generated_at, space_id, issues, debt:[{issue_id,rank,priority_score}], system_degradation:[], summary:{types:{},severity:{high,medium,low},total}}`；按 `priority_score desc, issue_id asc` 排序；`checksum` 不含 `generated_at`。

`buildQuestionBacklog(workDir,{spaceId,limit=20,now,cooldown_days=7,expiry_days=30})`：
- 输入 = health issues（uncovered_cq / disputed / stale / term_conflict / duplicate）+ gaps 中未关闭条目；每条生成 `question_candidate`：`{question_id:'QB_'+sha8, source_type, related_ids, question, priority, signature:sha256(type+subject), impact, uncertainty, reuse, cost, created_at, expires_at, cooldown_until}`。
- 去重：同 `signature` 只留 `priority` 最高的一条；配额 `limit`；已忽略的 `views/smartness/question-backlog-state.json` 中 `ignored[signature]={reason,ignored_at}` 要排除并支持 `--ignore <signature> --reason`? 本阶段只读取状态文件，CLI 不提供写忽略（避免自动改库）；状态文件不存在视为空。
- 写 `views/smartness/question-backlog.json`，`checksum` 不含 generated_at；空集 `status='empty'`。

## D7 自测（`src/lib/quiz.mjs`）

- `generateQuiz(workDir,{spaceId,now,limit=20})`：从 CQ（complete/partial）、active Claim、页面确定性抽样（按 id 排序取前 N）；每题隐藏证据 locator：公开题只含 `{quiz_id,question,intent_class,split,choices?,masked_evidence_count}`；答案写 `answers.json`（含 `required_evidence`, `source_refs`, `checksum`）。公开目录 `eval/competency/<YYYY-MM-DD>/quiz.json` + `answers.json`（answers 的 checksum 写 public manifest，公开题不含证据 id）。
- `runQuiz(workDir,{quizPath,answersPath,now})`：用 `query(store, glossary, searchIndex, q, {k:3})` 检索；命中任一 required 证据=pass；证据在库但未命中=`retrieval_failure`；证据不在库=`coverage_missing`；无法加载=`scorer_error`；输出 `{schema_version,checksum,total,passed,failed,by_failure:{coverage_missing,retrieval_failure,synthesis_failure,scorer_error}, details}` 写 `views/smartness/quiz-report.json`。不写回 Claim。

## D8 记分卡（`src/lib/scorecard.mjs`）

`buildSmartnessScorecard(workDir,{spaceId,now})` → `views/smartness/scorecard.json`：

```json
{"schema_version":"wiki-rsi-smartness-scorecard/1","generated_at":"...","checksum":"...","source_digest":"...",
 "space_id":"root","dimensions":{
  "coverage":{"status":"complete|insufficient_data","capability_coverage":0,"uncovered_cq":0,"sample_size":0,"source":"views/smartness/competency.json"},
  "grounding":{"status":"...","disputed_claims":0,"stale_claims":0,"broken_links":0,"sample_size":0},
  "retrieval":{"status":"...","hit_rate":0,"top3_recall":null,"coverage_gap_rate":0,"sample_size":0,"source":"eval/reports/sandbox/latest.json"},
  "task_success":{"status":"insufficient_data","value":null,"reason":"真实选型任务未接入或未提供系统输出"},
  "questioning":{"status":"complete","backlog_count":0,"adopted_rate":null},
  "learning":{"status":"...","retained_rate":null,"sample_size":0}},
 "limitations":[]}
```

- 不输出单一综合分；`insufficient_data` 明确原因。checksum 不含 `generated_at`。

## D9 术语索引（`src/lib/terms.mjs`）

`rebuildTermIndex(workDir,{now})` → `views/smartness/terms.json`：

```json
{"schema_version":"wiki-rsi-term-index/1","checksum":"...","generated_at":"...",
 "terms":[{"normalized":"...","surface_forms":["..."],"refs":[{"type":"glossary|claim|page","id":"..."}],
           "conflict":false,"conflicts":[]}],
 "summary":{"terms":0,"conflicts":0,"claims_linked":0}}
```

- 来源：`glossary.json` 的 `entities`（id/title/surface_forms）+ active Claim 的 `entity/key/value` 字段 + 页面 title/aliases（页面别名可参与索引但只读）。
- normalized = 小写、全角转半角、去首尾空白、压缩空白；同一 normalized 出现 >1 glossary 实体 = conflict。
- `ingest` 命令在 ingest 成功后调用 `rebuildTermIndex`；重建失败只 `console.warn` 并继续（不阻塞摄入）。`smartness diagnose` 也重建。

## D10 CLI / 测试 / 边界

- `package.json` 新增 `"export": "node src/commands/export.mjs"`、`"smartness": "node src/commands/smartness.mjs"`；`test` 追加 `tests/a2-eval-track.test.mjs tests/knowledge-pack.test.mjs tests/smartness.test.mjs`。
- `src/commands/smartness.mjs`：
  - `diagnose [--space root] [--json]`：重建术语索引 + 健康诊断 + 问题待办，打印摘要。
  - `quiz [--json]`：生成并运行自测，打印通过率与失败分类。
  - `report [--space root] [--json]`：生成记分卡并打印各维度状态。
  - 未知子命令 exit 1；`--work` 支持测试用临时工作区。
- 测试必须覆盖：L3 不伪造指标、L2/L1/L0 判定、checksum 篡改失败、盲标不足 insufficient_data、报告轨道分离、知识包幂等/校验/漂移、CQ schema 与覆盖矩阵、健康诊断检出预埋缺陷、问题待办去重/配额、自测遮蔽与分类、记分卡 insufficient_data、术语冲突、ingest 后术语索引生成、默认零文件。
- 不实现：HTTP 端点、多空间导出、LLM 改写、自动调参、真实语料随仓库分发。
