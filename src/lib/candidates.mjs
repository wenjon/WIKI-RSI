import fs from 'node:fs';
import path from 'node:path';
import { tokenize, normalizeKey } from './tokenize.mjs';
import { authorityWeight } from './glossary.mjs';
import { writeJson, readJson, todayISO, workPaths } from './state.mjs';
import { loadActivePolicyConfig } from './policy-config.mjs';

const OPERATIONS = ['ADD_ALIAS', 'REPLACE_LINK', 'UPDATE_SOURCE', 'MARK_STALE', 'ADD_CONFLICT', 'CREATE_PAGE', 'APPEND_SECTION'];

function evidenceDocs(gap, store) {
  const ids = new Set();
  for (const item of gap.evidence ?? []) {
    if (item.doc_id) ids.add(item.doc_id);
    if (item.kind === 'page' && item.page_id) {
      const page = store.get(item.page_id);
      for (const source of page?.sources ?? []) ids.add(source.doc_id);
    }
  }
  if (!ids.size && gap.page_id) {
    const page = store.get(gap.page_id);
    for (const source of page?.sources ?? []) ids.add(source.doc_id);
  }
  return [...ids];
}

function claimText(candidate) {
  const value = candidate.proposed_value ?? {};
  if (candidate.gap_type === 'broken_link') return `${value.from ?? ''} ${value.to ?? ''}`;
  if (candidate.gap_type === 'alias_missing') return value.alias ?? '';
  if (candidate.gap_type === 'stale_content') return `${value.doc_id ?? ''} ${value.to_version ?? ''}`;
  if (candidate.gap_type === 'entity_missing') return `${value.page?.title ?? ''} ${value.page?.body ?? ''}`;
  if (candidate.gap_type === 'cross_page_conflict') return `${value.key ?? ''} ${value.value ?? ''} ${value.other_value ?? ''}`;
  if (candidate.gap_type === 'coverage_gap') return `${value.page?.title ?? ''} ${value.query ?? ''}`;
  return '';
}

export function confidenceParts(candidate, gap, store, glossary, options = {}) {
  const weights = options.weights ?? loadActivePolicyConfig(store.workDir).confidence.weights;
  const docs = evidenceDocs(gap, store);
  const docObjects = docs.map((id) => glossary.getDoc(id)).filter(Boolean);
  const authority = docObjects.length
    ? Math.max(...docObjects.map((d) => authorityWeight(d.authority)))
    : 0.6;
  const page = gap.page_id ? store.get(gap.page_id) : null;
  const hasLocator = (gap.evidence ?? []).some((e) => e.locator);
  const hasVersion = docObjects.length
    ? docObjects.every((d) => d.versions?.length)
    : Boolean(page?.sources?.length);
  const observedAt = todayISO();
  let effectiveOk = true;
  for (const item of gap.evidence ?? []) {
    if (item.doc_id) {
      const doc = glossary.getDoc(item.doc_id);
      const version = item.version ? glossary.getVersion(item.doc_id, item.version) : null;
      const effective = version?.effective ?? doc?.versions?.[0]?.effective;
      if (effective && effective > observedAt) effectiveOk = false;
    }
  }
  if (candidate.operation === 'UPDATE_SOURCE' && candidate.proposed_value?.effective > observedAt) {
    effectiveOk = false;
  }
  if (gap.stale_kind === 'future_version') effectiveOk = false;
  const completeness = (docObjects.length ? 0.25 : 0) + (hasLocator ? 0.25 : 0) + (hasVersion ? 0.25 : 0) + (effectiveOk ? 0.25 : 0);
  const evidenceScore = Math.min(1, authority * completeness);

  const evidenceText = [
    ...docObjects.map((d) => glossary.rawTexts.get(d.doc_id) ?? ''),
    page?.body ?? '',
  ].join('\n');
  const claimTokens = tokenize(claimText(candidate));
  const evidenceTokens = new Set(tokenize(evidenceText));
  const matched = claimTokens.filter((t) => evidenceTokens.has(t)).length;
  let attribution = claimTokens.length ? matched / claimTokens.length : 0;
  if (gap.gap_type === 'cross_page_conflict') {
    // 冲突场景的“证据归属”看两个取值是否都能在来源/正文中找到，而不是看属性名的分词覆盖率。
    const values = [gap.context?.value, gap.context?.other_value].filter((v) => v !== undefined && v !== null);
    const normalizedEvidence = normalizeKey(evidenceText);
    const found = values.filter((v) => normalizedEvidence.includes(normalizeKey(String(v)))).length;
    attribution = values.length ? Math.max(attribution, found / values.length) : attribution;
  }

  let self = 0.95;
  if (gap.gap_type === 'cross_page_conflict') self = 0.5;
  if (gap.gap_type === 'coverage_gap') self = 0.4;
  if (gap.stale_kind === 'future_version') self = 0.5;
  if (gap.gap_type === 'broken_link' || gap.gap_type === 'alias_missing') self = 1;

  return {
    evidence_score: Number(evidenceScore.toFixed(3)),
    attribution_coverage: Number(attribution.toFixed(3)),
    self_consistency: Number(self.toFixed(3)),
    confidence: Number((
      weights.evidence_score * evidenceScore
      + weights.attribution_coverage * attribution
      + weights.self_consistency * self
    ).toFixed(3)),
  };
}

function newPageFromEntity(gap, store, glossary) {
  const entity = gap.context?.entity;
  const docs = gap.evidence.map((e) => e.doc_id).filter(Boolean);
  const sources = docs.map((docId) => {
    const doc = glossary.getDoc(docId);
    const latest = glossary.latestVersion(docId);
    return {
      doc_id: docId,
      version: latest?.version ?? 'v1.0',
      status: latest?.status ?? 'active',
      locator: 'raw:mentions',
      effective: latest?.effective ?? null,
    };
  });
  const attributes = [];
  for (const docId of docs) {
    const doc = glossary.getDoc(docId);
    for (const attr of doc?.attributes ?? []) {
      if (attr.entity === entity.id) {
        attributes.push({
          key: attr.key, value: attr.value, scope: attr.scope, state: 'active', sources: [docId],
        });
      }
    }
  }
  return {
    id: entity.id,
    title: entity.title,
    type: entity.type === 'rule' || entity.type === 'entity' ? entity.type : 'concept',
    aliases: entity.surface_forms.filter((form) => normalizeKey(form) !== normalizeKey(entity.title)),
    tags: ['待补充'],
    status: 'draft',
    confidence: 'low',
    doc_version: 1,
    valid_from: todayISO(),
    valid_to: null,
    updated_at: todayISO(),
    protected: false,
    sources,
    attributes,
    conflicts: [],
    body: [
      `# ${entity.title}`,
      '',
      '## 核心结论',
      `${entity.summary}。本页由缺口候选自动生成，待人工补充细节。`,
      '',
      '## 证据与适用条件',
      `依据 ${docs.map((id) => glossary.getDoc(id)?.title ?? id).join('、')} 的提及建立本页；当前为草稿。`,
      '',
      '## 变更记录',
      `- ${todayISO()} 由缺口检测候选创建`,
      '',
    ].join('\n'),
  };
}

export function buildCandidate(gap, store, glossary, index) {
  const page = gap.page_id ? store.get(gap.page_id) : null;
  const base = {
    candidate_id: `cand-${String(index + 1).padStart(2, '0')}`,
    gap_id: gap.gap_id,
    page_id: gap.page_id,
    gap_type: gap.gap_type,
    attribute: gap.attribute ?? null,
    evidence: gap.evidence,
    status: 'pending',
    gate: null,
    created_at: new Date().toISOString(),
  };

  if (gap.gap_type === 'broken_link') {
    if (gap.suggested_target) {
      return {
        ...base,
        operation: 'REPLACE_LINK',
        risk: 'low',
        proposed_value: { from: gap.target, to: gap.suggested_target },
        summary: `将 [[${gap.target}]] 替换为 [[${gap.suggested_target}]]`,
      };
    }
    return {
      ...base,
      operation: 'CREATE_PAGE',
      risk: 'medium',
      proposed_value: { page: { id: normalizeKey(gap.target).replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-'), title: gap.target, type: 'concept' } },
      summary: `为断链目标「${gap.target}」新建页面`,
    };
  }

  if (gap.gap_type === 'alias_missing') {
    return {
      ...base,
      operation: 'ADD_ALIAS',
      risk: 'low',
      proposed_value: { alias: gap.target },
      summary: `为「${page.title}」新增别名「${gap.target}」`,
    };
  }

  if (gap.gap_type === 'stale_content') {
    const isFuture = gap.stale_kind === 'future_version';
    return {
      ...base,
      operation: isFuture ? 'UPDATE_SOURCE' : 'MARK_STALE',
      risk: 'medium',
      proposed_value: {
        doc_id: gap.evidence?.[0]?.doc_id ?? '',
        from_version: gap.context?.old_version ?? '',
        to_version: gap.context?.new_version ?? '',
        effective: gap.context?.effective ?? null,
        future: isFuture,
        title: glossary.getDoc(gap.evidence?.[0]?.doc_id ?? '')?.title ?? '',
      },
      summary: isFuture
        ? `将来源 ${gap.evidence?.[0]?.doc_id ?? ''} 从 ${gap.context?.old_version ?? ''} 更新到尚未生效的 ${gap.context?.new_version ?? ''}`
        : `标记页面过期：来源 ${gap.evidence?.[0]?.doc_id ?? ''} 已更新至 ${gap.context?.new_version ?? ''}，正文待人工复核`,
    };
  }

  if (gap.gap_type === 'entity_missing') {
    const pageData = newPageFromEntity(gap, store, glossary);
    return {
      ...base,
      operation: 'CREATE_PAGE',
      risk: 'medium',
      proposed_value: { page: pageData },
      summary: `为术语表实体「${pageData.title}」新建草稿页`,
    };
  }

  if (gap.gap_type === 'cross_page_conflict') {
    return {
      ...base,
      operation: 'ADD_CONFLICT',
      risk: 'medium',
      proposed_value: {
        key: gap.context?.key,
        scope: gap.context?.scope,
        value: gap.context?.value,
        other_page: gap.context?.other_page,
        other_value: gap.context?.other_value,
        pages: gap.context?.pages,
      },
      summary: `标记「${gap.context?.key}」跨页取值冲突（本页 ${gap.context?.value} / 对方 ${gap.context?.other_value}）`,
    };
  }

  if (gap.gap_type === 'coverage_gap') {
    const entity = gap.context?.entity;
    return {
      ...base,
      page_id: entity.id,
      operation: 'CREATE_PAGE',
      risk: 'high',
      proposed_value: {
        query: gap.query,
        page: {
          id: entity.id,
          title: entity.title,
          type: 'concept',
          aliases: entity.surface_forms.filter((form) => normalizeKey(form) !== normalizeKey(entity.title)),
          tags: ['待补充'],
          status: 'draft',
          confidence: 'low',
          doc_version: 1,
          valid_from: todayISO(),
          valid_to: null,
          updated_at: todayISO(),
          protected: false,
          sources: [],
          attributes: [],
          conflicts: [],
          body: [
            `# ${entity.title}`,
            '',
            '## 核心结论',
            `该问题在知识库中缺少页面（${entity.summary}）。本页为占位草稿，必须补充来源文档后才能进入正式知识库。`,
            '',
            '## 证据与适用条件',
            '暂无来源文档，待人工补充。',
            '',
            '## 变更记录',
            `- ${todayISO()} 由覆盖不足查询「${gap.query}」触发创建`,
            '',
          ].join('\n'),
        },
      },
      summary: `为查询「${gap.query}」新建草稿页「${entity.title}」`,
    };
  }

  throw new Error(`未知缺口类型: ${gap.gap_type}`);
}

export function buildCandidates(gaps, store, glossary, options = {}) {
  const policyConfig = loadActivePolicyConfig(store.workDir);
  const maxCandidates = options.maxCandidates ?? policyConfig.candidates.max_candidates;
  const perTypeLimit = options.perTypeLimit ?? policyConfig.candidates.per_type_limit;
  const weights = policyConfig.confidence.weights;
  const candidates = [];
  const perType = {};
  for (const gap of gaps) {
    if (candidates.length >= maxCandidates) break;
    perType[gap.gap_type] = perType[gap.gap_type] ?? 0;
    if (perType[gap.gap_type] >= perTypeLimit) continue;
    const candidate = buildCandidate(gap, store, glossary, candidates.length);
    const parts = confidenceParts(candidate, gap, store, glossary, { weights });
    perType[gap.gap_type]++;
    candidates.push({ ...candidate, confidence_parts: parts, confidence: parts.confidence });
  }
  return candidates;
}

export function saveGaps(workDir, gaps) {
  writeJson(path.join(workPaths(workDir).state, 'gaps.json'), { generated_at: new Date().toISOString(), gaps });
}

export function saveCandidates(workDir, candidates) {
  const p = workPaths(workDir);
  fs.mkdirSync(p.staging, { recursive: true });
  for (const file of fs.readdirSync(p.staging).filter((f) => f.endsWith('.json'))) {
    const data = readJson(path.join(p.staging, file));
    if (data?.status === 'pending' || data?.status === 'approved') {
      fs.rmSync(path.join(p.staging, file));
    }
  }
  for (const candidate of candidates) {
    writeJson(path.join(p.staging, `${candidate.candidate_id}.json`), candidate);
  }
  writeJson(path.join(p.state, 'candidates.json'), { generated_at: new Date().toISOString(), candidates });
}

export function readCandidates(workDir) {
  const p = workPaths(workDir);
  if (!fs.existsSync(p.staging)) return [];
  return fs.readdirSync(p.staging)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => readJson(path.join(p.staging, f)))
    .filter(Boolean);
}

export function updateCandidate(workDir, candidate) {
  writeJson(path.join(workPaths(workDir).staging, `${candidate.candidate_id}.json`), candidate);
  const p = workPaths(workDir);
  const stateFile = path.join(p.state, 'candidates.json');
  const state = readJson(stateFile, { candidates: [] });
  state.candidates = state.candidates.map((c) => (c.candidate_id === candidate.candidate_id ? candidate : c));
  writeJson(stateFile, state);
  return candidate;
}

export function appendCandidate(workDir, candidate) {
  const p = workPaths(workDir);
  writeJson(path.join(p.staging, `${candidate.candidate_id}.json`), candidate);
  const stateFile = path.join(p.state, 'candidates.json');
  const state = readJson(stateFile, { candidates: [] });
  state.candidates = [...state.candidates.filter((item) => item.candidate_id !== candidate.candidate_id), candidate];
  writeJson(stateFile, state);
  return candidate;
}

export { OPERATIONS };
