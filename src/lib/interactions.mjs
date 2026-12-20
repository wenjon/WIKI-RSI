import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, readJson, todayISO, workPaths, writeJson } from './state.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, query } from './query.mjs';
import { readCandidates, appendCandidate } from './candidates.mjs';
import { gateCandidate } from './gates.mjs';
import { normalizeKey } from './tokenize.mjs';
import { loadActivePolicyConfig } from './policy-config.mjs';

// v0.9：门户新增「这条回答有用吗」反馈，落交互日志但不再触发检索与缺口。
export const INTERACTION_TYPES = ['query', 'followup', 'note', 'feedback'];

function nowDate(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) throw new Error('交互时间无效');
  return date;
}

function interactionId(workDir, date) {
  const count = readInteractions(workDir).length + 1;
  const stamp = date.toISOString().replace(/[:.]/g, '-');
  return `int-${stamp}-${String(count).padStart(3, '0')}`;
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function readInteractions(workDir) {
  return readLines(workPaths(workDir).interactions);
}

function appendInteraction(workDir, interaction) {
  const p = workPaths(workDir);
  fs.mkdirSync(path.dirname(p.interactions), { recursive: true });
  fs.appendFileSync(p.interactions, `${JSON.stringify(interaction)}\n`, 'utf8');
  return interaction;
}

export function readLiveGaps(workDir) {
  return readJson(path.join(workPaths(workDir).state, 'gaps-live.json'), { gaps: [] }).gaps ?? [];
}

export function saveLiveGaps(workDir, gaps) {
  writeJson(path.join(workPaths(workDir).state, 'gaps-live.json'), {
    generated_at: new Date().toISOString(),
    gaps,
  });
}

function queryResultForLog(result) {
  return {
    ...result,
    top3: (result.pages ?? []).slice(0, 3).map((page) => page.id),
  };
}

function queryGap(interaction, result, threshold = 0.15) {
  const confidence = result.confidence ?? 0;
  const evidence = result.evidence_score ?? 0;
  return {
    gap_id: `gap:interaction:${interaction.interaction_id}`,
    page_id: null,
    gap_type: 'coverage_gap',
    detector: 'interaction-coverage-v1',
    target: interaction.query,
    query: interaction.query,
    source: 'interaction',
    interaction_id: interaction.interaction_id,
    interaction_ids: [interaction.interaction_id],
    dedupe_key: normalizeKey(interaction.query),
    occurrences: 1,
    severity: evidence < 0.05 ? 'high' : 'medium',
    evidence: [
      {
        kind: 'interaction',
        interaction_id: interaction.interaction_id,
        locator: `interaction:${interaction.interaction_id}`,
        text: `工程师提问「${interaction.text}」最高证据覆盖 ${(evidence * 100).toFixed(0)}%，低于 ${(threshold * 100).toFixed(0)}% 阈值`,
      },
      ...(result.pages ?? []).slice(0, 3).map((page) => ({
        kind: 'page',
        page_id: page.id,
        locator: `top:${page.id}`,
        text: `候选页「${page.title}」证据覆盖 ${(Number(page.evidence_score ?? 0) * 100).toFixed(0)}%`,
      })),
    ],
    context: {
      query: interaction.query,
      confidence,
      evidence_score: evidence,
      coverage_reason: result.coverage_reason ?? null,
      threshold,
      top3: result.top3 ?? [],
    },
    created_at: interaction.at,
    last_seen_at: interaction.at,
  };
}

function mergeQueryGap(workDir, next) {
  const live = readLiveGaps(workDir);
  const existing = live.find((gap) => gap.gap_type === 'coverage_gap' && gap.dedupe_key === next.dedupe_key);
  if (!existing) {
    const gaps = [...live, next];
    saveLiveGaps(workDir, gaps);
    return { gap: next, created: true };
  }
  existing.occurrences = (existing.occurrences ?? 1) + 1;
  existing.last_seen_at = next.last_seen_at;
  existing.interaction_ids = [...new Set([...(existing.interaction_ids ?? []), next.interaction_id])];
  existing.context = { ...existing.context, ...next.context };
  saveLiveGaps(workDir, live);
  return { gap: existing, created: false };
}

export function recordQueryInteraction(workDir, {
  text,
  type = 'query',
  parent_id = null,
  actor = '工程师',
  now = null,
} = {}) {
  const clean = String(text ?? '').trim();
  if (!clean) throw new Error('提问内容不能为空');
  if (!['query', 'followup'].includes(type)) throw new Error(`不支持的交互类型: ${type}`);
  const at = nowDate(now);
  const interactions = readInteractions(workDir);
  const parent = parent_id ? interactions.find((item) => item.interaction_id === parent_id) : null;
  if (type === 'followup' && !parent) throw new Error('追问的父交互不存在');
  const question = parent ? `${parent.query ?? parent.text}\n追问：${clean}` : clean;

  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const index = buildSearchIndex(store);
  const result = query(store, glossary, index, question);
  const policyConfig = loadActivePolicyConfig(workDir);
  const id = interactionId(workDir, at);
  const interaction = {
    interaction_id: id,
    type,
    actor,
    text: clean,
    query: question,
    parent_id: parent?.interaction_id ?? null,
    at: at.toISOString(),
    result: queryResultForLog(result),
    gap_id: null,
  };

  let gap = null;
  if (result.coverage_gap) {
    const merged = mergeQueryGap(workDir, queryGap(interaction, interaction.result, policyConfig.query.coverage_threshold));
    gap = merged.gap;
    interaction.gap_id = gap.gap_id;
    appendEvent(workDir, {
      type: 'interaction',
      interaction_id: id,
      kind: type,
      coverage_gap: true,
      gap_id: gap.gap_id,
    });
  } else {
    appendEvent(workDir, { type: 'interaction', interaction_id: id, kind: type, coverage_gap: false });
  }
  appendInteraction(workDir, interaction);
  return { interaction, result, gap };
}

function titleFromNote(text, explicit) {
  const title = String(explicit ?? '').trim();
  if (title) return title.slice(0, 80);
  const first = text.split('\n').map((line) => line.trim()).find(Boolean) ?? '工程师备注';
  return first.replace(/^#+\s*/, '').slice(0, 80);
}

function pageIdFromTitle(store, title) {
  const base = normalizeKey(title)
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || `note-${Date.now()}`;
  let id = base;
  let suffix = 2;
  while (store.get(id)) {
    id = `${base}-${suffix}`;
    suffix += 1;
  }
  return id;
}

function nextNoteCandidateId(workDir) {
  const existing = readCandidates(workDir);
  let n = existing.length + 1;
  let id = `cand-note-${String(n).padStart(2, '0')}`;
  while (existing.some((candidate) => candidate.candidate_id === id)) {
    n += 1;
    id = `cand-note-${String(n).padStart(2, '0')}`;
  }
  return id;
}

function notePage(title, text, interaction, today, store) {
  return {
    id: pageIdFromTitle(store, title),
    title,
    type: 'concept',
    aliases: [],
    tags: ['工程师备注', '待补充'],
    status: 'draft',
    confidence: 'low',
    doc_version: 1,
    valid_from: today,
    valid_to: null,
    updated_at: today,
    protected: false,
    sources: [],
    attributes: [],
    conflicts: [],
    body: [
      `# ${title}`,
      '',
      '## 核心结论',
      text.trim(),
      '',
      '## 证据与适用条件',
      `本页来自工程师手动备注（交互 ${interaction.interaction_id}）。尚未关联正式来源，进入知识库前必须由知识 Owner 补充来源与适用范围。`,
      '',
      '## 变更记录',
      `- ${today} 由工程师备注捕获`,
      '',
    ].join('\n'),
  };
}

function noteGap(interaction, candidate, pageId, title) {
  return {
    gap_id: candidate.gap_id,
    page_id: pageId,
    gap_type: 'engineer_note',
    detector: 'engineer-note-v1',
    target: pageId ?? candidate.proposed_value?.page?.id ?? title,
    source: 'interaction',
    interaction_id: interaction.interaction_id,
    interaction_ids: [interaction.interaction_id],
    candidate_ids: [candidate.candidate_id],
    occurrences: 1,
    severity: pageId ? 'low' : 'medium',
    evidence: candidate.evidence,
    context: {
      title,
      candidate_id: candidate.candidate_id,
      page_id: pageId,
      section: candidate.proposed_value?.section ?? null,
      text: interaction.text,
    },
    created_at: interaction.at,
    last_seen_at: interaction.at,
  };
}

export function captureNote(workDir, {
  text,
  title = null,
  page_id = null,
  actor = '工程师',
  now = null,
} = {}) {
  const clean = String(text ?? '').trim();
  if (!clean) throw new Error('备注内容不能为空');
  const noteMinLength = loadActivePolicyConfig(workDir).gates.note_min_length;
  if (clean.length < noteMinLength) throw new Error(`备注内容太短，至少需要 ${noteMinLength} 个字符`);
  const at = nowDate(now);
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const page = page_id ? store.resolve(page_id) : null;
  if (page_id && !page) throw new Error(`目标页面不存在: ${page_id}`);

  const id = interactionId(workDir, at);
  const noteTitle = titleFromNote(clean, title);
  const candidateId = nextNoteCandidateId(workDir);
  const interaction = {
    interaction_id: id,
    type: 'note',
    actor,
    text: clean,
    query: null,
    parent_id: null,
    at: at.toISOString(),
    title: noteTitle,
    page_id: page?.id ?? null,
    capture_candidate_id: candidateId,
    gap_id: `gap:engineer_note:${id}`,
  };

  let candidate;
  if (page) {
    candidate = {
      candidate_id: candidateId,
      gap_id: interaction.gap_id,
      page_id: page.id,
      gap_type: 'engineer_note',
      attribute: null,
      evidence: [{
        kind: 'interaction',
        interaction_id: id,
        locator: `interaction:${id}`,
        text: `工程师 ${actor} 追加备注：${clean}`,
      }],
      status: 'pending',
      operation: 'APPEND_SECTION',
      risk: 'medium',
      proposed_value: {
        section: '工程师备注',
        body: clean,
        interaction_id: id,
        title: noteTitle,
      },
      summary: `将工程师备注追加到「${page.title}」`,
      confidence_parts: { evidence_score: 0.5, attribution_coverage: 0.5, self_consistency: 0.5, confidence: 0.5 },
      confidence: 0.5,
      created_at: at.toISOString(),
      gate: null,
    };
  } else {
    candidate = {
      candidate_id: candidateId,
      gap_id: interaction.gap_id,
      page_id: null,
      gap_type: 'engineer_note',
      attribute: null,
      evidence: [{
        kind: 'interaction',
        interaction_id: id,
        locator: `interaction:${id}`,
        text: `工程师 ${actor} 手动备注：${clean}`,
      }],
      status: 'pending',
      operation: 'CREATE_PAGE',
      risk: 'high',
      proposed_value: {
        page: notePage(noteTitle, clean, interaction, todayISO(), store),
        interaction_id: id,
      },
      summary: `为工程师备注「${noteTitle}」新建草稿页`,
      confidence_parts: { evidence_score: 0.25, attribution_coverage: 0.25, self_consistency: 0.4, confidence: 0.31 },
      confidence: 0.31,
      created_at: at.toISOString(),
      gate: null,
    };
  }
  candidate.gate = gateCandidate(candidate, { store, glossary });
  appendCandidate(workDir, candidate);

  const gap = noteGap(interaction, candidate, page?.id ?? null, noteTitle);
  const existing = readLiveGaps(workDir).filter((item) => item.gap_id !== gap.gap_id);
  saveLiveGaps(workDir, [...existing, gap]);
  appendInteraction(workDir, interaction);
  appendEvent(workDir, {
    type: 'capture',
    interaction_id: id,
    candidate_id: candidateId,
    gap_id: gap.gap_id,
    operation: candidate.operation,
  });
  return { interaction, candidate, gap };
}

export function recordInteraction(workDir, input = {}) {
  const type = input.type ?? 'query';
  if (!INTERACTION_TYPES.includes(type)) throw new Error(`不支持的交互类型: ${type}`);
  if (type === 'note') return captureNote(workDir, input);
  if (type === 'feedback') return recordFeedback(workDir, input);
  return recordQueryInteraction(workDir, input);
}

function recordFeedback(workDir, input = {}) {
  const at = nowDate(input.now);
  const question = String(input.text ?? '').trim();
  if (!question) throw new Error('反馈需要关联一次提问内容');
  const verdict = String(input.verdict ?? '').trim();
  if (!['helpful', 'not_helpful'].includes(verdict)) throw new Error(`不支持的反馈结论: ${verdict || '空'}`);
  const interaction = {
    interaction_id: interactionId(workDir, at),
    type: 'feedback',
    at: at.toISOString(),
    actor: input.actor ?? '工程师',
    query: question,
    verdict,
    page_id: input.page_id ?? null,
    comment: input.comment ?? null,
  };
  appendInteraction(workDir, interaction);
  return { interaction_id: interaction.interaction_id, type: 'feedback', verdict };
}

function pageOf(gap, store) {
  if (!gap.page_id) return null;
  return store.get(gap.page_id);
}

function pctLike(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const pct = value * 100;
  return `${pct > 0 && pct < 1 ? pct.toFixed(1) : pct.toFixed(0)}%`;
}

function describeWhat(gap, page) {
  if (gap.gap_type === 'coverage_gap') {
    if (gap.context?.entity?.title) return `术语表实体「${gap.context.entity.title}」缺少页面`;
    return `检索未覆盖：${gap.query ?? gap.target}`;
  }
  if (gap.gap_type === 'engineer_note') {
    const pageTitle = gap.target_page_title ?? page?.title;
    return pageTitle
      ? `页面「${pageTitle}」缺少可追溯的工程师备注`
      : `工程师备注「${gap.context?.title ?? gap.target}」尚未建立页面`;
  }
  if (gap.gap_type === 'broken_link') {
    return `${gap.page_id} 中的链接 [[${gap.target}]] 无法解析`;
  }
  if (gap.gap_type === 'alias_missing') {
    return `页面「${page?.title ?? gap.page_id}」缺少别名「${gap.target}」`;
  }
  if (gap.gap_type === 'stale_content') {
    return `页面「${page?.title ?? gap.page_id}」的来源 ${gap.evidence?.[0]?.doc_id ?? ''} 已过期`;
  }
  if (gap.gap_type === 'entity_missing') {
    return `术语表实体「${gap.context?.entity?.title ?? gap.target}」没有页面`;
  }
  if (gap.gap_type === 'cross_page_conflict') {
    return `属性「${gap.context?.key ?? gap.attribute}」在 ${gap.context?.pages?.join(' / ') ?? gap.page_id} 之间冲突`;
  }
  return gap.target ?? gap.gap_id;
}

function describeWhy(gap) {
  if (gap.gap_type === 'coverage_gap') {
    const confidence = gap.context?.confidence;
    const evidence = gap.context?.evidence_score;
    if (typeof evidence === 'number' || typeof confidence === 'number') {
      const threshold = typeof gap.context?.threshold === 'number' ? gap.context.threshold : 0.15;
      return `最高证据覆盖 ${pctLike(evidence)}，综合置信度 ${pctLike(confidence)}，低于覆盖阈值 ${pctLike(threshold)}。`;
    }
    const lines = (gap.evidence ?? []).map((item) => item.text).filter(Boolean);
    return lines.length ? lines.slice(0, 2).join('；') : '检索证据不足，冻结查询未命中足够页面。';
  }
  if (gap.gap_type === 'engineer_note') {
    return `该知识来自工程师现场备注，尚未关联正式来源，也未经知识 Owner 审核，直接写入会绕过治理门禁。`;
  }
  const evidence = (gap.evidence ?? []).map((item) => item.text).filter(Boolean);
  return evidence.length ? evidence.slice(0, 2).join('；') : '检测器发现页面或来源不一致。';
}

function describeSuggestion(gap, page, candidateIds) {
  const hasCandidate = candidateIds.length > 0;
  const suffix = hasCandidate ? ` 审核候选 ${candidateIds.join('、')} 后写入。` : '';
  const targetTitle = gap.context?.entity?.title ?? gap.query ?? gap.target;
  if (gap.gap_type === 'coverage_gap') {
    return `先补充来源文档或工程师备注，再为「${targetTitle}」建立概念页${suffix}`;
  }
  if (gap.gap_type === 'engineer_note') {
    const pageTitle = gap.target_page_title ?? page?.title;
    if (pageTitle) {
      return `在审核台补齐来源与适用范围，批准后追加到「${pageTitle}」的工程师备注章节${suffix}`;
    }
    return `在审核台补齐来源与适用范围，批准后为「${gap.context?.title ?? gap.target}」建立页面${suffix}`;
  }
  if (gap.gap_type === 'broken_link') {
    return `确认目标页是否存在：存在则修正链接，不存在则新建页${suffix}`;
  }
  if (gap.gap_type === 'alias_missing') {
    return `在页面 frontmatter 的 aliases 中加入「${gap.target}」${suffix}`;
  }
  if (gap.gap_type === 'stale_content') {
    return `先核对新版本是否已生效，再重编正文；未确认前只标记过期而不是自动改写${suffix}`;
  }
  if (gap.gap_type === 'entity_missing') {
    return `从术语表生成实体草稿，补充定义、属性与来源${suffix}`;
  }
  if (gap.gap_type === 'cross_page_conflict') {
    return `由知识 Owner 裁决唯一取值，保留一页并标记另一页冲突${suffix}`;
  }
  return `由知识 Owner 补充证据后决定是否入库${suffix}`;
}

export function buildGapReport(workDir) {
  const store = loadStore(workDir);
  const staticGaps = readJson(path.join(workPaths(workDir).state, 'gaps.json'), { gaps: [] }).gaps ?? [];
  const liveGaps = readLiveGaps(workDir);
  const candidates = readCandidates(workDir);
  const seen = new Set();
  const report = [];
  for (const gap of [...staticGaps, ...liveGaps]) {
    if (seen.has(gap.gap_id)) continue;
    seen.add(gap.gap_id);
    const page = pageOf(gap, store);
    const linked = candidates.filter((candidate) => candidate.gap_id === gap.gap_id || (gap.candidate_ids ?? []).includes(candidate.candidate_id));
    const candidateIds = linked.map((candidate) => candidate.candidate_id);
    const statuses = linked.map((candidate) => candidate.status);
    const status = statuses.length === 0
      ? 'open'
      : (statuses.every((value) => value === 'applied') ? 'applied'
        : (statuses.some((value) => value === 'pending' || value === 'approved') ? 'pending' : 'rejected'));
    report.push({
      ...gap,
      source: gap.source ?? 'scan',
      target_page_title: page?.title ?? null,
      candidate_ids: candidateIds,
      candidate_statuses: statuses,
      status,
      what: describeWhat(gap, page),
      why: describeWhy(gap),
      suggestion: describeSuggestion(gap, page, candidateIds),
    });
  }
  return report;
}
