import fs from 'node:fs';
import path from 'node:path';
import { workPaths, readJson, writeJson } from './state.mjs';
import { readCandidates, updateCandidate } from './candidates.mjs';
import { loadActivePolicyConfig } from './policy-config.mjs';

export const REJECT_REASONS = [
  'insufficient_evidence',
  'attribute_mismatch',
  'redundant_wording',
  'duplicate',
  'gate_failed',
  'other',
];

export const REJECT_REASON_LABELS = {
  insufficient_evidence: '证据不足',
  attribute_mismatch: '属性错配',
  redundant_wording: '表述冗余',
  duplicate: '重复提案',
  gate_failed: '门禁未通过',
  other: '其他',
};

export function loadCandidate(workDir, candidateId) {
  const file = path.join(workPaths(workDir).staging, `${candidateId}.json`);
  if (!fs.existsSync(file)) throw new Error(`候选不存在: ${candidateId}`);
  return readJson(file);
}

export function recordReview(workDir, candidateId, { verdict, reason = null, reviewer = 'ui:local', modified_value = null }) {
  if (!['approve', 'reject', 'modify'].includes(verdict)) {
    throw new Error(`非法审核结论: ${verdict}`);
  }
  if (verdict === 'reject' && !REJECT_REASONS.includes(reason)) {
    throw new Error('驳回必须选择合法原因');
  }
  if (verdict === 'modify' && (!modified_value || typeof modified_value !== 'object')) {
    throw new Error('修改后通过必须提供修改内容');
  }
  const candidate = loadCandidate(workDir, candidateId);
  if (candidate.status === 'applied') throw new Error('候选已应用，不能重复审核');
  if (candidate.gate && candidate.gate.passed === false && verdict !== 'reject') {
    throw new Error('门禁未通过的候选只能驳回');
  }

  const before = candidate.proposed_value;
  const after = verdict === 'modify' ? { ...candidate.proposed_value, ...modified_value } : candidate.proposed_value;
  const decision = {
    candidate_id: candidateId,
    gap_id: candidate.gap_id,
    verdict,
    reason,
    reviewer,
    before,
    after,
    decided_at: new Date().toISOString(),
  };
  writeJson(path.join(workPaths(workDir).reviews, `${candidateId}.json`), decision);

  const updated = {
    ...candidate,
    status: verdict === 'reject' ? 'rejected' : 'approved',
    review: decision,
    proposed_value: verdict === 'modify' ? after : candidate.proposed_value,
  };
  updateCandidate(workDir, updated);
  return decision;
}

/**
 * 演示用自动审核策略（真实人工审核走 UI/CLI）。
 * 规则：门禁失败→驳回；高风险（如无来源新建页）→留待人工；其余且置信度≥阈值→通过。
 */
export function autoReview(workDir, candidates, { threshold = undefined, reviewer = 'auto-demo', risks = undefined } = {}) {
  const policyConfig = loadActivePolicyConfig(workDir);
  const effectiveThreshold = typeof threshold === 'number' ? threshold : policyConfig.review.auto_threshold;
  const autoRisks = Array.isArray(risks) ? risks : policyConfig.review.auto_risks;
  const decisions = [];
  for (const candidate of candidates) {
    if (candidate.gate && candidate.gate.passed === false) {
      decisions.push(recordReview(workDir, candidate.candidate_id, {
        verdict: 'reject', reason: 'gate_failed', reviewer,
      }));
    } else if (candidate.risk === 'high') {
      continue;
    } else if (autoRisks.includes(candidate.risk) && candidate.confidence >= effectiveThreshold) {
      decisions.push(recordReview(workDir, candidate.candidate_id, {
        verdict: 'approve', reason: null, reviewer,
      }));
    }
  }
  return decisions;
}

export function readReviews(workDir) {
  const p = workPaths(workDir);
  if (!fs.existsSync(p.reviews)) return [];
  return fs.readdirSync(p.reviews)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => readJson(path.join(p.reviews, f)))
    .filter(Boolean);
}

export function pendingReviews(workDir) {
  return readCandidates(workDir).filter((c) => c.status === 'pending');
}
