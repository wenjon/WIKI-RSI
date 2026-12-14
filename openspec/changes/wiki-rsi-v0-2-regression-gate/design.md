# Design

## 背景

v0.1 的 `applyApprovedBatch()` 先写页面并提交，再由调用方 `recomputeFinalReport()` 重算终态；没有“应用前预演”。v0.2 目标：在正式提交前发现指标回归，并把它变成可配置、可审计的阻断条件。

## 决策

### D1：用隔离副本预演，而不是事后回滚

方案：`fs.cpSync(workDir, tempDir, { recursive: true })` 复制工作区（含内部 `.git`），在临时目录调用 v0.1 同一套 `applyApprovedBatch()` 与 `recomputeFinalReport()`，读取临时目录的 `reports/final.json`，再与正式工作区当前指标比较。预检结束删除临时目录。

理由：
- 与事后“先提交再回滚”相比，正式 Git 历史不会出现有害提交，候选状态也不会经历 applied→approved 抖动。
- 完全复用真实应用与真实评测逻辑，预检数值不是估算。
- `.work` 只有几 MB，复制与重算成本远低于人工回滚成本。

代价：每次应用多一次复制 + 一次评测；数据规模变大后需要改为 Git worktree 或内存快照，v0.2 保持简单。

### D2：以“当前最新终态”为参照

参照顺序：`reports/final.json` → `reports/baseline.json`；两者都没有时按策略 `require_baseline`（默认 `true`）拒绝应用。
- 已有应用批次时，用上一次终态（final）作为当前值，避免每次都与最初基线比较而掩盖连续下降。
- 首次应用前只有基线，此时以基线为参照，允许正常改善。
- 预检结果中的 `before`/`after` 都是指标根对象的字段，不使用格式化后的百分比文本。

### D3：策略文件与默认值

`state/policy.json`：

```json
{
  "regression": {
    "enabled": true,
    "metrics": ["query_hit_rate", "repair_rate"],
    "tolerance": 0,
    "require_baseline": true,
    "directions": {
      "false_positives": "lower",
      "coverage_gaps": "lower",
      "pending_count": "lower"
    }
  }
}
```

- 默认方向为 `higher`；显式 `lower` 表示数值越小越好。
- `tolerance` 为绝对容差：`after < before - tolerance`（higher）或 `after > before + tolerance`（lower）才算回归。
- 未知指标跳过并进入 `ignored` 列表；缺失指标跳过并进入 `missing`，不阻断。
- `ensureWork()` 只在 `state/policy.json` 不存在时写默认值，不覆盖用户配置。

### D4：比较函数与错误语义

`detectRegression(before, after, policy)` 纯函数，返回：

```json
{
  "checked": true,
  "passed": false,
  "policy": {...},
  "metrics": [
    {"name":"query_hit_rate","before":0.917,"after":0.833,"delta":-0.084,"direction":"higher","regressed":true}
  ],
  "regressions": [...],
  "ignored": [...],
  "missing": [...]
}
```

`applyWithRegressionGate()` 先预检，未通过时抛出 `code=REGRESSION_BLOCKED` 的错误，`error.regression` 携带上述结构。错误消息只写简短中文和指标名，完整数值放在结构化字段，供 UI/API 展示。

### D5：入口统一

- `demo.mjs`、`commands/apply.mjs`、`serve.mjs` 的 `/api/apply` 改调 `applyWithRegressionGate()`。
- `applyApprovedBatch()` 保留为低层原语，供 pipeline 单测与预检调用；不能直接从 UI/CLI 调用它绕过预检。
- `POST /api/apply`：`REGRESSION_BLOCKED` → HTTP 409；其他错误保持 400。
- 通过预检后，`applyApprovedBatch` 的批次记录新增 `regression` 字段；成功响应返回 `batch.regression`。
- 事件：阻断写 `regression_blocked`，放行写 `regression_pass`；真实应用的 `apply` 事件保持原样。
- `recomputeFinalReport()` 在正式应用后照旧刷新报告；预检副本内的报告只用于读取，不复制回正式工作区。

### D6：UI

- 应用按钮调用 `/api/apply`，收到 409 时读取 `error.regression`，toast 展示“回归预检未通过：查询命中率 91.7% → 83.3%”。
- 变更历史卡片读取批次 `regression` 字段，显示“回归预检通过”与关键指标；阻断不生成批次，事件流可见。
- 策略文件不提供在线编辑（避免本地控制台成为配置攻击面）；README 说明修改 `state/policy.json` 后重启服务。

## 风险与取舍

- [复制工作区含 `.git` 开销] → 当前 demo 数据只有几 MB；后续可换 `git worktree`，预检接口不变。
- [预检与正式应用之间状态被外部修改] → 本地单人演示；v0.2 不加并发锁，文档明确“单人本地”。
- [指标持平就放行可能掩盖长期退化] → 容差默认 0 且比较当前终态；策略可改成更高阈值或增加指标。
- [策略被误配为未知指标] → 未知/缺失指标跳过并记录，避免误阻断；但 `metrics` 全为空时预检视为 `checked=false`，放行并记录。
- [预检失败但用户仍想应用] → v0.2 不提供强制绕过；确有需要时改策略或修候选，保留审计一致性。

## 测试计划

- 单元：`detectRegression` 覆盖 higher/lower、容差、缺失/未知指标。
- 集成：临时 demo 工作区批准一条候选；自定义策略令预检“回归”，确认抛出 `REGRESSION_BLOCKED`、页面数不变、候选仍 approved、无新批次、事件存在；默认策略下同一工作区预检通过并应用，页面 16→17、报告 applied_count 13。
- HTTP：server 测试在临时 `--work` 走真实 demo，审核后 apply 成功；另测策略阻断返回 409（可通过注入策略文件）。
- 手工：浏览器点击应用，观察预检通过 toast；修改策略制造阻断，确认 UI 显示指标而非通用错误。
- 全量 `npm test` 与 `openspec validate --all --strict`。

## 迁移

- 已运行过的 `.work` 下次 `ensureWork` 自动补 `state/policy.json`；旧批次没有 `regression` 字段，UI 按“未记录”处理。
- `npm run demo` 重置后自动走新门禁；预期页面数、查询命中与修复率不变（预检放行）。

## 实现自查与修复（2026-12-14）

| 发现 | 处理 |
| --- | --- |
| demo 首次应用时 `reports/baseline.json` 要到流程末尾才写，预检读不到参照 | 允许 `applyWithRegressionGate` 接收调用方已算好的 `referenceMetrics`；预检副本缺基线时用该指标补一份临时 `baseline.json` |
| Windows 编辑器保存 `state/policy.json` 可能带 UTF-8 BOM，`JSON.parse` 失败后静默落回默认策略，阻断策略失效 | `readJson` 统一剥离开头 BOM；新增 BOM 策略单测 |
| UI 只显示服务端 `error` 文本，409 的前后指标对非技术用户不可读 | API 层保留结构化 `details`；应用拦截 toast 显示“未决候选数 2 → 1”这类可读对比，并说明候选仍保持待应用 |
| 回归阻断会写 `regression_blocked` 事件，但正式 Git HEAD、页面、候选状态和批次目录必须不变 | 单测逐项断言 HEAD、页面数、候选状态、批次数量；阻断只追加事件 |
| 旧批次没有 `regression` 字段，历史卡片可能误显示 | UI 区分“未记录（v0.1 旧批次）”和“预检未启用” |
| 预检复制整个工作区（含内部 `.git`）会多一次 IO 与评测 | 当前数据只有几 MB，接受；设计已记录后续换 `git worktree`/内存快照 |
