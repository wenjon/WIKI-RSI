---
id: can-bus-timeout
title: CAN 总线超时排查
type: rule
aliases: [CAN 超时, 总线超时]
tags: [电子电气, 总线]
status: active
confidence: high
doc_version: 1
valid_from: 2026-07-01
valid_to:
updated_at: 2026-11-10
protected: false
sources:
  - doc_id: ee-architecture-001
    version: v1.0
    status: active
    locator: 6.4 总线超时
    effective: 2026-07-01
attributes:
  - key: timeout_ms
    value: 200
    scope: all
    state: active
    sources: [ee-architecture-001]
conflicts: []
---
# CAN 总线超时排查

## 核心结论
CAN 报文 200 ms 未收到即判定超时；排查顺序为供电、终端电阻、线束与网关路由。网关路由配置见 [[ota-update-policy]] 的升级通道说明。

## 证据与适用条件
依据电子电气架构 6.4 节，适用于动力 CAN 与底盘 CAN。

## 变更记录
- 2026-11-10 初始版本
