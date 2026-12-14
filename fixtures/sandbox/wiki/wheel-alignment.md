---
id: wheel-alignment
title: 四轮定位参数
type: rule
aliases: [四轮定位, 定位参数]
tags: [底盘, 定位]
status: active
confidence: high
doc_version: 2
valid_from: 2026-09-15
valid_to:
updated_at: 2026-10-20
protected: false
sources:
  - doc_id: chassis-ride-004
    version: v2.0
    status: active
    locator: 4.2 定位参数
    effective: 2026-09-15
attributes:
  - key: camber_deg
    value: -0.5
    scope: front
    state: active
    sources: [chassis-ride-004]
conflicts: []
---
# 四轮定位参数

## 核心结论
前轮外倾角标准值 -0.5°，前束角 0.1°；定位前需确认 [[suspension-ride-comfort]] 相关悬架件无松动。

## 证据与适用条件
参数来自底盘调校规范 4.2 节，适用于 MQB 平台量产状态。

## 变更记录
- 2026-10-20 初始版本
