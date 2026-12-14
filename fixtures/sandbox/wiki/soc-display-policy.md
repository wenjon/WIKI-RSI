---
id: soc-display-policy
title: SOC 显示策略
type: rule
aliases: [SOC 显示]
tags: [电子电气, 座舱]
status: active
confidence: medium
doc_version: 1
valid_from: 2026-10-01
valid_to:
updated_at: 2026-11-25
protected: false
sources:
  - doc_id: soc-display-guideline-008
    version: v1.0
    status: active
    locator: 2.2 显示精度
    effective: 2026-10-01
attributes:
  - key: soc_accuracy_threshold
    value: 5%
    scope: all
    state: active
    sources: [soc-display-guideline-008]
conflicts: []
---
# SOC 显示策略

## 核心结论
仪表 SOC 显示按 ±5% 的体验精度做平滑，避免短时跳变；剩余 20% 时进入低电量提示并推荐充电。估算依据见 [[soc-estimation]]。

## 证据与适用条件
依据 SOC 显示体验指南 2.2 节，适用于座舱仪表与中控屏。

## 变更记录
- 2026-11-25 初始版本
