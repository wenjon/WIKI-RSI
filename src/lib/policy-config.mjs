import { readJson, workPaths } from './state.mjs';

export const DEFAULT_POLICY_CONFIG = Object.freeze({
  review: {
    auto_threshold: 0.7,
    auto_risks: ['low', 'medium'],
    reject_gate_failed: true,
  },
  query: {
    coverage_threshold: 0.15,
  },
  confidence: {
    weights: {
      evidence_score: 0.45,
      attribution_coverage: 0.35,
      self_consistency: 0.2,
    },
  },
  candidates: {
    max_candidates: 20,
    per_type_limit: 8,
  },
  gates: {
    max_per_page: 3,
    max_batch: 20,
    note_min_length: 8,
  },
});

export function clonePolicyConfig(config = DEFAULT_POLICY_CONFIG) {
  return JSON.parse(JSON.stringify(config));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function mergePolicyConfig(base, patch) {
  const merged = clonePolicyConfig(base);
  if (!isPlainObject(patch)) return merged;
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(merged[key])) {
      merged[key] = mergePolicyConfig(merged[key], value);
    } else {
      merged[key] = isPlainObject(value) ? clonePolicyConfig(value) : (Array.isArray(value) ? [...value] : value);
    }
  }
  return merged;
}

/** 运行时兜底：缺字段时补齐默认值，保证旧工作区与默认策略行为一致。 */
export function normalizePolicyConfig(config) {
  if (!isPlainObject(config)) return clonePolicyConfig(DEFAULT_POLICY_CONFIG);
  return mergePolicyConfig(DEFAULT_POLICY_CONFIG, config);
}

export function loadActivePolicyConfig(workDir) {
  if (!workDir) return clonePolicyConfig(DEFAULT_POLICY_CONFIG);
  const pack = readJson(workPaths(workDir).policyActiveFile, null);
  if (!pack || !isPlainObject(pack.config)) return clonePolicyConfig(DEFAULT_POLICY_CONFIG);
  return normalizePolicyConfig(pack.config);
}
