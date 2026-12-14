---
id: shock-absorber-mount
title: 减震器顶胶
type: entity
aliases: [减震器顶胶, 顶胶]
tags: [底盘, 悬架]
status: active
confidence: high
doc_version: 2
valid_from: 2026-10-01
valid_to:
updated_at: 2026-12-08
protected: false
sources:
  - doc_id: dfmea-003
    version: v3.0
    status: active
    locator: 5.2.2 顶胶
    effective: 2026-10-01
  - doc_id: bench-log-1128
    version: v1.0
    status: active
    locator: 台架记录 11-28
    effective: 2026-11-20
attributes:
  - key: gap_mm
    value: 0.5
    scope: front
    state: active
    sources: [dfmea-003]
conflicts: []
---
# 减震器顶胶

## 核心结论
减震器顶胶安装面间隙不得超过 0.5 mm；出现裂纹或与车身敲击声时按 [[chassis-noise-troubleshooting]] 的顺序先排查衬套再检查顶胶。

## 证据与适用条件
依据底盘 DFMEA 5.2.2 与台架异响日志，适用于前悬架麦弗逊结构。

## 变更记录
- 2026-12-08 补充间隙限值
