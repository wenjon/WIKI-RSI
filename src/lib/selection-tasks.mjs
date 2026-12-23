import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, workPaths } from './state.mjs';
import { sha256Checksum } from './gap-labels.mjs';

/**
 * 真实选型任务集（A2 / design D3）。
 *
 * 文件位置：<targetWorkDir>/eval/real/selection-tasks.json
 * checksum 覆盖除 frozen_at / checksum 外的全部字段（本阶段为 schema_version/version/tasks）。
 */

export const SELECTION_TASKS_SCHEMA_VERSION = 'wiki-rsi-selection-tasks/1';
export const SELECTION_INTENT_CLASSES = ['compare', 'lookup', 'decision', 'quantitative', 'procedure'];
export const SELECTION_NEXT_ACTIONS = ['answer', 'ask_clarification', 'request_material', 'escalate'];
export const SELECTION_SPLITS = ['train', 'holdout'];
export const SELECTION_MIN_TASKS = 3;
export const EVIDENCE_KINDS = ['page', 'claim'];

export function selectionTasksPath(targetDir) {
  return path.join(workPaths(path.resolve(targetDir)).eval, 'real', 'selection-tasks.json');
}

function invalidError(message) {
  const error = new Error(message);
  error.code = 'SELECTION_TASKS_INVALID';
  return error;
}

function checksumError(expected, actual) {
  const error = new Error(`选型任务集 checksum 校验失败：期望 ${expected}，实际 ${actual}`);
  error.code = 'SELECTION_TASKS_CHECKSUM_MISMATCH';
  return error;
}

function asText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/** 解析证据引用：page:<page_id> / claim:<claim_id>；不合法返回 null。 */
export function parseEvidenceRef(ref) {
  const text = asText(ref);
  const index = text.indexOf(':');
  if (index <= 0) return null;
  const kind = text.slice(0, index);
  const id = text.slice(index + 1).trim();
  if (!EVIDENCE_KINDS.includes(kind) || !id) return null;
  return { kind, id, ref: `${kind}:${id}` };
}

function normalizeTask(raw, index, errors) {
  const hint = `第 ${index + 1} 个任务`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${hint}不是对象`);
    return null;
  }
  const taskId = asText(raw.task_id);
  const task = {
    task_id: taskId,
    intent_class: asText(raw.intent_class),
    question: asText(raw.question),
    required_evidence: [],
    expected_next_action: asText(raw.expected_next_action),
    split: asText(raw.split),
    expert_conclusion: asText(raw.expert_conclusion),
  };
  if (!task.task_id) errors.push(`${hint}缺少 task_id`);
  if (!SELECTION_INTENT_CLASSES.includes(task.intent_class)) {
    errors.push(`${hint}非法 intent_class：${task.intent_class || '空'}`);
  }
  if (!task.question) errors.push(`${hint}缺少 question`);
  if (!SELECTION_NEXT_ACTIONS.includes(task.expected_next_action)) {
    errors.push(`${hint}非法 expected_next_action：${task.expected_next_action || '空'}`);
  }
  if (!SELECTION_SPLITS.includes(task.split)) errors.push(`${hint}非法 split：${task.split || '空'}`);
  const refs = raw.required_evidence ?? [];
  if (!Array.isArray(refs)) {
    errors.push(`${hint} required_evidence 必须是数组`);
  } else {
    for (const ref of refs) {
      const parsed = parseEvidenceRef(ref);
      if (!parsed) {
        errors.push(`${hint}存在非法证据引用：${String(ref)}（只支持 page:<id> / claim:<id>）`);
      } else {
        task.required_evidence.push(parsed.ref);
      }
    }
  }
  return task;
}

/** 校验并规范化任务数组；任何不合规都抛 SELECTION_TASKS_INVALID。 */
export function validateSelectionTasks(rawTasks) {
  const errors = [];
  if (!Array.isArray(rawTasks)) throw invalidError('选型任务集的 tasks 必须是数组');
  const normalized = [];
  const seen = new Set();
  rawTasks.forEach((raw, index) => {
    const task = normalizeTask(raw, index, errors);
    if (!task) return;
    if (task.task_id) {
      if (seen.has(task.task_id)) errors.push(`重复 task_id：${task.task_id}`);
      seen.add(task.task_id);
    }
    normalized.push(task);
  });
  if (errors.length) throw invalidError(`选型任务集格式错误：${errors.join('；')}`);
  return normalized;
}

export function countSelectionTasks(tasks) {
  return {
    total: tasks.length,
    train: tasks.filter((task) => task.split === 'train').length,
    holdout: tasks.filter((task) => task.split === 'holdout').length,
  };
}

/** 按 D2 的同款 canonical 规则计算 checksum（不含 frozen_at/checksum/frozen_by）。 */
export function selectionTasksChecksum(doc) {
  return sha256Checksum({
    schema_version: doc?.schema_version ?? null,
    version: doc?.version ?? null,
    tasks: doc?.tasks ?? null,
  });
}

/** 冻结真实选型任务集，写出 <targetDir>/eval/real/selection-tasks.json。 */
export function freezeSelectionTasks(targetDir, { tasks, actor = 'unknown', now = new Date().toISOString(), version } = {}) {
  const rawDoc = Array.isArray(tasks) ? {} : (tasks ?? {});
  const rawTasks = Array.isArray(tasks) ? tasks : rawDoc.tasks;
  if (!Array.isArray(rawTasks)) throw invalidError('冻结选型任务需要提供 tasks 数组');
  const normalized = validateSelectionTasks(rawTasks);
  const doc = {
    schema_version: SELECTION_TASKS_SCHEMA_VERSION,
    version: Number(rawDoc.version ?? version ?? 1),
    frozen_at: now,
    frozen_by: asText(actor) || 'unknown',
    tasks: normalized,
  };
  if (!Number.isInteger(doc.version) || doc.version < 1) throw invalidError('选型任务集 version 必须是正整数');
  doc.checksum = selectionTasksChecksum(doc);
  const file = selectionTasksPath(targetDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, doc);
  return { path: file, checksum: doc.checksum, counts: countSelectionTasks(normalized) };
}

function validateSelectionTasksDoc(doc) {
  const errors = [];
  if (doc.schema_version !== SELECTION_TASKS_SCHEMA_VERSION) {
    errors.push(`schema_version 必须是 ${SELECTION_TASKS_SCHEMA_VERSION}`);
  }
  if (!Number.isInteger(doc.version) || doc.version < 1) errors.push('version 必须是正整数');
  try {
    validateSelectionTasks(doc.tasks);
  } catch (error) {
    errors.push(error.message);
  }
  if (errors.length) throw invalidError(`选型任务集格式错误：${errors.join('；')}`);
}

/** 读取并校验选型任务集：缺文件返回 null；格式/checksum 问题抛稳定错误码。 */
export function loadSelectionTasks(targetDir) {
  const file = selectionTasksPath(targetDir);
  if (!fs.existsSync(file)) return null;
  const doc = readJson(file, null);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw invalidError('选型任务集不是合法 JSON 对象');
  validateSelectionTasksDoc(doc);
  const actual = selectionTasksChecksum(doc);
  if (doc.checksum !== actual) throw checksumError(doc.checksum, actual);
  return doc;
}

function round3(value) {
  return Number(value.toFixed(3));
}

function claimIdsOf(claims) {
  if (Array.isArray(claims)) return new Set(claims.map((claim) => asText(claim?.claim_id)).filter(Boolean));
  const list = claims?.claims ?? [];
  return new Set(Array.isArray(list) ? list.map((claim) => asText(claim?.claim_id)).filter(Boolean) : []);
}

function evidenceExists(parsed, store, claimIds) {
  if (parsed.kind === 'page') {
    try {
      return Boolean(store?.get?.(parsed.id));
    } catch {
      return false;
    }
  }
  return claimIds.has(parsed.id);
}

/**
 * 选型任务评分：
 * - evidence_presence：先按任务算证据存在率，再对任务取平均；
 * - missing_evidence：列出缺失引用与所属任务；
 * - answers 未提供时 expert_consistency=null 且 status='insufficient_data'；
 * - 任务数 < 3 时 status='insufficient_data'。
 */
export function scoreSelectionTasks(doc, { store = null, claims = [], answers = null } = {}) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.tasks)) {
    throw invalidError('选型任务集缺失，无法评分');
  }
  const tasks = doc.tasks.map((task) => ({
    ...task,
    required_evidence: (Array.isArray(task.required_evidence) ? task.required_evidence : [])
      .map(parseEvidenceRef)
      .filter(Boolean),
  }));
  const claimIds = claimIdsOf(claims);
  const missingEvidence = [];
  const taskRates = [];
  for (const task of tasks) {
    if (!task.required_evidence.length) continue;
    let present = 0;
    for (const parsed of task.required_evidence) {
      if (evidenceExists(parsed, store, claimIds)) present += 1;
      else missingEvidence.push({ task_id: task.task_id, ref: parsed.ref });
    }
    taskRates.push(present / task.required_evidence.length);
  }
  const evidencePresence = taskRates.length
    ? round3(taskRates.reduce((sum, rate) => sum + rate, 0) / taskRates.length)
    : null;

  const source = answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : null;
  const answeredTasks = source
    ? tasks.filter((task) => source[task.task_id] && typeof source[task.task_id] === 'object')
    : [];
  let nextActionConsistency = null;
  let citationCoverage = null;
  let expertConsistency = null;
  if (answeredTasks.length) {
    let actionHits = 0;
    const coverageSamples = [];
    for (const task of answeredTasks) {
      const answer = source[task.task_id];
      if (asText(answer.next_action) === task.expected_next_action) actionHits += 1;
      if (task.required_evidence.length) {
        const cited = new Set((Array.isArray(answer.cited_evidence) ? answer.cited_evidence : []).map(asText));
        const hits = task.required_evidence.filter((parsed) => cited.has(parsed.ref)).length;
        coverageSamples.push(hits / task.required_evidence.length);
      }
    }
    nextActionConsistency = round3(actionHits / answeredTasks.length);
    citationCoverage = coverageSamples.length
      ? round3(coverageSamples.reduce((sum, rate) => sum + rate, 0) / coverageSamples.length)
      : null;
    expertConsistency = nextActionConsistency;
  }

  const insufficient = tasks.length < SELECTION_MIN_TASKS || !answeredTasks.length;
  return {
    status: insufficient ? 'insufficient_data' : 'complete',
    evidence_presence: evidencePresence,
    missing_evidence: missingEvidence,
    expert_consistency: expertConsistency,
    next_action_consistency: nextActionConsistency,
    citation_coverage: citationCoverage,
    total_tasks: tasks.length,
    answered_tasks: answeredTasks.length,
  };
}
