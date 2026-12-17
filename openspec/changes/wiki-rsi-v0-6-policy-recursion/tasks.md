# Tasks

## 1. 策略配置与宪法层

- [x] 1.1 新增 `src/lib/policy-config.mjs`：冻结默认配置、克隆/合并/规范化与 `loadActivePolicyConfig`；验证默认值与 v0.5 硬编码一致且策略文件缺失时回退默认
- [x] 1.2 在 `state.mjs` 增加 `.work/policy/`、候选与事件路径，`ensureWork` 调用 `ensurePolicyWorkspace` 初始化并兼容旧工作区；验证重建策略目录后 active 配置、验证集 checksum 与 wiki 内容不变
- [x] 1.3 实现 `buildConstitution`/`validateConstitution`/`loadConstitution`：不变量、`KNOB_BOUNDS`、canonical checksum 与篡改检测；验证修改不变量或 checksum 后加载/校验抛出 `宪法层校验失败`
- [x] 1.4 实现 `validatePolicyConfig`：阻断 `auto_risks` 含 `high`、`reject_gate_failed=false`、阈值越界、权重非法、未知配置项；验证全部被拦截

## 2. 冻结验证集与策略评估

- [x] 2.1 实现 `buildValidationSet`/`loadValidationSet`：生成 24 条查询用例与 14 条审核边界用例并计算 checksum；验证篡改任一用例后加载抛出 `策略验证集校验和失败`
- [x] 2.2 实现纯函数 `evaluatePolicyOnValidationSet`：输出查询/审核指标与综合分；验证默认策略基线 `query_accuracy=0.9583`、`review_accuracy=1`、`safety_violations=0`、`score=0.9791`
- [x] 2.3 实现 `comparePolicyEvaluations`：严格提升、禁止指标回退、安全违规检测；验证更保守查询阈值被拒、`auto_threshold=0.65` 产生安全违规被拒

## 3. 策略生命周期与运行期接入

- [x] 3.1 实现 `policyIdFor`/`proposePolicy`/`proposeAutoPolicy`：配置未变化拒绝；自动探索单参数变体按得分降序、改动距离升序选择严格提升候选；验证默认策略无候选而历史落后策略可自动恢复
- [x] 3.2 实现 `validatePolicyCandidate` 与 `acceptPolicy`：候选状态机、父版本仍 active 校验、验证集 checksum 校验、active/versions 写入、旧版本 `superseded`、`wiki/log.md` 与 Git 提交、`kind:"policy"` 批次与事件；验证接受后被 `rollbackBatch` 恢复且日志无残留
- [x] 3.3 实现 `collectPolicySignals` 与 `getPolicyStatus`/版本/候选列表；候选记录聚合审核、交互、候选、账本与批次信号
- [x] 3.4 接入运行期：`query.mjs` 覆盖阈值、`review.mjs` 阈值/风险范围、`candidates.mjs` 权重与上限、`gates.mjs` 限额与备注最小长度、`interactions.mjs` 阈值与备注最小长度；验证历史宽松/严格策略切换后行为随生效策略变化且默认行为不变

## 4. CLI 与测试

- [x] 4.1 新增 `src/commands/policy.mjs` 与 `package.json` 的 `policy` 脚本，支持 `status/list/propose/validate/accept`、`--changes/--auto/--candidate/--work/--json`；验证非法 JSON、宪法拦截与 rejected 候选返回非零中文错误
- [x] 4.2 新增 `tests/policy.test.mjs` 覆盖初始化/篡改/评估/严格提升/生命周期/回滚/验证集篡改/运行期审核与门禁/CLI，并加入 `npm test`
- [x] 4.3 更新 `package.json` 版本、描述与测试列表；更新 `README.md` 与 `docs/DESIGN-NOTES.md` 的 v0.6 说明与命令示例

## 5. 验证

- [x] 5.1 运行全量测试（含 core/pipeline/regression/server/schedule/interaction/fact/policy/structure），确认全部通过
- [x] 5.2 在临时工作区运行 demo 基线检查，确认页面数、查询命中、覆盖缺口、修复率等指标未被破坏
- [x] 5.3 执行 `openspec validate wiki-rsi-v0-6-policy-recursion --strict` 与 `openspec validate --all --strict`，确认通过
- [x] 5.4 确认真实 `.work` 工作区未被本轮策略测试修改，且未执行 Git commit/push

## Workflow follow-up

- 实现与验证完成后，按项目流程归档本变更。
- v0.7 结构递归作为下一变更单独交付。
