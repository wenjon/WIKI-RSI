---
id: coolant-spec
title: 冷却液规格
type: rule
aliases: [冷却液, 冷却液规格]
tags: [热管理, 冷却液]
status: active
confidence: medium
doc_version: 1
valid_from: 2025-12-01
valid_to: 2026-09-30
updated_at: 2026-08-15
protected: false
sources:
  - doc_id: coolant-spec-v1
    version: v1.0
    status: superseded
    locator: 2.0 规格
    effective: 2025-12-01
attributes:
  - key: coolant_type
    value: G12++
    scope: all
    state: active
    sources: [coolant-spec-v1]
conflicts: []
---
# 冷却液规格

## 核心结论
整车冷却液使用 G12++ 规格，冰点 -40°C；更换周期 4 年或 8 万公里。加注前确认 [[battery-thermal-management]] 回路已排空。

## 证据与适用条件
依据旧版冷却液规格 2.0 节，仅适用于 2026 年 9 月前生产的车型。

## 变更记录
- 2026-08-15 初始版本
