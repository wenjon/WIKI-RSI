# Spec Delta

## Purpose

把知识库的 Claim 与页面转成可审阅的业务产出与可分发的知识包，同时保证它们只是派生视图，不成为第二事实源或绕过门禁的写入通道。

## ADDED Requirements

### Requirement: 三类业务产出是派生视图

选型建议、演进路线与量化评估报告 MUST 落在 `.work/views/deliverables/`，带 manifest 与 checksum，可幂等重建；每项结论、矩阵单元格与评分 MUST 回溯到 Claim 或页面定位。

#### Scenario: 证据不足只列缺口
- **WHEN** 某维度缺少可引用证据
- **THEN** 产出把该格列为缺口，不给出来源不明的结论

#### Scenario: 产物不写回事实源
- **WHEN** 生成任意业务产出后检查工作区
- **THEN** `wiki/` 与 `claims/` 无变化，产出只作为派生视图存在

### Requirement: 评估标准版本化且受人工接受

评估标准 MUST 存入版本化文件，变更 MUST 经策略式验证与人工接受，旧报告在标准变化后 MUST 标 `stale=true`，重新生成前不得引用。

#### Scenario: 标准变更使旧报告失效
- **WHEN** 修改评估维度权重并接受新版本
- **THEN** 既有报告被标记 `stale`，引用时给出失效原因

#### Scenario: 回滚恢复上一版标准
- **WHEN** 回滚评估标准的 Git 批次
- **THEN** 标准恢复上一版，相关报告可重新生成

### Requirement: AI 知识包可复现且按 ACL 过滤

知识包 MUST 包含 manifest、Claim、页面、术语与链接数据；每条 Claim MUST 携带来源定位、引文哈希、来源空间、权威等级、状态与源版本指针；导出 MUST 幂等并按空间 ACL 过滤。

#### Scenario: 未授权空间不导出
- **WHEN** 以某角色导出知识包且其无权访问某子空间
- **THEN** 该空间的 Claim 与页面不出现，manifest 记录过滤依据

#### Scenario: 源变化后包失效
- **WHEN** 知识包生成后源 Claim 发生变更
- **THEN** 旧包被标 `stale`，不当作最新事实源

### Requirement: 技能包只含受控能力

技能包 MUST 由知识包、工具 schema、输出模板与示例确定性生成，带 manifest 与版本摘要；MUST NOT 内置写入、审批、绕过门禁或携带密钥；源摘要变化后 MUST 同步失效。

#### Scenario: 技能包无写路径
- **WHEN** 检查生成的技能包内容
- **THEN** 只包含查询、引用与资料补充等受控动作，不含写入 `wiki/` 或审批能力

#### Scenario: 版本绑定可复现
- **WHEN** 同一源摘要连续导出两次
- **THEN** 两次产物逐字节一致，manifest 指向相同 `source_digest / commit`
