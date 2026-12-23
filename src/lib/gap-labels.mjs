import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, workPaths } from './state.mjs';

/**
 * 盲标缺口集（A2 / design D2）。
 *
 * 文件位置：<targetWorkDir>/eval/real/gap-labels.json
 * checksum 只覆盖 {schema_version, version, space_id, split, labels}，
 * 不包含 frozen_at / checksum 本身；frozen_by 仅为审计附加字段，同样不参与 checksum。
 */

export const GAP_LABELS_SCHEMA_VERSION = 'wiki-rsi-gap-labels/1';
export const GAP_LABEL_EXPECTED = ['positive', 'negative'];
export const GAP_LABEL_SPLITS = ['train', 'holdout'];
export const GAP_LABEL_MIN_SAMPLES = 5;
// 与检测器输出保持一致，并覆盖 D2 明确要求的最小集合。
export const GAP_TYPES = [
  'broken_link',
  'missing_claim',
  'contradiction',
  'coverage_gap',
  'alias_missing',
  'stale_content',
  'entity_missing',
  'cross_page_conflict',
  'semantic_gap',
  'engineer_note',
];

export const MATCH_SEPARATOR = '\u0000';

export function gapLabelsPath(targetDir) {
  return path.join(workPaths(path.resolve(targetDir)).eval, 'real', 'gap-labels.json');
}

function sortCanonical(value) {
  if (Array.isArray(value)) return value.map(sortCanonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sortCanonical(value[key]);
    }
    return out;
  }
  return value;
}

/** 稳定序列化：对象键递归排序，数组保持顺序。 */
export function canonicalJson(value) {
  return JSON.stringify(sortCanonical(value));
}

/** 按 D0 规则生成 sha256:<hex> 校验和。 */
export function sha256Checksum(value) {
  const hex = crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
  return `sha256:${hex}`;
}

function invalidError(message) {
  const error = new Error(message);
  error.code = 'GAP_LABELS_INVALID';
  return error;
}

function checksumError(expected, actual) {
  const error = new Error(`盲标缺口集 checksum 校验失败：期望 ${expected}，实际 ${actual}`);
  error.code = 'GAP_LABELS_CHECKSUM_MISMATCH';
  return error;
}

function asText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function normalizeEvidence(value, errors, hint) {
  if (value === null || value === undefined) return { doc_ids: [], quotes: [] };
  if (typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${hint} evidence 必须是对象`);
    return { doc_ids: [], quotes: [] };
  }
  const docIds = value.doc_ids ?? [];
  const quotes = value.quotes ?? [];
  if (!Array.isArray(docIds)) errors.push(`${hint} evidence.doc_ids 必须是数组`);
  if (!Array.isArray(quotes)) errors.push(`${hint} evidence.quotes 必须是数组`);
  const normalizedDocIds = Array.isArray(docIds) ? docIds.map(asText) : [];
  const normalizedQuotes = Array.isArray(quotes) ? quotes.map(asText) : [];
  return { doc_ids: normalizedDocIds, quotes: normalizedQuotes };
}

function normalizeLabel(raw, index, errors) {
  const hint = `第 ${index + 1} 条标签`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${hint}不是对象`);
    return null;
  }
  const label = {
    label_id: asText(raw.label_id),
    gap_type: asText(raw.gap_type),
    page_id: asText(raw.page_id),
    entity: asText(raw.entity),
    expected: asText(raw.expected),
    split: asText(raw.split),
    annotator: asText(raw.annotator),
    evidence: normalizeEvidence(raw.evidence, errors, hint),
    notes: asText(raw.notes),
  };
  if (!label.label_id) errors.push(`${hint}缺少 label_id`);
  if (!GAP_TYPES.includes(label.gap_type)) errors.push(`${hint}非法 gap_type：${label.gap_type || '空'}`);
  if (!GAP_LABEL_EXPECTED.includes(label.expected)) errors.push(`${hint}非法 expected：${label.expected || '空'}`);
  if (!GAP_LABEL_SPLITS.includes(label.split)) errors.push(`${hint}非法 split：${label.split || '空'}`);
  return label;
}

/** 校验并规范化标签数组；任何不合规都抛 GAP_LABELS_INVALID。 */
export function validateGapLabels(rawLabels) {
  const errors = [];
  if (!Array.isArray(rawLabels)) throw invalidError('盲标缺口集的 labels 必须是数组');
  const normalized = [];
  const seen = new Set();
  rawLabels.forEach((raw, index) => {
    const label = normalizeLabel(raw, index, errors);
    if (!label) return;
    if (label.label_id) {
      if (seen.has(label.label_id)) errors.push(`重复 label_id：${label.label_id}`);
      seen.add(label.label_id);
    }
    normalized.push(label);
  });
  if (errors.length) throw invalidError(`盲标缺口集格式错误：${errors.join('；')}`);
  return normalized;
}

export function countGapLabels(labels) {
  const counts = {
    total: labels.length,
    positives: labels.filter((label) => label.expected === 'positive').length,
    negatives: labels.filter((label) => label.expected === 'negative').length,
    train: labels.filter((label) => label.split === 'train').length,
    holdout: labels.filter((label) => label.split === 'holdout').length,
  };
  return counts;
}

/** 按 D2 规则计算 checksum（仅覆盖固定 5 个字段）。 */
export function gapLabelsChecksum(doc) {
  return sha256Checksum({
    schema_version: doc?.schema_version ?? null,
    version: doc?.version ?? null,
    space_id: doc?.space_id ?? null,
    split: doc?.split ?? null,
    labels: doc?.labels ?? null,
  });
}

/**
 * 冻结盲标缺口集：校验后写入 <targetDir>/eval/real/gap-labels.json，返回 {path, checksum, counts}。
 * labels 支持标签数组或含 labels 字段的原始文档。
 */
export function freezeGapLabels(targetDir, { labels, actor = 'unknown', now = new Date().toISOString(), spaceId, version } = {}) {
  const rawDoc = Array.isArray(labels) ? {} : (labels ?? {});
  const rawLabels = Array.isArray(labels) ? labels : rawDoc.labels;
  if (!Array.isArray(rawLabels)) throw invalidError('冻结盲标需要提供 labels 数组');
  const normalized = validateGapLabels(rawLabels);
  const doc = {
    schema_version: GAP_LABELS_SCHEMA_VERSION,
    version: Number(rawDoc.version ?? version ?? 1),
    space_id: asText(rawDoc.space_id ?? spaceId ?? 'root') || 'root',
    frozen_at: now,
    frozen_by: asText(actor) || 'unknown',
    split: {
      train: normalized.filter((label) => label.split === 'train').length,
      holdout: normalized.filter((label) => label.split === 'holdout').length,
    },
    labels: normalized,
  };
  if (!Number.isInteger(doc.version) || doc.version < 1) throw invalidError('盲标缺口集 version 必须是正整数');
  doc.checksum = gapLabelsChecksum(doc);
  const file = gapLabelsPath(targetDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, doc);
  return { path: file, checksum: doc.checksum, counts: countGapLabels(normalized) };
}

function validateGapLabelsDoc(doc) {
  const errors = [];
  if (doc.schema_version !== GAP_LABELS_SCHEMA_VERSION) {
    errors.push(`schema_version 必须是 ${GAP_LABELS_SCHEMA_VERSION}`);
  }
  if (!Number.isInteger(doc.version) || doc.version < 1) errors.push('version 必须是正整数');
  if (typeof doc.space_id !== 'string' || !doc.space_id.trim()) errors.push('space_id 必须是非空字符串');
  if (!doc.split || typeof doc.split !== 'object' || Array.isArray(doc.split)) {
    errors.push('split 必须是对象');
  } else {
    for (const key of GAP_LABEL_SPLITS) {
      if (!Number.isInteger(doc.split[key]) || doc.split[key] < 0) errors.push(`split.${key} 必须是非负整数`);
    }
  }
  let normalized;
  try {
    normalized = validateGapLabels(doc.labels);
  } catch (error) {
    errors.push(error.message);
  }
  if (errors.length) throw invalidError(`盲标缺口集格式错误：${errors.join('；')}`);
  return normalized;
}

/** 读取并校验盲标缺口集：缺文件返回 null；格式/checksum 问题抛稳定错误码。 */
export function loadGapLabels(targetDir) {
  const file = gapLabelsPath(targetDir);
  if (!fs.existsSync(file)) return null;
  const doc = readJson(file, null);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw invalidError('盲标缺口集不是合法 JSON 对象');
  validateGapLabelsDoc(doc);
  const actual = gapLabelsChecksum(doc);
  if (doc.checksum !== actual) throw checksumError(doc.checksum, actual);
  return doc;
}

export function matchKey(gapType, pageId, entity) {
  return [asText(gapType), asText(pageId), asText(entity)].join(MATCH_SEPARATOR);
}

function round3(value) {
  return Number(value.toFixed(3));
}

function computeBucket(labels, predictionKeys) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let positives = 0;
  let negatives = 0;
  for (const label of labels) {
    if (!GAP_LABEL_EXPECTED.includes(label.expected)) continue;
    const hit = predictionKeys.has(matchKey(label.gap_type, label.page_id, label.entity));
    if (label.expected === 'positive') {
      positives += 1;
      if (hit) tp += 1;
      else fn += 1;
    } else {
      negatives += 1;
      if (hit) fp += 1;
      else tn += 1;
    }
  }
  const sufficient = positives >= GAP_LABEL_MIN_SAMPLES && negatives >= GAP_LABEL_MIN_SAMPLES;
  return {
    status: sufficient ? 'complete' : 'insufficient_data',
    precision: sufficient && tp + fp > 0 ? round3(tp / (tp + fp)) : null,
    recall: sufficient && positives > 0 ? round3(tp / positives) : null,
    // 没有负样本时 FPR 不可定义，必须为 null，不得写 0。
    fpr: sufficient && negatives > 0 ? round3(fp / negatives) : null,
    positives,
    negatives,
    tp,
    fp,
    fn,
    tn,
  };
}

/**
 * 盲标评分：positive 命中为 TP；negative 命中为 FP。
 * 正/负样本任一少于 5 条即 status='insufficient_data' 且指标为 null。
 */
export function scoreGapLabels(doc, { predictions = [] } = {}) {
  if (!doc || typeof doc !== 'object') throw invalidError('盲标缺口集缺失，无法评分');
  const gapList = Array.isArray(predictions) ? predictions : (predictions?.gaps ?? []);
  const predictionKeys = new Set(
    gapList
      .filter((gap) => gap && typeof gap === 'object')
      .map((gap) => matchKey(gap.gap_type, gap.page_id, gap.entity)),
  );
  const labels = Array.isArray(doc.labels) ? doc.labels : [];
  const overall = computeBucket(labels, predictionKeys);
  const splits = {};
  for (const split of GAP_LABEL_SPLITS) {
    splits[split] = computeBucket(labels.filter((label) => label.split === split), predictionKeys);
  }
  return {
    status: overall.status,
    precision: overall.precision,
    recall: overall.recall,
    fpr: overall.fpr,
    positives: overall.positives,
    negatives: overall.negatives,
    tp: overall.tp,
    fp: overall.fp,
    fn: overall.fn,
    tn: overall.tn,
    splits,
  };
}
