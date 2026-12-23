# Tasks

本 change 交付**设计基线、规格与“不改就无法继续”的轻量前置修复**；五个阶段的实现分别由后续独立 change 承接（见文末 Workflow follow-up）。每阶段一个 change、独立验收、前一阶段测试全绿才进入下一阶段。

## 1. 设计正文与规格定稿

- [x] 1.1 将 `docs/V1.0.0_SUBRECURSIVE_KB.md` 纳入 Git 并确认头部状态为「设计草案 · 评审修订版」，验证：`git ls-files docs/` 含该文件且 `read` 首段与修订清单一致
- [x] 1.2 规格与设计通过严格校验，验证：`openspec validate wiki-rsi-v1-0-subrecursive-kb --strict` 通过
- [x] 1.3 校对设计正文中全部 `§` 交叉引用无悬空，验证：脚本提取 61 个标题与 42 个引用集合，差集为空

## 2. v0.9 文档与残留清理

- [x] 2.1 删除 v0.9 与 v0.8 change 中 16 处行尾 `*** End Patch`，验证：`grep -rn "\*\*\* End Patch" openspec/changes/wiki-rsi-v0-8-enterprise-agent openspec/changes/wiki-rsi-v0-9-enterprise-knowledge-workflow` 无输出
- [x] 2.2 更新 v0.9 `design.md` 的 Context/Non-Goals，改为“已实现、tasks 53/53”，验证：文件内不再出现「尚未进入代码实现」「不实现任何代码」
- [x] 2.3 统一权限矩阵：业务用户可创建资料请求（本人为 owner），service 可代发起，验证：v0.9 `design.md`、`docs/V0.9.0_ENTERPRISE_WORKFLOW.md` 与 `serve.mjs` 行为描述一致
- [x] 2.4 统一采纳率口径文档：区分候选采纳率与决策窗口采纳率，验证：v0.9 文档 §7 与 `ops-metrics`/`metrics.mjs` 口径说明一致
- [x] 2.5 在 v0.9 文档补注降级事实（远程 RAG `supported:false`、通知 builtin 仅记录、二进制仅登记），验证：三处注记可在文档中检索到

## 3. 前置修复（不改则后续无法开工）

- [x] 3.1 `GET /api/scan/full/checkpoint` 增加治理守卫，验证：新增测试断言无权限角色返回 403，既有扫描测试全绿
- [x] 3.2 `POST /api/material-requests` 增加角色/归属约束，验证：非法角色与非法 owner 被拒，正常路径仍成功
- [x] 3.3 上传接口校验 `request_id` 归属（非 delegated 时必须本人），验证：越权上传测试返回 403，delegated 路径通过
- [x] 3.4 修复后跑全量回归，验证：`npm test` 120/120 通过，`npm run demo` 仍为 16 页、22/24 查询命中、2 条 pending

## 4. 阶段变更登记

- [x] 4.1 （阶段 A1 启动时执行）为阶段 A1 建立独立 change 并在其中引用本 change 的 `evolution-ledger`、`space-auth` 规格，验证：`openspec validate <a1-change> --strict` 通过 —— 已建立 `wiki-rsi-v1-0-a1-evolution-ledger-auth`（`skip_specs: true`，验收以任务 + 测试为准），2026-12-23 `openspec validate --all --strict` 12/12 通过；A1 实现状态见该 change 的 `tasks.md`
- [x] 4.2 在 `docs/V1.0.0_SUBRECURSIVE_KB.md` §15 标注每个阶段对应的 change 名称，验证：§15 映射表五阶段齐全且与 proposal 能力清单一致 —— 2026-12-23 已建阶段 A2 change `wiki-rsi-v1-0-a2-real-baseline-smartness` 并按 §15 A2 条目实现、验收
- [x] 4.3 更新 README 的版本与能力说明（不得把未实现命令写成已提供），验证：README 已标注「v1.0 设计已提交、实现未开始」，命令清单未新增未实现命令

## 5. 集成校验

- [x] 5.1 全量回归与 OpenSpec 全量校验，验证：`npm test` 120/120 通过、`openspec validate --all --strict` 11/11 通过
- [x] 5.2 复核所有改动只涉及文档、公开守卫与归属校验，未回退任何既有测试断言，验证：`git diff --numstat -- tests/` 为 27/0（纯新增），改动文件清单与勾选任务对应

## Workflow follow-up

- 阶段 A1 实现完成后归档对应 change，并把 `proposal` 的状态从「设计完成」推进为「已实现」。
- 阶段 A2/B/C/D 各自建立独立 change，引用本 change 的规格；A3 相关任务只做接口与单测，不进入任何阶段验收。
- 归档本 change 前，确认 `docs/V1.0.0_SUBRECURSIVE_KB.md` 与七个规格之间无冲突引用。
