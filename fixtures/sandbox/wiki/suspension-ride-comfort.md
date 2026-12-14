---
id: suspension-ride-comfort
title: 悬架舒适性评价
type: rule
aliases: [悬架舒适性, 舒适性评价]
tags: [底盘, 舒适性]
status: active
confidence: medium
doc_version: 2
valid_from: 2026-09-15
valid_to:
updated_at: 2026-11-30
protected: false
sources:
  - doc_id: chassis-ride-004
    version: v2.0
    status: active
    locator: 3.1 主观评价
    effective: 2026-09-15
attributes:
  - key: impact_harshness_limit
    value: 2.5
    scope: all
    state: active
    sources: [chassis-ride-004]
conflicts: []
---
# 悬架舒适性评价

## 核心结论
悬架舒适性按冲击强度、余振收敛与顶胶安装质量三项评价；顶胶安装面间隙≤0.5 mm 时主观评分应不低于 7 分。复现步骤参考 [[chassis-noise-troubleshooting]]。

## 证据与适用条件
适用于 MQB 平台前悬架调校阶段；具体间隙检查方法以 [[减震器顶胶安装]] 作业指导为准（该页尚待补充）。

## 变更记录
- 2026-11-30 调整评价维度描述
