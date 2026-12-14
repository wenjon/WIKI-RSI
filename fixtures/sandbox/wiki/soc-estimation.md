---
id: soc-estimation
title: SOC 估算
type: concept
aliases: [SOC 估算, 荷电状态估算]
tags: [电子电气, 电池]
status: active
confidence: high
doc_version: 2
valid_from: 2026-11-01
valid_to:
updated_at: 2026-12-06
protected: false
sources:
  - doc_id: soc-safety-006
    version: v1.2
    status: active
    locator: 3.2 估算精度
    effective: 2026-11-01
attributes:
  - key: soc_accuracy_threshold
    value: 3%
    scope: all
    state: active
    sources: [soc-safety-006]
conflicts: []
---
# SOC 估算

## 核心结论
SOC 估算在全温区内的精度要求为 ±3%，采用安时积分与开路电压修正；低温下允许放宽到 ±4%。显示策略见 [[soc-display-policy]]。

## 证据与适用条件
依据 SOC 安全规范 3.2 节，适用于三元锂电池包。

## 变更记录
- 2026-12-06 补充低温放宽条件
