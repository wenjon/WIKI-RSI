---
id: hvac-defog-policy
title: 除霜策略
type: rule
aliases: [除霜策略, 除雾]
tags: [热管理, 空调]
status: active
confidence: medium
doc_version: 1
valid_from: 2025-10-01
valid_to: 2026-09-30
updated_at: 2026-09-01
protected: false
sources:
  - doc_id: hvac-policy-2025
    version: v1.0
    status: superseded
    locator: 3.1 自动除霜
    effective: 2025-10-01
attributes:
  - key: auto_defog_temp_threshold
    value: 3°C
    scope: all
    state: active
    sources: [hvac-policy-2025]
conflicts: []
---
# 除霜策略

## 核心结论
车外温度低于 3°C 且车内湿度高于 80% 时自动开启除霜，风量 70%，出风温度 45°C。逻辑与 [[battery-thermal-management]] 的热管理请求存在联动。

## 证据与适用条件
依据 2025 版空调策略 3.1 节；2026 年 10 月起新版本将阈值调整为 5°C。

## 变更记录
- 2026-09-01 初始版本
