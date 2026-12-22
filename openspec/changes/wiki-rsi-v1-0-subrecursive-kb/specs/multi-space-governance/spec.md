# Spec Delta

## Purpose

定义多个空间同时存在时的治理投影、冲突裁决与动作路由，使根库能统一呈现待办而不复制各空间权威数据。

## ADDED Requirements

### Requirement: 根决策窗口是派生投影

根决策窗口 MUST 按请求遍历各空间并合并其待办，为每条补 `space_id` 与类型前缀 `c:/g:/xc:/m:`；MUST NOT 生成合并后的权威 `decision-window.json`。

#### Scenario: 投影跨空间待办
- **WHEN** 请求 `space=all` 且多个空间存在待决候选与缺口
- **THEN** 返回合并视图，每条带来源空间与类型前缀，且工作区不新增合并文件

#### Scenario: 投影规模护栏
- **WHEN** 空间数超过 `spaces.projection_max_spaces`
- **THEN** 返回 `truncated=true` 并要求按空间筛选或分页

### Requirement: 动作按空间路由

决策动作 MUST 从条目 id 解析 `space_id`，在该空间执行并先过空间 ACL；根库 MUST NOT 直接改写其他空间的队列文件。

#### Scenario: 裁决落到目标空间
- **WHEN** 操作者对某个子空间条目执行 `approve` 并指定 `target_space_id`
- **THEN** 只在该空间生成候选并进入其审核队列，其他空间队列不变

### Requirement: 跨空间冲突是 N 元对象

同一 `logical_key` 下存在两个及以上不同归一化值时，系统 MUST 生成一个含 `members[]` 的冲突条目，`priority` 只影响排序与推荐，MUST NOT 改写任何 Claim 状态。

#### Scenario: 三个空间同键异值
- **WHEN** 三个空间对同一 `logical_key` 给出三个不同值
- **THEN** 产生一条含三个成员的冲突条目，推荐来源唯一，冲突 id 与成员顺序无关

#### Scenario: 同值视为佐证
- **WHEN** 多个空间对同一键给出相同值
- **THEN** 只做来源多样性展示，不合并账本、不产生冲突条目

### Requirement: 裁决产生候选而非直接改值

冲突或决策项的 `approve` MUST 记录审计并在目标空间生成候选，经既有门禁与审核后应用；冲突状态 MUST 只能由“候选应用后重建冲突消失”推进为 `resolved`。

#### Scenario: 批准后出现待审候选
- **WHEN** 操作者批准一条冲突裁决
- **THEN** 目标空间出现 pending 候选，冲突状态保持未解决直至候选应用

### Requirement: 扫描扇出逐空间持锁

跨空间扫描 MUST 串行遍历目标空间，逐空间获取该空间的扫描锁，并额外持根级扇出锁防止并行扇出；锁被占用时 MUST 跳过该空间并记录 `skipped_locked`，不中断其余空间。

#### Scenario: 单空间锁被占用
- **WHEN** 某子空间的扫描锁未过期
- **THEN** 该空间被跳过并记 `skipped_locked`，其余空间继续扫描

#### Scenario: 预算双层限制
- **WHEN** 根级总预算与单空间预算同时生效
- **THEN** 实际执行取更小者，并在 `stop_reason` 记录预算来源

### Requirement: 权威数据边界

账号、调度与空间注册 MUST 只在根库权威；缺口、候选、待办、资料请求、扫描锁与批次 MUST 各空间自有；根库 MUST NOT 复制这些权威数据。

#### Scenario: 子空间自建调度被拒
- **WHEN** 子空间目录存在 `schedule.json`
- **THEN** 审计标记非法并忽略，调度只读取根库配置

### Requirement: 批次清单与仓库边界

一次应用 MUST 生成精确文件清单并只提交清单内路径，清单路径的 realpath MUST 落在对应 owned 空间内；并发应用 MUST 被锁串行化，回滚 MUST 整批进行。

#### Scenario: 清单外文件被拒
- **WHEN** 应用候选时出现清单外的路径或符号链接逃逸
- **THEN** 批次被拒绝，仓库状态不变

#### Scenario: 并发应用被串行化
- **WHEN** 两个应用同时尝试写同一仓库
- **THEN** 后到者等待或失败并记录锁事件，不发生交错提交
