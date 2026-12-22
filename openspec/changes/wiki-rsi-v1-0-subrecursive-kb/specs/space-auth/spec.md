# Spec Delta

## Purpose

为多空间知识库提供可失败的本地认证、根级账号权威与空间级授权矩阵，使“人类授权”“职责分离”不再建立在可伪造的请求头上。

## ADDED Requirements

### Requirement: 认证模式按启用条件失败关闭

系统 MUST 支持 `auth.mode=demo|local`，缺省为 `demo`；`demo` 仅在“未启用子空间、仅监听 localhost、未配置外部挂载”三条同时成立时可用，否则启动 MUST 失败并提示切换 `local`。

#### Scenario: 子空间迫使切换认证
- **WHEN** 工作区存在已注册子空间而 `auth.mode=demo`
- **THEN** 启动失败并返回明确原因，不进入可服务状态

#### Scenario: 非本机监听被拒绝
- **WHEN** 以非 localhost 地址启动且 `auth.mode=demo`
- **THEN** 启动失败；改为 `local` 并通过 `auth check` 后才可监听

### Requirement: 根账号表是唯一权威

账号、角色与空间 ACL MUST 只存在于根 `users.json`，结构 MUST 为 `actors[]` 加 `spaces{}` 映射；子空间目录下的 `users.json` MUST 被判为非法并被忽略。

#### Scenario: 子空间本地账号表非法
- **WHEN** 子空间目录中存在 `users.json`
- **THEN** 审计报告 `SPACE_ACL_LOCAL_TABLE`，鉴权只读取根表

#### Scenario: v0.9 扁平表迁移
- **WHEN** 读取只含扁平 `actors` 的 v0.9 `users.json`
- **THEN** 迁移为根空间授权并写入 `migrated_from`，重复执行结果一致

### Requirement: 会话与变更防护

`local` 模式 MUST 通过登录换取带固定 TTL 的 HttpOnly 会话，所有变更接口 MUST 校验 CSRF token；CLI MUST 从环境变量读取 token，任何路径 MUST NOT 打印或落盘密钥值。

#### Scenario: 缺 CSRF 的写请求被拒
- **WHEN** 已登录会话发起变更请求但缺少或篡改 CSRF token
- **THEN** 返回 403 并记录审计事件，目标数据不变

#### Scenario: 会话过期
- **WHEN** 会话超过 TTL 后发起任意经鉴权请求
- **THEN** 返回 401，要求重新登录

### Requirement: 单一鉴权点与默认拒绝

所有写操作 MUST 先经 `authorize(actor, action, space)` 判定角色与空间 ACL，再执行路径边界检查；未授权写 MUST 被拒绝并记录 actor、space、action 与结果。

#### Scenario: 业务用户越权写
- **WHEN** `business` 角色对未授权空间发起候选应用
- **THEN** 请求被拒绝且审计记录包含空间与动作，数据不变

#### Scenario: CLI 写操作无法解析身份
- **WHEN** CLI 写命令的 actor 无法解析到根账号表
- **THEN** 命令拒绝执行写入，只读命令仍可用

### Requirement: 职责分离

生成候选的自动流程 MUST NOT 批准策略、元知识或跨空间冲突裁决；此类动作 MUST 由具备对应空间管理权限的人类操作者完成，驳回与回滚 MUST 保留理由与审计。

#### Scenario: 系统角色尝试自动批准
- **WHEN** 自动流程尝试批准改变生成行为的元知识
- **THEN** 动作被拒绝并记审计，候选保持待决状态
