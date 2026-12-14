---
id: sunroof-policy
title: 天窗控制策略
type: rule
aliases: [天窗]
tags: [电子电气, 车身]
status: active
confidence: high
doc_version: 2
valid_from: 2026-11-01
valid_to:
updated_at: 2026-12-10
protected: false
sources:
  - doc_id: policy-009
    version: v2.1
    status: active
    locator: 3.2 天窗控制
    effective: 2026-11-01
attributes:
  - key: anti_pinch_force_n
    value: 100
    scope: all
    state: active
    sources: [policy-009]
conflicts: []
---
# 天窗控制策略

## 核心结论
天窗支持遥控与语音开启，防夹力阈值 100 N；车速高于 120 km/h 时禁止全开。天窗排水与 [[can-bus-timeout]] 无直接关联。

## 证据与适用条件
依据车身控制策略 3.2 节，适用于全景天窗车型。

## 变更记录
- 2026-12-10 初始版本
