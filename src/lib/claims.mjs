import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, workPaths } from './state.mjs';
import { authorityWeight } from './glossary.mjs';
import { compareVersion } from './gates.mjs';
import { normalizeKey } from './tokenize.mjs';

export const CLAIM_STATES = ['active', 'superseded', 'disputed', 'invalidated'];
export const DECISION_ACTIONS = ['ADD', 'NOOP', 'COEXIST', 'UPDATE', 'DISPUTE', 'INVALIDATE'];

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function normalizeValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).normalize('NFKC').toLowerCase();
  if (typeof value !== 'string') return JSON.stringify(value);
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function logicalKey(entity, key, scope = 'all') {
  return `${normalizeKey(entity)}::${normalizeKey(key)}::${normalizeKey(scope || 'all')}`;
}

export function claimIdFor({ entity, key, scope = 'all', value, doc_id, version }) {
  const seed = [logicalKey(entity, key, scope), normalizeValue(value), doc_id, version].join('|');
  return `claim-${sha256Hex(seed).slice(0, 12)}`;
}

export function decisionIdFor({ doc_id, source_hash, logical_key, action, claim_id, seq = 0 }) {
  const seed = [doc_id, source_hash, logical_key, action, claim_id, seq].join('|');
  return `dec-${sha256Hex(seed).slice(0, 12)}`;
}

export function quoteHash(quote) {
  const normalized = String(quote ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  return `sha256:${sha256Hex(normalized)}`;
}

export function loadClaims(workDir) {
  const data = readJson(workPaths(workDir).claimsFile, null);
  if (!data || !Array.isArray(data.claims)) return { version: 1, updated_at: null, claims: [] };
  return data;
}

export function saveClaims(workDir, claims, now = new Date().toISOString()) {
  writeJson(workPaths(workDir).claimsFile, { version: 1, updated_at: now, claims });
}

export function readDecisions(workDir) {
  const file = workPaths(workDir).decisions;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

export function appendDecisions(workDir, decisions) {
  if (!decisions.length) return;
  const file = workPaths(workDir).decisions;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = decisions.map((d) => JSON.stringify(d)).join('\n');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, `${prefix}${text}\n`, 'utf8');
}

export function loadIngestState(workDir) {
  const data = readJson(workPaths(workDir).ingestState, null);
  if (!data || typeof data !== 'object') return { version: 1, docs: {} };
  if (!data.docs || typeof data.docs !== 'object') data.docs = {};
  return data;
}

export function saveIngestState(workDir, state) {
  writeJson(workPaths(workDir).ingestState, { version: 1, ...state });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function buildSource(doc, version, evidence) {
  const quote = String(evidence?.quote ?? '').trim();
  return {
    doc_id: doc.doc_id,
    version: version.version,
    effective: version.effective ?? null,
    locator: String(evidence?.locator ?? '').trim(),
    quote,
    quote_hash: quoteHash(quote),
  };
}

function bestOldSource(oldClaim) {
  let best = null;
  for (const source of oldClaim.sources ?? []) {
    if (!best || (compareVersion(source.version, best.version) ?? 0) > 0) best = source;
  }
  return best;
}

function strictlyBetter(doc, version, oldClaim) {
  const newWeight = authorityWeight(doc.authority);
  const oldWeight = authorityWeight(oldClaim.authority);
  if (newWeight !== oldWeight) return newWeight > oldWeight;
  const best = bestOldSource(oldClaim);
  const cmp = compareVersion(version.version, best?.version ?? null) ?? 0;
  if (cmp !== 0) return cmp > 0;
  const oldEffective = best?.effective ?? oldClaim.valid_from ?? '';
  return String(version.effective ?? '') > String(oldEffective);
}

/**
 * 纯函数对账：根据现有 Claim 与新抽取结果生成下一版账本与追加决策。
 * 不读写文件；相同输入必定产生相同 claim_id / decision_id。
 */
export function planClaimOps({
  claims = [],
  extracted = [],
  doc,
  version,
  today,
  sourceHash = '',
  extractor = 'rule',
  now = new Date().toISOString(),
  glossary = null,
}) {
  const next = clone(claims);
  const decisions = [];
  const processedKeys = new Set();
  const affectedEntities = new Set();
  const createdClaimIds = [];
  const changedClaimIds = new Set();

  const pushDecision = ({ action, claim, previous = null, logical_key: lk, reason, value, previous_value, seq }) => {
    const decision = {
      decision_id: decisionIdFor({
        doc_id: doc.doc_id,
        source_hash: sourceHash,
        logical_key: lk,
        action,
        claim_id: claim.claim_id,
        seq,
      }),
      at: now,
      doc_id: doc.doc_id,
      source_hash: sourceHash,
      extractor,
      action,
      logical_key: lk,
      claim_id: claim.claim_id,
      previous_claim_id: previous?.claim_id ?? null,
      value: value !== undefined ? value : claim.value,
      previous_value: previous_value !== undefined ? previous_value : (previous?.value ?? null),
      reason,
      evidence: (claim.sources ?? []).map((s) => ({
        doc_id: s.doc_id,
        version: s.version,
        locator: s.locator,
        quote_hash: s.quote_hash,
      })),
    };
    decisions.push(decision);
    return decision;
  };

  const uniqueClaimId = (base, taken) => {
    if (!taken.has(base)) return base;
    let i = 2;
    while (taken.has(`${base}-${i}`)) i++;
    return `${base}-${i}`;
  };

  for (const item of extracted) {
    const entity = String(item.entity ?? '').trim();
    const key = String(item.key ?? '').trim();
    const scope = String(item.scope ?? '').trim() || 'all';
    const value = item.value;
    const lk = logicalKey(entity, key, scope);
    processedKeys.add(lk);
    affectedEntities.add(entity);
    const existingSameKey = next.filter(
      (c) => c.logical_key === lk && (c.state === 'active' || c.state === 'disputed'),
    );
    const active = existingSameKey.find((c) => c.state === 'active') ?? null;

    const makeClaim = (state) => {
      const taken = new Set(next.map((c) => c.claim_id));
      const claimId = uniqueClaimId(
        claimIdFor({ entity, key, scope, value, doc_id: doc.doc_id, version: version.version }),
        taken,
      );
      const claim = {
        claim_id: claimId,
        logical_key: lk,
        entity,
        key,
        value,
        scope,
        state,
        authority: doc.authority ?? 'internal',
        valid_from: version.effective ?? null,
        valid_to: null,
        sources: [buildSource(doc, version, item.evidence)],
        supersedes: null,
        superseded_by: null,
        disputed_with: [],
        disputed_by: [],
        created_at: now,
        updated_at: now,
        last_decision_id: null,
      };
      return claim;
    };

    if (active) {
      if (normalizeValue(active.value) === normalizeValue(value)) {
        // NOOP：同值合并来源，不新建 Claim。
        const existingSource = active.sources.some(
          (s) => s.doc_id === doc.doc_id && s.version === version.version,
        );
        if (!existingSource) active.sources.push(buildSource(doc, version, item.evidence));
        const seq = decisions.length;
        const decision = pushDecision({
          action: 'NOOP',
          claim: active,
          previous: active,
          logical_key: lk,
          reason: '归一化取值一致，不新建事实',
          value: active.value,
          previous_value: active.value,
          seq,
        });
        active.updated_at = now;
        active.last_decision_id = decision.decision_id;
        changedClaimIds.add(active.claim_id);
        continue;
      }

      if (strictlyBetter(doc, version, active)) {
        // UPDATE：旧 Claim 保留并标记 superseded。
        const fresh = makeClaim('active');
        const seq = decisions.length;
        const decision = pushDecision({
          action: 'UPDATE',
          claim: fresh,
          previous: active,
          logical_key: lk,
          reason: '新来源在权威等级/版本号/生效日期上严格更优',
          value,
          previous_value: active.value,
          seq,
        });
        fresh.supersedes = active.claim_id;
        fresh.last_decision_id = decision.decision_id;
        next.push(fresh);
        createdClaimIds.push(fresh.claim_id);
        affectedEntities.add(fresh.entity);
        const targets = next.filter(
          (c) => c.logical_key === lk && c.claim_id !== fresh.claim_id
            && (c.state === 'active' || c.state === 'disputed'),
        );
        for (const old of targets) {
          old.state = 'superseded';
          old.valid_to = today;
          old.superseded_by = fresh.claim_id;
          old.updated_at = now;
          old.last_decision_id = decision.decision_id;
          changedClaimIds.add(old.claim_id);
        }
        continue;
      }

      // DISPUTE：新值进入争议，旧 active 保留并记录 disputed_by。
      const fresh = makeClaim('disputed');
      const seq = decisions.length;
      const decision = pushDecision({
        action: 'DISPUTE',
        claim: fresh,
        previous: active,
        logical_key: lk,
        reason: '新来源不严格优于现有 active Claim，进入冲突待裁决',
        value,
        previous_value: active.value,
        seq,
      });
      fresh.disputed_with = [active.claim_id];
      fresh.last_decision_id = decision.decision_id;
      next.push(fresh);
      createdClaimIds.push(fresh.claim_id);
      active.disputed_by = [...new Set([...(active.disputed_by ?? []), fresh.claim_id])];
      active.updated_at = now;
      active.last_decision_id = decision.decision_id;
      changedClaimIds.add(active.claim_id);
      continue;
    }

    const disputedSameValue = existingSameKey.find(
      (c) => c.state === 'disputed' && normalizeValue(c.value) === normalizeValue(value),
    );
    if (disputedSameValue) {
      const seq = decisions.length;
      const decision = pushDecision({
        action: 'NOOP',
        claim: disputedSameValue,
        previous: disputedSameValue,
        logical_key: lk,
        reason: '与争议中事实取值一致，不新建事实',
        value: disputedSameValue.value,
        previous_value: disputedSameValue.value,
        seq,
      });
      disputedSameValue.last_decision_id = decision.decision_id;
      changedClaimIds.add(disputedSameValue.claim_id);
      continue;
    }

    const otherScope = next.find(
      (c) => c.entity === entity && c.key === key && c.scope !== scope
        && c.state === 'active' && c.logical_key !== lk,
    );
    const fresh = makeClaim('active');
    if (otherScope) {
      const seq = decisions.length;
      const decision = pushDecision({
        action: 'COEXIST',
        claim: fresh,
        previous: null,
        logical_key: lk,
        reason: `与 scope=${otherScope.scope} 的 Claim 并存`,
        value,
        previous_value: null,
        seq,
      });
      fresh.last_decision_id = decision.decision_id;
      next.push(fresh);
      createdClaimIds.push(fresh.claim_id);
      continue;
    }

    const seq = decisions.length;
    const decision = pushDecision({
      action: 'ADD',
      claim: fresh,
      previous: null,
      logical_key: lk,
      reason: '新事实',
      value,
      previous_value: null,
      seq,
    });
    fresh.last_decision_id = decision.decision_id;
    next.push(fresh);
    createdClaimIds.push(fresh.claim_id);
  }

  if (glossary && typeof glossary.getVersion === 'function') {
    for (const claim of next) {
      if (claim.state !== 'active') continue;
      if (processedKeys.has(claim.logical_key)) continue;
      if (!claim.sources?.length) continue;
      const allSuperseded = claim.sources.every((s) => {
        const v = glossary.getVersion(s.doc_id, s.version);
        return v && v.status === 'superseded';
      });
      if (!allSuperseded) continue;
      const seq = decisions.length;
      const decision = pushDecision({
        action: 'INVALIDATE',
        claim,
        previous: claim,
        logical_key: claim.logical_key,
        reason: '全部来源版本已废止，且本次文档未覆盖该逻辑键',
        value: claim.value,
        previous_value: claim.value,
        seq,
      });
      claim.state = 'invalidated';
      claim.valid_to = today;
      claim.updated_at = now;
      claim.last_decision_id = decision.decision_id;
      changedClaimIds.add(claim.claim_id);
      affectedEntities.add(claim.entity);
    }
  }

  const touchedClaimIds = [...new Set([
    ...createdClaimIds,
    ...changedClaimIds,
    ...decisions.map((d) => d.claim_id),
    ...decisions.map((d) => d.previous_claim_id).filter(Boolean),
  ])];

  return {
    claims: next,
    decisions,
    created_claim_ids: createdClaimIds,
    changed_claim_ids: [...changedClaimIds],
    touched_claim_ids: touchedClaimIds,
    affected_entities: [...affectedEntities].sort(),
  };
}
