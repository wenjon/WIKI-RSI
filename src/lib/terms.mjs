/**
 * A2 阶段「智能成长最小版」D9：术语索引与冲突检测。
 *
 * 来源（只读）：glossary.json 的 entities（id/title/surface_forms）、事实账本的
 * active Claim（entity/key/value）、页面 title/aliases。
 * 归一化：全角转半角、小写、去首尾空白、压缩空白；同一 normalized 出现 >1
 * glossary 实体即 conflict。
 * 输出视图：views/smartness/terms.json。
 */
import { loadClaims } from './claims.mjs';
import { loadGlossary } from './glossary.mjs';
import { loadStore } from './store.mjs';
import {
  normalizeTerm,
  readSmartnessView,
  sourceDigest,
  viewChecksum,
  writeSmartnessView,
} from './competency.mjs';

export const TERM_INDEX_SCHEMA_VERSION = 'wiki-rsi-term-index/1';
export const TERM_INDEX_VIEW_NAME = 'terms';
export const TERM_REF_TYPES = ['glossary', 'claim', 'page'];

function claimState(claim) {
  return String(claim?.state ?? claim?.status ?? '').trim();
}

function claimValueText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function compareText(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

/**
 * 计算术语索引（只读）。返回报告对象，不写盘。
 */
export function computeTermIndex(workDir, { now = new Date().toISOString() } = {}) {
  let store = null;
  try {
    store = loadStore(workDir);
  } catch {
    store = null;
  }
  let glossary = null;
  try {
    glossary = loadGlossary(workDir);
  } catch {
    glossary = null;
  }
  let claims = [];
  try {
    claims = loadClaims(workDir).claims ?? [];
  } catch {
    claims = [];
  }

  const byNormalized = new Map();
  const addTerm = (text, ref) => {
    const normalized = normalizeTerm(text);
    if (!normalized) return;
    if (!byNormalized.has(normalized)) {
      byNormalized.set(normalized, { surfaceForms: new Set(), refs: new Set() });
    }
    const entry = byNormalized.get(normalized);
    entry.surfaceForms.add(String(text).trim());
    entry.refs.add(`${ref.type}\u0000${ref.id}`);
  };

  const glossaryEntities = glossary ? [...glossary.entities.values()] : [];
  for (const entity of glossaryEntities) {
    for (const surface of [entity.id, entity.title, ...(entity.surface_forms ?? [])]) {
      addTerm(surface, { type: 'glossary', id: entity.id });
    }
  }

  const claimsLinked = new Set();
  for (const claim of claims) {
    if (claimState(claim) !== 'active') continue;
    claimsLinked.add(claim.claim_id);
    addTerm(claim.entity, { type: 'claim', id: claim.claim_id });
    addTerm(claim.key, { type: 'claim', id: claim.claim_id });
    addTerm(claimValueText(claim.value), { type: 'claim', id: claim.claim_id });
  }

  const pages = store ? [...store.pages.values()] : [];
  for (const page of pages) {
    for (const surface of [page.title, ...(page.aliases ?? [])]) {
      addTerm(surface, { type: 'page', id: page.id });
    }
  }

  const terms = [];
  let conflicts = 0;
  for (const [normalized, entry] of byNormalized.entries()) {
    const refs = [...entry.refs].map((key) => {
      const [type, id] = key.split('\u0000');
      return { type, id };
    }).sort((a, b) => compareText(a.type, b.type) || compareText(a.id, b.id));
    const glossaryIds = [...new Set(refs.filter((ref) => ref.type === 'glossary').map((ref) => ref.id))].sort(compareText);
    const hasConflict = glossaryIds.length > 1;
    if (hasConflict) conflicts += 1;
    terms.push({
      normalized,
      surface_forms: [...entry.surfaceForms].sort(compareText),
      refs,
      conflict: hasConflict,
      conflicts: glossaryIds,
    });
  }
  terms.sort((a, b) => compareText(a.normalized, b.normalized));

  const limitations = [];
  if (!store) limitations.push('未找到 wiki 页面，页面别名未进入术语索引');
  if (!claimsLinked.size) limitations.push('没有 active 事实，事实字段未进入术语索引');
  if (!glossaryEntities.length) limitations.push('术语表为空，冲突检测无样本');
  if (!terms.length) limitations.push('术语索引为空集');

  const report = {
    schema_version: TERM_INDEX_SCHEMA_VERSION,
    generated_at: now,
    source_digest: sourceDigest(workDir),
    space_id: 'root',
    terms,
    summary: {
      terms: terms.length,
      conflicts,
      claims_linked: claimsLinked.size,
    },
    limitations,
  };
  report.checksum = viewChecksum(report);
  return report;
}

/** 重建并落盘 views/smartness/terms.json（ingest 成功后也会调用）。 */
export function rebuildTermIndex(workDir, options = {}) {
  const report = computeTermIndex(workDir, options);
  const written = writeSmartnessView(workDir, TERM_INDEX_VIEW_NAME, report);
  return { report, ...written };
}

/** 读取已落盘的术语索引（缺失返回 null）。 */
export function readTermIndex(workDir) {
  return readSmartnessView(workDir, TERM_INDEX_VIEW_NAME);
}
