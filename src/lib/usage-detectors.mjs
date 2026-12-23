import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, workPaths } from './state.mjs';
import { canonicalJson, sha256Checksum } from './gap-labels.mjs';
import {
  USAGE_DEFINITION_VERSION,
  dataCutoffOf,
  filterByRetention,
  loadUsageConfig,
  readUsageEvents,
  usagePaths,
} from './usage-events.mjs';

/**
 * v1.0 阶段 B1：使用事件检测器（design D7）。
 *
 * 输出（全部落 `views/usage/`，带 definition_version / data_cutoff / source_digest /
 * checksum，可重复回放逐字节一致）：
 * - `gaps-live.json`：覆盖缺口聚类（support >= min_support；不写查询原文）。
 * - `system.json`：系统问题（fallback / 预算截断 / 外部降级 / 剪枝 / 未落地引用 /
 *   转人工），绝不写入知识缺口，避免把可观测性问题误报为内容缺口。
 * - `content-errors.json`：绑定 claim_id 的内容错误聚类，只给 `candidate_hint`
 *   证据视图，不写 staging 候选（避免绕过治理门禁）。
 *
 * 副作用（仅显式 enabled 且存在事件时）：
 * - 合并 `state/gaps-live.json`（保留既有 gap 与既有顶层字段，只替换 source=usage 的条目）。
 * - 向 `meta/feedback.jsonl` 追加负反馈证据行（`source:"usage"`，按 feedback_id 去重）。
 */

export const USAGE_DETECTOR_COVERAGE = 'usage-coverage-v1';
export const USAGE_DETECTOR_SYSTEM = 'usage-system-v1';
export const USAGE_DETECTOR_CONTENT = 'usage-content-error-v1';

/** 低置信度 / 低证据阈值（与 v0.1 标定的覆盖阈值 0.15 对齐，可随定义版本演进）。 */
export const LOW_CONFIDENCE = 0.35;
export const LOW_EVIDENCE = 0.15;

const CONTENT_REASON_CODES = ['stale_content', 'unsupported_citation', 'conflict'];
const COVERAGE_REASON_CODES = ['missing_material', 'wrong_answer', 'other'];

const REASON_TEXT = {
  missing_material: '用户反馈缺少可回答的材料/来源',
  stale_content: '用户反馈内容已过期',
  unsupported_citation: '用户反馈引用不足以支持结论',
  wrong_answer: '用户反馈答案错误',
  conflict: '用户反馈多页说法冲突',
  other: '其他负反馈（原因码未细分）',
  unspecified: '负反馈未提供原因码',
};

const CONTENT_OPERATION = {
  stale_content: 'MARK_STALE',
  unsupported_citation: 'UPDATE_SOURCE',
  conflict: 'ADD_CONFLICT',
};

function shortHash(text, length = 16) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, length);
}

function compareText(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function sortedCounts(map) {
  const out = {};
  for (const key of [...map.keys()].sort(compareText)) out[key] = map.get(key);
  return out;
}

function sortedArray(set) {
  return [...set].sort(compareText);
}

function bumpCount(map, key) {
  const name = String(key ?? 'unknown');
  map.set(name, (map.get(name) ?? 0) + 1);
}

function clusterKeyFor(event) {
  if (!isNonEmptyString(event.query_hash)) return null;
  return shortHash(`usage-cluster:${canonicalJson({ q: event.query_hash, s: event.space_id ?? 'root' })}`, 16);
}

function noteEvent(group, event) {
  if (isNonEmptyString(event.event_id)) group.eventIds.add(event.event_id);
  const at = typeof event.occurred_at === 'string' ? event.occurred_at : null;
  if (at) {
    if (group.firstSeen === null || at < group.firstSeen) group.firstSeen = at;
    if (group.lastSeen === null || at > group.lastSeen) group.lastSeen = at;
  }
  bumpCount(group.channels, event.channel ?? 'unknown');
}

function newGroup(key, event) {
  return {
    key,
    spaceId: event.space_id ?? 'root',
    queryHash: isNonEmptyString(event.query_hash) ? event.query_hash : null,
    signals: new Map(),
    reasonCodes: new Map(),
    eventIds: new Set(),
    channels: new Map(),
    traceDigests: new Set(),
    firstSeen: null,
    lastSeen: null,
    minConfidence: null,
    minEvidence: null,
    stopReasons: new Map(),
  };
}

function collectCoverageGroups(events) {
  const repeated = new Map();
  for (const event of events) {
    if (event.event_type !== 'query_result') continue;
    const key = clusterKeyFor(event);
    if (!key) continue;
    repeated.set(key, (repeated.get(key) ?? 0) + 1);
  }

  const groups = new Map();
  for (const event of events) {
    const key = clusterKeyFor(event);
    if (!key) continue;
    const signals = [];
    const reasonCodes = [];
    if (event.event_type === 'query_result') {
      if (event.coverage_gap === true) signals.push('coverage_gap');
      if (typeof event.confidence === 'number' && event.confidence < LOW_CONFIDENCE) signals.push('low_confidence');
      if (typeof event.evidence_score === 'number' && event.evidence_score < LOW_EVIDENCE) signals.push('low_evidence');
      if ((repeated.get(key) ?? 0) >= 2) signals.push('repeated_query');
    } else if (event.event_type === 'answer_feedback') {
      if (event.helpful === true) continue;
      const reason = typeof event.reason_code === 'string' ? event.reason_code : 'unspecified';
      // 绑定 claim_id 的内容错误单独进 content-errors 视图，不进覆盖缺口。
      if (CONTENT_REASON_CODES.includes(reason) && isNonEmptyString(event.claim_id)) continue;
      signals.push(`negative_feedback:${COVERAGE_REASON_CODES.includes(reason) ? reason : 'unspecified'}`);
      reasonCodes.push(reason);
    } else if (event.event_type === 'citation_event') {
      if (event.citation_missing !== true) continue;
      signals.push('citation_missing');
    } else if (event.event_type === 'task_outcome') {
      if (event.status === 'abandoned') signals.push('task_abandoned');
      else if (event.status === 'repeated_query') signals.push('repeated_query');
      // handoff（转人工）等状态归系统流程视图，不误报为覆盖缺口。
      else continue;
    } else {
      continue;
    }
    if (signals.length === 0) continue;

    let group = groups.get(key);
    if (!group) {
      group = newGroup(key, event);
      groups.set(key, group);
    }
    for (const signal of signals) bumpCount(group.signals, signal);
    for (const reason of reasonCodes) bumpCount(group.reasonCodes, reason);
    noteEvent(group, event);
    if (event.event_type === 'query_result') {
      if (typeof event.confidence === 'number') {
        group.minConfidence = group.minConfidence === null ? event.confidence : Math.min(group.minConfidence, event.confidence);
      }
      if (typeof event.evidence_score === 'number') {
        group.minEvidence = group.minEvidence === null ? event.evidence_score : Math.min(group.minEvidence, event.evidence_score);
      }
      if (event.route_trace && typeof event.route_trace === 'object') {
        group.traceDigests.add(shortHash(canonicalJson(event.route_trace), 12));
      }
      if (typeof event.stop_reason === 'string') bumpCount(group.stopReasons, event.stop_reason);
    }
  }
  return groups;
}

function signalsLabel(signals) {
  return [...signals.keys()].sort(compareText).map((key) => `${key}×${signals.get(key)}`).join('、');
}

function buildCoverageGap(group, support) {
  const gapId = `gap:usage:${group.key.slice(0, 16)}`;
  const severity = (group.minEvidence !== null && group.minEvidence < 0.05) || support >= 3 ? 'high' : 'medium';
  const eventIds = sortedArray(group.eventIds).slice(0, 5);
  return {
    gap_id: gapId,
    page_id: null,
    gap_type: 'coverage_gap',
    detector: USAGE_DETECTOR_COVERAGE,
    target: `使用事件聚类 ${group.key.slice(0, 8)}`,
    query: null,
    source: 'usage',
    dedupe_key: group.key,
    occurrences: support,
    severity,
    evidence: eventIds.map((eventId) => ({
      kind: 'usage_event',
      event_id: eventId,
      locator: `usage:${eventId}`,
      text: `使用事件 ${eventId} 命中覆盖缺口信号：${signalsLabel(group.signals)}`,
    })),
    context: {
      usage_cluster_key: group.key,
      query_hash: group.queryHash,
      space_id: group.spaceId,
      threshold: { low_confidence: LOW_CONFIDENCE, low_evidence: LOW_EVIDENCE },
      confidence: group.minConfidence,
      evidence_score: group.minEvidence,
      signals: sortedCounts(group.signals),
      reason_codes: sortedCounts(group.reasonCodes),
      trace_digests: sortedArray(group.traceDigests),
      stop_reasons: sortedCounts(group.stopReasons),
      channels: sortedCounts(group.channels),
      first_seen_at: group.firstSeen,
      last_seen_at: group.lastSeen,
      event_count: support,
    },
    created_at: group.firstSeen,
    last_seen_at: group.lastSeen,
  };
}

function buildCoverageDoc(groups, { minSupport, dataCutoff }) {
  const clusters = [];
  for (const group of groups.values()) {
    const support = group.eventIds.size;
    if (support < minSupport) continue;
    const gap = buildCoverageGap(group, support);
    clusters.push({
      cluster_key: group.key,
      gap_id: gap.gap_id,
      space_id: group.spaceId,
      query_hash: group.queryHash,
      support,
      first_seen_at: group.firstSeen,
      last_seen_at: group.lastSeen,
      severity: gap.severity,
      signals: sortedCounts(group.signals),
      reason_codes: sortedCounts(group.reasonCodes),
      trace_digests: sortedArray(group.traceDigests),
      channels: sortedCounts(group.channels),
      event_ids: sortedArray(group.eventIds).slice(0, 32),
      gap,
    });
  }
  clusters.sort((a, b) => b.support - a.support || compareText(a.cluster_key, b.cluster_key));
  return {
    schema_version: '1.0',
    detector: USAGE_DETECTOR_COVERAGE,
    definition_version: USAGE_DEFINITION_VERSION,
    generated_from: 'state/usage-events.jsonl',
    data_cutoff: dataCutoff,
    min_support: minSupport,
    thresholds: { low_confidence: LOW_CONFIDENCE, low_evidence: LOW_EVIDENCE },
    clusters,
    insufficient_data: clusters.length === 0,
  };
}

function normalizeSystemReason(value) {
  const text = String(value ?? '').trim();
  if (!text) return 'unknown';
  const head = text.split(':')[0].trim().toLowerCase().replace(/\s+/g, '_');
  return head.slice(0, 40) || 'unknown';
}

function collectSystemGroups(events) {
  const groups = new Map();
  const add = (category, reason, event) => {
    const reasonCode = normalizeSystemReason(reason);
    const key = `system:${category}:${reasonCode}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        category,
        reasonCode,
        eventIds: new Set(),
        spaceIds: new Set(),
        channels: new Map(),
        eventTypes: new Map(),
        stopReasons: new Map(),
        firstSeen: null,
        lastSeen: null,
      };
      groups.set(key, group);
    }
    if (isNonEmptyString(event.event_id)) group.eventIds.add(event.event_id);
    if (isNonEmptyString(event.space_id)) group.spaceIds.add(event.space_id);
    bumpCount(group.channels, event.channel ?? 'unknown');
    bumpCount(group.eventTypes, event.event_type ?? 'unknown');
    const at = typeof event.occurred_at === 'string' ? event.occurred_at : null;
    if (at) {
      if (group.firstSeen === null || at < group.firstSeen) group.firstSeen = at;
      if (group.lastSeen === null || at > group.lastSeen) group.lastSeen = at;
    }
  };

  for (const event of events) {
    if (event.event_type === 'query_result') {
      if (isNonEmptyString(event.fallback_reason)) add('fallback', event.fallback_reason, event);
      const trace = event.route_trace && typeof event.route_trace === 'object' ? event.route_trace : {};
      if (event.truncated === true || trace.truncated === true) add('budget', 'truncated', event);
      const stop = event.stop_reason ?? trace.stop_reason;
      if (isNonEmptyString(stop)) add('stop', stop, event);
      continue;
    }
    if (event.event_type === 'agent_step') {
      if (isNonEmptyString(event.fallback_reason)) add('fallback', event.fallback_reason, event);
      if (event.external_degraded === true) add('degrade', 'external_degraded', event);
      if (isNonEmptyString(event.prune_reason)) add('prune', event.prune_reason, event);
      if (event.llm_ungrounded_citation === true) add('citation', 'llm_ungrounded_citation', event);
      continue;
    }
    if (event.event_type === 'task_outcome') {
      if (event.status === 'handoff') add('process', 'handoff', event);
      if (isNonEmptyString(event.stop_reason)) add('stop', event.stop_reason, event);
      continue;
    }
    if (event.event_type === 'citation_event') {
      if (event.citation_missing === true) add('citation', 'citation_missing', event);
    }
  }
  return groups;
}

function buildSystemDoc(events, { dataCutoff }) {
  const groups = collectSystemGroups(events);
  const signals = [];
  const byCategory = new Map();
  const byReason = new Map();
  const byEventType = new Map();
  for (const group of groups.values()) {
    const support = group.eventIds.size;
    signals.push({
      key: group.key,
      category: group.category,
      reason_code: group.reasonCode,
      support,
      first_seen_at: group.firstSeen,
      last_seen_at: group.lastSeen,
      space_ids: sortedArray(group.spaceIds),
      channels: sortedCounts(group.channels),
      event_types: sortedCounts(group.eventTypes),
      event_ids: sortedArray(group.eventIds).slice(0, 32),
    });
    byCategory.set(group.category, (byCategory.get(group.category) ?? 0) + support);
    byReason.set(group.reasonCode, (byReason.get(group.reasonCode) ?? 0) + support);
    for (const [type, count] of group.eventTypes) {
      byEventType.set(type, (byEventType.get(type) ?? 0) + count);
    }
  }
  signals.sort((a, b) => b.support - a.support || compareText(a.key, b.key));
  return {
    schema_version: '1.0',
    detector: USAGE_DETECTOR_SYSTEM,
    definition_version: USAGE_DEFINITION_VERSION,
    generated_from: 'state/usage-events.jsonl',
    data_cutoff: dataCutoff,
    note: '系统问题视图：不写入知识缺口，仅作可观测性与路由调整证据。',
    signals,
    counts: {
      signals: signals.length,
      by_category: sortedCounts(byCategory),
      by_reason_code: sortedCounts(byReason),
      by_event_type: sortedCounts(byEventType),
    },
    insufficient_data: signals.length === 0,
  };
}

function collectContentGroups(events) {
  const groups = new Map();
  for (const event of events) {
    if (event.event_type !== 'answer_feedback') continue;
    if (!CONTENT_REASON_CODES.includes(event.reason_code)) continue;
    if (!isNonEmptyString(event.claim_id)) continue;
    const key = shortHash(canonicalJson({
      claim_id: event.claim_id,
      reason_code: event.reason_code,
      page_id: event.page_id ?? null,
      space_id: event.space_id ?? 'root',
    }), 16);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        claimId: event.claim_id,
        pageId: isNonEmptyString(event.page_id) ? event.page_id : null,
        reasonCode: event.reason_code,
        spaceId: event.space_id ?? 'root',
        eventIds: new Set(),
        firstSeen: null,
        lastSeen: null,
      };
      groups.set(key, group);
    }
    if (isNonEmptyString(event.event_id)) group.eventIds.add(event.event_id);
    const at = typeof event.occurred_at === 'string' ? event.occurred_at : null;
    if (at) {
      if (group.firstSeen === null || at < group.firstSeen) group.firstSeen = at;
      if (group.lastSeen === null || at > group.lastSeen) group.lastSeen = at;
    }
  }
  return groups;
}

function buildContentDoc(events, { dataCutoff }) {
  const clusters = [];
  for (const group of collectContentGroups(events).values()) {
    clusters.push({
      cluster_key: group.key,
      claim_id: group.claimId,
      page_id: group.pageId,
      space_id: group.spaceId,
      reason_code: group.reasonCode,
      support: group.eventIds.size,
      first_seen_at: group.firstSeen,
      last_seen_at: group.lastSeen,
      event_ids: sortedArray(group.eventIds).slice(0, 32),
      candidate_hint: {
        operation: CONTENT_OPERATION[group.reasonCode] ?? 'UPDATE_SOURCE',
        claim_id: group.claimId,
        page_id: group.pageId,
        reason_text: REASON_TEXT[group.reasonCode] ?? '内容错误（原因码未细分）',
        note: 'B1 仅输出证据视图，不写 staging 候选；如需修复应由治理流程生成候选。',
      },
    });
  }
  clusters.sort((a, b) => b.support - a.support || compareText(a.cluster_key, b.cluster_key));
  return {
    schema_version: '1.0',
    detector: USAGE_DETECTOR_CONTENT,
    definition_version: USAGE_DEFINITION_VERSION,
    generated_from: 'state/usage-events.jsonl',
    data_cutoff: dataCutoff,
    clusters,
    insufficient_data: clusters.length === 0,
  };
}

function buildMetaFeedbackEntries(events) {
  const entries = [];
  for (const event of events) {
    let decision = null;
    let reasonCode = 'other';
    if (event.event_type === 'answer_feedback') {
      if (event.helpful === true) continue;
      decision = 'not_helpful';
      reasonCode = typeof event.reason_code === 'string' ? event.reason_code : 'unspecified';
    } else if (event.event_type === 'deliverable_feedback') {
      if (event.decision !== 'rejected' && event.decision !== 'partially_adopted') continue;
      decision = event.decision;
      reasonCode = typeof event.reason_code === 'string' ? event.reason_code : 'other';
    } else {
      continue;
    }
    const feedbackId = `fb-usage-${shortHash(canonicalJson({
      event_id: event.event_id ?? null,
      space_id: event.space_id ?? 'root',
      reason_code: reasonCode,
    }), 12)}`;
    entries.push({
      feedback_id: feedbackId,
      candidate_id: null,
      space_id: event.space_id ?? 'root',
      operation: null,
      risk: null,
      features: {
        channel: event.channel ?? 'cli',
        role: event.role ?? null,
        reason_code: reasonCode,
        event_type: event.event_type,
      },
      decision,
      reason_code: reasonCode,
      reason_text: REASON_TEXT[reasonCode] ?? REASON_TEXT.other,
      before: null,
      after: null,
      source: 'usage',
      actor: event.actor_key ?? null,
    });
  }
  return entries;
}

function readMetaFeedbackIds(file) {
  const ids = new Set();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return ids;
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value.feedback_id === 'string') ids.add(value.feedback_id);
    } catch {
      // 损坏行忽略。
    }
  }
  return ids;
}

function appendMetaFeedback(workDir, entries) {
  if (entries.length === 0) return 0;
  const file = usagePaths(workDir).metaFeedback;
  const existingIds = readMetaFeedbackIds(file);
  const fresh = entries
    .filter((entry) => !existingIds.has(entry.feedback_id))
    .sort((a, b) => compareText(a.feedback_id, b.feedback_id));
  if (fresh.length === 0) return 0;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${fresh.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
    return fresh.length;
  } catch (error) {
    return { error: error.message };
  }
}

function eventsFileDigest(workDir) {
  const file = usagePaths(workDir).events;
  try {
    const bytes = fs.readFileSync(file);
    return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
  } catch {
    return `sha256:${crypto.createHash('sha256').update('').digest('hex')}`;
  }
}

function relativePath(workDir, file) {
  return path.relative(workDir, file).split(path.sep).join('/');
}

function countEventsByType(events) {
  const counts = new Map();
  for (const event of events) bumpCount(counts, event.event_type ?? 'unknown');
  return counts;
}

function writeUsageViews(workDir, { coverageDoc, systemDoc, contentDoc, events, manifestExtras }) {
  const p = usagePaths(workDir);
  fs.mkdirSync(p.viewsDir, { recursive: true });
  writeJson(p.gapsView, coverageDoc);
  writeJson(p.systemView, systemDoc);
  writeJson(p.contentErrorsView, contentDoc);
  const files = [
    { name: 'gaps-live.json', checksum: sha256Checksum(coverageDoc) },
    { name: 'system.json', checksum: sha256Checksum(systemDoc) },
    { name: 'content-errors.json', checksum: sha256Checksum(contentDoc) },
  ];
  const manifest = {
    schema_version: '1.0',
    definition_version: USAGE_DEFINITION_VERSION,
    detector_set: [USAGE_DETECTOR_COVERAGE, USAGE_DETECTOR_SYSTEM, USAGE_DETECTOR_CONTENT],
    generated_from: 'state/usage-events.jsonl',
    source_digest: eventsFileDigest(workDir),
    data_cutoff: manifestExtras.dataCutoff,
    event_count: events.length,
    event_types: sortedCounts(countEventsByType(events)),
    min_support: manifestExtras.minSupport,
    retention_days: manifestExtras.retentionDays,
    files,
    checksums: Object.fromEntries(files.map((file) => [file.name, file.checksum])),
    partial: false,
    stale: false,
    insufficient_data: coverageDoc.clusters.length === 0,
  };
  manifest.checksum = sha256Checksum(manifest);
  writeJson(p.manifest, manifest);
  return [p.gapsView, p.systemView, p.contentErrorsView, p.manifest];
}

function mergeLiveGaps(workDir, gapObjects, dataCutoff) {
  const file = workPaths(workDir).liveGaps;
  const existing = readJson(file, null);
  const existingDoc = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : null;
  const existingGaps = Array.isArray(existingDoc?.gaps) ? existingDoc.gaps : [];
  const others = existingGaps.filter((gap) => !(gap && gap.source === 'usage' && gap.detector === USAGE_DETECTOR_COVERAGE));
  const removed = existingGaps.length - others.length;
  if (gapObjects.length === 0 && removed === 0 && existingDoc === null) {
    return { wrote: false, merged: 0, removed: 0 };
  }
  const merged = [...others, ...gapObjects];
  const rest = {};
  if (existingDoc) {
    for (const [key, value] of Object.entries(existingDoc)) {
      if (key === 'gaps' || key === 'generated_at') continue;
      rest[key] = value;
    }
  }
  const doc = {
    generated_at: existingDoc?.generated_at ?? dataCutoff,
    ...rest,
    gaps: merged,
  };
  writeJson(file, doc);
  return { wrote: true, merged: gapObjects.length, removed };
}

/**
 * 执行使用事件检测器（显式 enabled 才写文件；关闭时零文件返回）。
 *
 * @returns {{status:string, ...}} status ∈ disabled | no_events | ok
 */
export function runUsageDetectors(workDir, options = {}) {
  const config = loadUsageConfig(workDir);
  if (!config.valid || config.enabled !== true) {
    return { status: 'disabled', writes: [] };
  }
  const allEvents = readUsageEvents(workDir);
  if (allEvents.length === 0) {
    return { status: 'no_events', event_count: 0, writes: [] };
  }

  const dataCutoff = dataCutoffOf(allEvents);
  const kept = filterByRetention(allEvents, {
    dataCutoff,
    retentionDays: config.retention_days,
  });
  const minSupport = Number.isInteger(options.minSupport) && options.minSupport >= 1
    ? options.minSupport
    : config.min_support;

  const coverageDoc = buildCoverageDoc(collectCoverageGroups(kept), { minSupport, dataCutoff });
  const systemDoc = buildSystemDoc(kept, { dataCutoff });
  const contentDoc = buildContentDoc(kept, { dataCutoff });
  const files = writeUsageViews(workDir, {
    coverageDoc,
    systemDoc,
    contentDoc,
    events: kept,
    manifestExtras: { dataCutoff, minSupport, retentionDays: config.retention_days },
  });

  const gapObjects = coverageDoc.clusters.map((cluster) => cluster.gap);
  const merge = mergeLiveGaps(workDir, gapObjects, dataCutoff);
  if (merge.wrote) files.push(workPaths(workDir).liveGaps);

  const feedbackEntries = buildMetaFeedbackEntries(kept);
  const appended = appendMetaFeedback(workDir, feedbackEntries);
  const feedbackAppended = typeof appended === 'number' ? appended : 0;
  const feedbackError = typeof appended === 'number' ? null : appended.error;
  if (feedbackAppended > 0) files.push(usagePaths(workDir).metaFeedback);

  return {
    status: 'ok',
    data_cutoff: dataCutoff,
    event_count: kept.length,
    total_event_count: allEvents.length,
    clusters: coverageDoc.clusters.length,
    gaps_merged: merge.merged,
    removed_stale_gaps: merge.removed,
    system_signals: systemDoc.signals.length,
    content_errors: contentDoc.clusters.length,
    feedback_appended: feedbackAppended,
    feedback_error: feedbackError,
    writes: files.map((file) => relativePath(workDir, file)),
    views: {
      gaps_live: relativePath(workDir, usagePaths(workDir).gapsView),
      system: relativePath(workDir, usagePaths(workDir).systemView),
      content_errors: relativePath(workDir, usagePaths(workDir).contentErrorsView),
      manifest: relativePath(workDir, usagePaths(workDir).manifest),
    },
  };
}

/** 只读视图构建（测试 / 调试用，不落盘）。 */
export function buildUsageViews(workDir, options = {}) {
  const config = loadUsageConfig(workDir);
  const events = readUsageEvents(workDir);
  const dataCutoff = dataCutoffOf(events);
  const kept = filterByRetention(events, { dataCutoff, retentionDays: config.retention_days });
  const minSupport = Number.isInteger(options.minSupport) && options.minSupport >= 1
    ? options.minSupport
    : config.min_support;
  return {
    coverage: buildCoverageDoc(collectCoverageGroups(kept), { minSupport, dataCutoff }),
    system: buildSystemDoc(kept, { dataCutoff }),
    content: buildContentDoc(kept, { dataCutoff }),
    feedback: buildMetaFeedbackEntries(kept),
  };
}
