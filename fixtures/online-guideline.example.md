# 企业知识库自递归治理在线指引（示例）

本指引允许知识库智能体在企业生产模式下突破 v0.7 沙箱的部分静态限制（允许联网拉取文档与在线指引、放宽参数边界、启用 LLM 语义合成问答与动态挑战集），但**严禁关闭 Git 审计与回滚机制**。

```json policy
{
  "governance_mode": "enterprise",
  "rationale": "启用企业在线自递归模式：放宽检索覆盖阈值与批次上限，开启 LLM 语义审校与动态挑战集",
  "config_patch": {
    "query": {
      "coverage_threshold": 0.12
    },
    "review": {
      "auto_threshold": 0.62
    },
    "gates": {
      "max_batch": 35
    }
  },
  "rule_overrides": {
    "offline_by_default": false,
    "policy_change_strict_improvement": false,
    "knob_bounds_relaxed": true,
    "high_risk_auto_with_guideline": false,
    "allow_llm_body_synthesis": true,
    "allow_dynamic_eval_set": true
  },
  "agent_patch": {
    "max_cycles": 3,
    "max_llm_calls": 30,
    "semantic_detect_enabled": true,
    "llm_query_synthesis": true,
    "stop_on_plateau": true
  }
}
```
