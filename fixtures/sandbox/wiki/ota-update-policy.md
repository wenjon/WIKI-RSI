---
id: ota-update-policy
title: OTA 升级策略
type: rule
aliases: [OTA, 整车升级]
tags: [电子电气, OTA]
status: active
confidence: high
doc_version: 2
valid_from: 2026-10-15
valid_to:
updated_at: 2026-12-05
protected: false
sources:
  - doc_id: ota-policy-007
    version: v2.0
    status: active
    locator: 2.3 失败回滚
    effective: 2026-10-15
attributes:
  - key: rollback_window_minutes
    value: 30
    scope: all
    state: active
    sources: [ota-policy-007]
conflicts: []
---
# OTA 升级策略

## 核心结论
OTA 升级失败后在 30 分钟窗口内自动回滚到上一稳定版本；回滚期间车辆保持可驾驶但禁用新功能。升级前的电量要求见 [[battery-thermal-management]]。

## 证据与适用条件
依据 OTA 策略 2.3 节，适用于座舱与智驾域控制器；低压蓄电池电量低于 30% 时禁止启动升级。

## 变更记录
- 2026-12-05 补充低压电量条件
