---
id: stabilizer-bushing
title: 稳定杆衬套
type: entity
aliases: [稳定杆衬套, 衬套]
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
    locator: 5.2.1 衬套
    effective: 2026-10-01
  - doc_id: bench-log-1128
    version: v1.0
    status: active
    locator: 台架记录 11-28
    effective: 2026-11-20
attributes:
  - key: torque_nm
    value: 45
    scope: front
    state: active
    sources: [dfmea-003]
conflicts: []
---
# 稳定杆衬套

## 核心结论
稳定杆衬套标准拧紧扭矩 45 N·m；旷量超过 1.5 mm 或出现橡胶裂纹时必须更换。异响排查顺序见 [[chassis-noise-troubleshooting]]。

## 证据与适用条件
数据来自底盘 DFMEA 5.2.1 与 2026-11-28 台架异响日志，适用于前悬架稳定杆。

## 变更记录
- 2026-12-08 补充台架记录来源
