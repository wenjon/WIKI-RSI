import { tokenize, uniqueTokens, normalizeKey } from './tokenize.mjs';
import { todayISO } from './state.mjs';
import { getSection } from './frontmatter.mjs';

function sha1Like(text) {
  // 稳定、无依赖的短哈希（djb2），仅用于生成可读的稳定 id，不做安全用途。
  let h = 5381;
  const s = normalizeKey(text);
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

export function similarity(a, b) {
  const x = normalizeKey(a);
  const y = normalizeKey(b);
  const max = Math.max(x.length, y.length);
  if (!max) return 0;
  return 1 - levenshtein(x, y) / max;
}

function lineContaining(text, needle) {
  const lines = text.split('\n');
  const found = lines.find((line) => line.includes(needle));
  return (found ?? '').trim();
}

/** 在现有页面的 id/title/alias 中找与 target 最相似的候选。 */
export function nearestPage(store, target) {
  let best = null;
  for (const page of store.contentPages) {
    for (const name of [`${page.id}`, page.title, ...page.aliases]) {
      const score = similarity(target, name);
      if (!best || score > best.score) best = { page_id: page.id, name, score };
    }
  }
  if (!best || best.score < 0.5) return null;
  return best;
}

export function detectBrokenLinks(store) {
  return store.unresolved.map(({ page_id, target }) => {
    const page = store.get(page_id);
    const line = lineContaining(page.body, `[[${target}]]`);
    const nearest = nearestPage(store, target);
    return {
      gap_id: `gap:broken_link:${page_id}:${sha1Like(target)}`,
      page_id,
      gap_type: 'broken_link',
      detector: 'broken-link-v1',
      target,
      suggested_target: nearest ? nearest.page_id : null,
      similarity: nearest ? Number(nearest.score.toFixed(3)) : 0,
      evidence: [
        { kind: 'page', page_id, locator: 'body:link', text: line || `[[${target}]]` },
      ],
      severity: 'medium',
      context: { line },
    };
  });
}

export function detectMissingAliases(store, glossary, entity) {
  const forms = [];
  for (const entity of glossary.glossary.entities) {
    const page = store.get(entity.id);
    if (!page) continue;
    const known = new Set([page.id, page.title, ...page.aliases].map(normalizeKey));
    for (const form of entity.surface_forms ?? []) {
      const key = normalizeKey(form);
      if (known.has(key)) continue;
      let sourceDoc = null;
      let evidenceLine = '';
      for (const [docId, text] of glossary.rawTexts) {
        if (text.includes(form)) {
          sourceDoc = docId;
          evidenceLine = lineContaining(text, form);
          break;
        }
      }
      if (!sourceDoc) continue;
      forms.push({
        gap_id: `gap:alias_missing:${entity.id}:${sha1Like(form)}`,
        page_id: entity.id,
        gap_type: 'alias_missing',
        detector: 'alias-missing-v1',
        target: form,
        attribute: 'alias',
        evidence: [
          { kind: 'source', doc_id: sourceDoc, locator: 'raw:surface_form', text: evidenceLine || form },
          { kind: 'page', page_id: entity.id, locator: 'frontmatter:aliases', text: page.aliases.join(', ') },
        ],
        severity: 'low',
        context: { entity_id: entity.id },
      });
    }
  }
  return forms;
}

/** 来源过期（含“新版本尚未生效”的未来版本提醒）。 */
export function detectStale(store, glossary, observedAt = todayISO()) {
  const gaps = [];
  for (const page of store.contentPages) {
    const candidates = [];
    for (const source of page.sources) {
      const doc = glossary.getDoc(source.doc_id);
      if (!doc) continue;
      const version = glossary.getVersion(source.doc_id, source.version);
      if (!version) continue;
      const latest = glossary.latestVersion(source.doc_id);
      if (version.status === 'superseded') {
        candidates.push({ priority: 4, kind: 'superseded', source, doc, version, latest });
      } else if (page.valid_to && String(page.valid_to) < observedAt) {
        candidates.push({ priority: 3, kind: 'valid_to_expired', source, doc, version, latest });
      } else if (latest && latest.version !== version.version && latest.effective <= observedAt) {
        candidates.push({ priority: 2, kind: 'newer_active', source, doc, version, latest });
      } else if (latest && latest.version !== version.version && latest.effective > observedAt) {
        candidates.push({ priority: 1, kind: 'future_version', source, doc, version, latest });
      }
    }
    if (!candidates.length) continue;
    candidates.sort((a, b) => b.priority - a.priority);
    const chosen = candidates[0];
    const latest = chosen.latest;
    gaps.push({
      gap_id: `gap:stale_content:${page.id}:${sha1Like(chosen.kind)}`,
      page_id: page.id,
      gap_type: 'stale_content',
      detector: 'stale-content-v1',
      target: `${chosen.source.doc_id}@${chosen.source.version}`,
      attribute: null,
      stale_kind: chosen.kind,
      evidence: [
        {
          kind: 'source',
          doc_id: chosen.source.doc_id,
          version: chosen.source.version,
          locator: chosen.source.locator,
          text: `${chosen.doc.title} ${chosen.source.version} 状态=${chosen.version.status}，最新版本=${latest?.version ?? '无'}，最新生效=${latest?.effective ?? '无'}`,
        },
      ],
      severity: chosen.kind === 'future_version' ? 'low' : 'high',
      context: {
        old_version: chosen.source.version,
        new_version: latest?.version ?? null,
        effective: latest?.effective ?? null,
        kind: chosen.kind,
      },
    });
  }
  return gaps;
}

export function detectMissingEntities(store, glossary) {
  const mentions = glossary.listedMentions();
  const gaps = [];
  for (const entity of glossary.glossary.entities) {
    if (store.get(entity.id)) continue;
    const mentionedIn = mentions.get(entity.id) ?? [];
    if (!mentionedIn.length) continue;
    gaps.push({
      gap_id: `gap:entity_missing:${entity.id}`,
      page_id: entity.id,
      gap_type: 'entity_missing',
      detector: 'entity-missing-v1',
      target: entity.title,
      evidence: mentionedIn.map((docId) => ({
        kind: 'source',
        doc_id: docId,
        locator: 'raw:mentions',
        text: `${glossary.getDoc(docId)?.title ?? docId} 提及实体「${entity.title}」`,
      })),
      severity: 'medium',
      context: { entity },
    });
  }
  return gaps;
}

function normalizeValue(value) {
  if (typeof value === 'number') return String(value);
  return String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function detectConflicts(store) {
  const groups = new Map();
  for (const page of store.contentPages) {
    for (const attr of page.attributes) {
      if (attr.state !== 'active') continue;
      const key = `${normalizeKey(attr.key)}|${normalizeKey(attr.scope)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ page_id: page.id, attr, page });
    }
  }
  const conflicts = [];
  for (const entries of groups.values()) {
    if (entries.length < 2) continue;
    const values = new Set(entries.map((e) => normalizeValue(e.attr.value)));
    if (values.size < 2) continue;
    const alreadyRecorded = entries.some(({ page, attr }) =>
      page.conflicts.some((c) => normalizeKey(c.key) === normalizeKey(attr.key)));
    if (alreadyRecorded) continue;
    const pages = [...new Set(entries.map((e) => e.page_id))];
    if (pages.length < 2) continue;
    for (const entry of entries) {
      const others = entries.filter((e) => e.page_id !== entry.page_id);
      const other = others[0] ?? entries.find((e) => e !== entry);
      const page = entry.page;
      conflicts.push({
        gap_id: `gap:cross_page_conflict:${page.id}:${sha1Like(entry.attr.key)}`,
        page_id: page.id,
        gap_type: 'cross_page_conflict',
        detector: 'cross-page-conflict-v1',
        target: other.page_id,
        attribute: entry.attr.key,
        evidence: entries.map((e) => ({
          kind: 'page',
          page_id: e.page_id,
          locator: `attributes:${entry.attr.key}`,
          text: `${e.attr.key} = ${normalizeValue(e.attr.value)}（来源 ${e.page.sources.map((s) => s.doc_id).join(', ') || '无'}）`,
        })),
        severity: 'high',
        context: {
          key: entry.attr.key,
          scope: entry.attr.scope,
          value: entry.attr.value,
          other_page: other.page_id,
          other_value: other.attr.value,
          pages,
        },
      });
    }
  }
  return conflicts;
}

function queryMatchesEntity(glossary, question) {
  const normalized = normalizeKey(question);
  let best = null;
  for (const entity of glossary.glossary.entities) {
    for (const form of entity.surface_forms ?? []) {
      const key = normalizeKey(form);
      if (key.length >= 2 && normalized.includes(key)) {
        if (!best || key.length > best.key.length) best = { entity, key };
      }
    }
  }
  return best?.entity ?? null;
}

/** 覆盖不足：只对“能定位到缺失实体”的低证据查询登记，避免制造噪声。 */
export function detectCoverageGaps(store, glossary, queryEval, existingGaps = []) {
  const entityGapIds = new Set(existingGaps.filter((g) => g.gap_type === 'entity_missing').map((g) => g.page_id));
  const coverageGapTargets = new Set();
  const gaps = [];
  for (const result of queryEval.results) {
    if (!result.coverage_gap) continue;
    const entity = queryMatchesEntity(glossary, result.query);
    if (!entity) continue;
    if (store.get(entity.id)) continue;
    if (entityGapIds.has(entity.id)) continue;
    if (coverageGapTargets.has(entity.id)) continue;
    coverageGapTargets.add(entity.id);
    gaps.push({
      gap_id: `gap:coverage_gap:${entity.id}`,
      page_id: null,
      gap_type: 'coverage_gap',
      detector: 'coverage-gap-v1',
      target: entity.id,
      query: result.query,
      attribute: null,
      evidence: [
        {
          kind: 'query',
          locator: `query:${result.query}`,
          text: `最高证据覆盖 ${(result.evidence_score * 100).toFixed(0)}%，Top 页面：${result.top3.join(', ') || '无'}`,
        },
        { kind: 'glossary', locator: `entity:${entity.id}`, text: `${entity.title}：${entity.summary}` },
      ],
      severity: 'high',
      context: { entity },
    });
  }
  return gaps;
}

export function detectAll(store, glossary, queryEval) {
  const broken = detectBrokenLinks(store);
  const aliases = detectMissingAliases(store, glossary);
  const stale = detectStale(store, glossary);
  const entities = detectMissingEntities(store, glossary);
  const conflicts = detectConflicts(store);
  const deterministic = [...broken, ...aliases, ...stale, ...entities, ...conflicts];
  const coverage = detectCoverageGaps(store, glossary, queryEval, deterministic);
  return [...deterministic, ...coverage].sort((a, b) =>
    a.gap_type.localeCompare(b.gap_type) ||
    String(a.page_id).localeCompare(String(b.page_id)) ||
    a.gap_id.localeCompare(b.gap_id));
}

export function gapTypeCounts(gaps) {
  const counts = {};
  for (const gap of gaps) counts[gap.gap_type] = (counts[gap.gap_type] ?? 0) + 1;
  return counts;
}

/** 用于断链候选回退：若没有相似页面，则给出页面标题作为新建页建议。 */
export function brokenLinkContext(store, gap) {
  const page = store.get(gap.page_id);
  return {
    page_title: page?.title ?? '',
    section: '核心结论',
    paragraph: gap.context?.line ?? '',
  };
}

export function conflictSources(store, pageId, attributeKey) {
  const page = store.get(pageId);
  const attr = page?.attributes.find((a) => a.key === attributeKey);
  return attr?.sources ?? [];
}
