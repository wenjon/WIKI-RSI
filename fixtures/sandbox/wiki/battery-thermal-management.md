---
id: battery-thermal-management
title: 电池热管理
type: concept
aliases: [电池热管理, 电池冷却]
tags: [热管理, 电池]
status: active
confidence: high
doc_version: 2
valid_from: 2026-08-01
valid_to:
updated_at: 2026-12-01
protected: false
sources:
  - doc_id: battery-thermal-005
    version: v1.3
    status: active
    locator: 2.1 冷却回路
    effective: 2026-08-01
attributes:
  - key: coolant_temp_target
    value: 25°C
    scope: all
    state: active
    sources: [battery-thermal-005]
  - key: alarm_threshold_celsius
    value: 60
    scope: all
    state: active
    sources: [battery-thermal-005]
conflicts: []
---
# 电池热管理

## 核心结论
电池热管理通过冷却液回路把电芯温度控制在 25°C 目标附近；冷却液入口温度高于 35°C 时请求降功率。报警分级见 [[thermal-runaway-warning]]。

## 证据与适用条件
依据电池热管理设计指南 2.1 节，适用于液冷电池包；环境温度低于 -10°C 时目标温度允许上浮 5°C。

## 变更记录
- 2026-12-01 补充低温条件
