---
id: thermal-runaway-warning
title: 热失控报警
type: rule
aliases: [热失控报警, 热失控预警]
tags: [热管理, 安全]
status: active
confidence: high
doc_version: 2
valid_from: 2026-06-01
valid_to:
updated_at: 2026-12-02
protected: false
sources:
  - doc_id: thermal-safety-002
    version: v2.1
    status: active
    locator: 4.3 报警阈值
    effective: 2026-06-01
attributes:
  - key: alarm_threshold_celsius
    value: 55
    scope: all
    state: active
    sources: [thermal-safety-002]
conflicts: []
---
# 热失控报警

## 核心结论
电芯温度达到 55°C 触发一级热失控报警，10 秒内未回落则升级为二级并切断高压。报警后的热管理动作见 [[battery-thermal-management]]。

## 证据与适用条件
阈值来自热安全规范 4.3 节；温度采样为模组内最高值，采样周期 1 秒。

## 变更记录
- 2026-12-02 更新采样说明
