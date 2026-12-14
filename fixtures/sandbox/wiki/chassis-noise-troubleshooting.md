---
id: chassis-noise-troubleshooting
title: 底盘异响排查
type: rule
aliases: [悬架异响, 底盘异响]
tags: [底盘, 异响]
status: active
confidence: high
doc_version: 3
valid_from: 2026-10-01
valid_to:
updated_at: 2026-12-10
protected: false
sources:
  - doc_id: dfmea-003
    version: v3.0
    status: active
    locator: 5.2 异响排查
    effective: 2026-10-01
attributes:
  - key: inspection_order
    value: 稳定杆衬套→减震器顶胶→减震器本体
    scope: all
    state: active
    sources: [dfmea-003]
conflicts: []
---
# 底盘异响排查

## 核心结论
底盘异响按"稳定杆衬套 → 减震器顶胶 → 减震器本体"顺序排查：先路试复现并记录工况，再举升检查衬套旷量与顶胶裂纹。排查记录见 [[stabilizer-bushing]] 与 [[shock-absorber-mount]]。旧版流程仍被引用在 [[hvac-defog-policy-v1]]。

## 证据与适用条件
适用于 MQB 平台前悬架，来源为底盘 DFMEA 5.2 节。稳定杆衬套扭矩按 45 N·m 复核；顶胶安装面间隙≤0.5 mm。

## 变更记录
- 2026-12-10 初始版本，来源 DFMEA v3.0
