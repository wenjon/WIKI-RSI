/**
 * A2 阶段「智能成长最小版」D5：能力问题库（CQ）、覆盖矩阵与派生视图公共工具。
 *
 * 本模块同时提供 smartness 系列模块共享的确定性工具：
 *   - 稳定序列化 + checksum（排除 checksum/generated_at/source_digest，见设计 D0）
 *   - Git HEAD 作为 source_digest（取不到则为 null）
 *   - views/smartness 视图读写
 *   - 术语归一化、证据引用解析
 * 约束：纯 Node ESM、零新增依赖、所有写盘走 state.mjs 的 writeJson。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, workPaths } from './state.mjs';
import { loadStore } from './store.mjs';
import { loadClaims } from './claims.mjs';
import { loadGlossary } from './glossary.mjs';
import * as git from './git.mjs';

export const COMPETENCY_QUESTIONS_SCHEMA_VERSION = 'wiki-rsi-competency-questions/1';
export const COMPETENCY_COVERAGE_SCHEMA_VERSION = 'wiki-rsi-competency-coverage/1';
export const COMPETENCY_VIEW_NAME = 'competency';

export const INTENT_CLASSES = ['lookup', 'compare', 'decision', 'quantitative', 'procedure'];
export const EVIDENCE_PREFIXES = ['page', 'claim', 'entity'];
export const PRIORITIES = ['high', 'medium', 'low'];
export const COMPETENCY_SPLITS = ['train', 'holdout', 'online'];
export const QUESTION_SOURCES = ['real_task', 'blind_label', 'owner', 'intel'];
export const ANSWER_GRADES = ['complete', 'partial', 'missing'];

/** checksum 计算时固定剔除的字段（设计 D0 / D5 / D6 / D8）。 */
export const CHECKSUM_EXCLUDED_KEYS = ['checksum', 'generated_at', 'source_digest'];

/* ------------------------------------------------------------------ *
 * 文本与 hash 基础工具
 * ------------------------------------------------------------------ */

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 稳定 JSON 序列化：递归按 key 字典序排序，保证同输入同字节。 */
export function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/** 计算视图 checksum：剔除 checksum/generated_at/source_digest 后的 canonical JSON。 */
export function viewChecksum(doc) {
  const payload = {};
  for (const key of Object.keys(doc ?? {})) {
    if (!CHECKSUM_EXCLUDED_KEYS.includes(key)) payload[key] = doc[key];
  }
  return `sha256:${sha256Hex(stableStringify(payload))}`;
}

/** 当前工作区 Git HEAD 短哈希；取不到返回 null（设计 D0）。 */
export function sourceDigest(workDir) {
  try {
    return git.head(workDir);
  } catch {
    return null;
  }
}

/** 术语归一化：全角转半角（NFKC）、小写、去首尾空白、压缩空白。 */
export function normalizeTerm(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/* ------------------------------------------------------------------ *
 * views/smartness 视图读写
 * ------------------------------------------------------------------ */

export function smartnessDir(workDir) {
  return path.join(workDir, 'views', 'smartness');
}

export function smartnessViewPath(workDir, name) {
  return path.join(smartnessDir(workDir), `${name}.json`);
}

export function writeSmartnessView(workDir, name, doc) {
  const jsonPath = smartnessViewPath(workDir, name);
  writeJson(jsonPath, doc);
  return { json_path: jsonPath, doc };
}

export function readSmartnessView(workDir, name) {
  return readJson(smartnessViewPath(workDir, name), null);
}

/* ------------------------------------------------------------------ *
 * 证据引用解析与存在性判定
 * ------------------------------------------------------------------ */

/** 解析 `page:<id>` / `claim:<id>` / `entity:<id>`；非法返回 null。 */
export function parseEvidenceRef(ref) {
  if (typeof ref !== 'string') return null;
  const index = ref.indexOf(':');
  if (index <= 0) return null;
  const prefix = ref.slice(0, index);
  const id = ref.slice(index + 1).trim();
  if (!EVIDENCE_PREFIXES.includes(prefix) || !id) return null;
  return { prefix, id, ref: `${prefix}:${id}` };
}

/** 加载覆盖/存在性判定所需上下文；任何一部分缺失都降级为空集合，不抛。 */
export function loadEvidenceContext(workDir) {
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
  return {
    store,
    glossary,
    claims,
    pageIds: new Set(store ? [...store.pages.keys()] : []),
    claimIds: new Set(claims.map((claim) => claim.claim_id)),
    entityIds: new Set(glossary ? [...glossary.entities.keys()] : []),
  };
}

export function evidenceRefExists(parsed, ctx) {
  if (!parsed) return false;
  if (parsed.prefix === 'page') return Boolean(ctx.pageIds?.has(parsed.id));
  if (parsed.prefix === 'claim') return Boolean(ctx.claimIds?.has(parsed.id));
  return Boolean(ctx.entityIds?.has(parsed.id));
}

/** 解析一组证据引用，返回存在/缺失清单（用于覆盖矩阵）。 */
export function resolveEvidenceRefs(refs, ctx) {
  const existing = [];
  const missing = [];
  for (const ref of refs ?? []) {
    const parsed = parseEvidenceRef(ref);
    if (parsed && evidenceRefExists(parsed, ctx)) existing.push(parsed.ref);
    else missing.push(String(ref));
  }
  return { existing, missing };
}

/** 单题覆盖等级：全部存在 complete、部分 partial、全缺或空引用 missing。 */
export function gradeQuestion(question, ctx) {
  const refs = Array.isArray(question?.required_evidence) ? question.required_evidence : [];
  if (!refs.length) return { answer_grade: 'missing', missing_evidence: [], required_evidence_count: 0 };
  const { missing } = resolveEvidenceRefs(refs, ctx);
  if (!missing.length) return { answer_grade: 'complete', missing_evidence: [], required_evidence_count: refs.length };
  if (missing.length === refs.length) {
    return { answer_grade: 'missing', missing_evidence: missing, required_evidence_count: refs.length };
  }
  return { answer_grade: 'partial', missing_evidence: missing, required_evidence_count: refs.length };
}

/* ------------------------------------------------------------------ *
 * D5 能力问题库：schema 校验 / 读写 / seed
 * ------------------------------------------------------------------ */

export function competencyQuestionsPath(workDir) {
  return path.join(workDir, 'state', 'competency-questions.json');
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 校验单个 CQ，返回规范错误列表（不抛）。 */
export function validateCompetencyQuestion(question, { existingIds = [] } = {}) {
  const errors = [];
  if (!question || typeof question !== 'object' || Array.isArray(question)) {
    return ['能力问题必须是对象'];
  }
  if (!isNonEmptyString(question.cq_id)) errors.push('缺少 cq_id');
  else if (existingIds.includes(question.cq_id)) errors.push(`cq_id 重复: ${question.cq_id}`);
  if (!isNonEmptyString(question.space_id)) errors.push('缺少 space_id');
  if (!isNonEmptyString(question.question)) errors.push('缺少 question');
  if (!INTENT_CLASSES.includes(question.intent_class)) {
    errors.push(`intent_class 非法: ${String(question.intent_class)}`);
  }
  if (!Array.isArray(question.required_evidence)) {
    errors.push('required_evidence 必须是数组');
  } else {
    for (const ref of question.required_evidence) {
      const parsed = parseEvidenceRef(ref);
      if (!parsed) errors.push(`required_evidence 前缀非法: ${String(ref)}`);
    }
  }
  if (!isNonEmptyString(question.scope)) errors.push('缺少 scope');
  if (!PRIORITIES.includes(question.priority)) errors.push(`priority 非法: ${String(question.priority)}`);
  if (!COMPETENCY_SPLITS.includes(question.split)) errors.push(`split 非法: ${String(question.split)}`);
  if (!QUESTION_SOURCES.includes(question.source)) errors.push(`source 非法: ${String(question.source)}`);
  if (!Array.isArray(question.linked_claims)) errors.push('linked_claims 必须是数组');
  if (!ANSWER_GRADES.includes(question.answer_grade)) {
    errors.push(`answer_grade 非法: ${String(question.answer_grade)}`);
  }
  if (!Number.isInteger(question.version) || question.version < 1) errors.push('version 必须是 ≥1 的整数');
  return errors;
}

export function loadCompetencyQuestions(workDir) {
  const data = readJson(competencyQuestionsPath(workDir), null);
  if (!data || !Array.isArray(data.questions)) {
    return {
      schema_version: COMPETENCY_QUESTIONS_SCHEMA_VERSION,
      version: 1,
      checksum: null,
      questions: [],
    };
  }
  return data;
}

/** 校验并整库写入 .work/state/competency-questions.json；返回写入后的文档。 */
export function writeCompetencyQuestions(workDir, questions, { now = new Date().toISOString() } = {}) {
  const errors = [];
  const existingIds = [];
  (questions ?? []).forEach((question, index) => {
    const itemErrors = validateCompetencyQuestion(question, { existingIds });
    if (itemErrors.length) errors.push(`第 ${index + 1} 条：${itemErrors.join('，')}`);
    else existingIds.push(question.cq_id);
  });
  if (errors.length) {
    const error = new Error(`能力问题库未通过 schema 校验：${errors.join('；')}`);
    error.code = 'COMPETENCY_QUESTIONS_INVALID';
    throw error;
  }
  const doc = {
    schema_version: COMPETENCY_QUESTIONS_SCHEMA_VERSION,
    version: 1,
    generated_at: now,
    source_digest: sourceDigest(workDir),
    limitations: ['能力问题库为人工维护的派生输入，答案等级会随知识库变化在覆盖矩阵中重算'],
    questions: [...(questions ?? [])].sort((a, b) => a.cq_id.localeCompare(b.cq_id)),
  };
  doc.checksum = viewChecksum(doc);
  writeJson(competencyQuestionsPath(workDir), doc);
  return doc;
}

/** 按问题文本给出弱确定性意图分类（仅用于 seed 占位，可人工覆盖）。 */
export function inferIntentClass(text) {
  const value = String(text ?? '');
  if (/多少|阈值|尺寸|扭矩|参数值|比例|时长|温度/.test(value)) return 'quantitative';
  if (/怎么|如何|步骤|顺序|排查|流程|操作/.test(value)) return 'procedure';
  if (/差别|区别|差异|关系|对比|比较|和.*相比/.test(value)) return 'compare';
  if (/要不要|是否应该|该不该|选型|建议|优先/.test(value)) return 'decision';
  return 'lookup';
}

/**
 * 从 `eval/queries.json` 生成占位 CQ（source='real_task'），answer_grade 先按覆盖矩阵计算。
 * 评测查询不是真实任务，这里只作问题库冷启动占位。
 */
export function seedCompetencyQuestionsFromQueries(workDir, {
  now = new Date().toISOString(),
  limit = 200,
  spaceId = 'root',
  split = 'train',
} = {}) {
  const queriesFile = workPaths(workDir).queries;
  const data = readJson(queriesFile, null);
  if (!data || !Array.isArray(data.queries)) {
    const error = new Error(`缺少评测查询文件，无法 seed 能力问题库: ${queriesFile}`);
    error.code = 'COMPETENCY_QUERIES_MISSING';
    throw error;
  }
  const ctx = loadEvidenceContext(workDir);
  const questions = data.queries.slice(0, limit).map((query, index) => {
    const cqId = `CQ${String(index + 1).padStart(2, '0')}`;
    const requiredEvidence = (query.expected_pages ?? []).map((pageId) => `page:${pageId}`);
    const seedQuestion = {
      cq_id: cqId,
      space_id: spaceId,
      question: String(query.query ?? '').trim(),
      intent_class: inferIntentClass(query.query),
      required_evidence: requiredEvidence,
      scope: query.coverage === true ? '评测覆盖' : '评测查询',
      priority: query.coverage === true ? 'high' : 'medium',
      split,
      source: 'real_task',
      linked_claims: [],
      answer_grade: 'missing',
      version: 1,
    };
    const grade = gradeQuestion(seedQuestion, ctx);
    seedQuestion.answer_grade = grade.answer_grade;
    return seedQuestion;
  });
  const doc = writeCompetencyQuestions(workDir, questions, { now });
  return { doc, path: competencyQuestionsPath(workDir), counts: { total: questions.length } };
}

/* ------------------------------------------------------------------ *
 * D5 覆盖矩阵（只读计算 + 视图写入）
 * ------------------------------------------------------------------ */

export function coverageMatrix(workDir, {
  spaceId = 'root',
  split = null,
  now = new Date().toISOString(),
  questions = null,
} = {}) {
  const doc = questions ? { questions } : loadCompetencyQuestions(workDir);
  const ctx = loadEvidenceContext(workDir);
  const spaces = [...new Set((doc.questions ?? []).map((question) => question.space_id))].sort();
  const selected = (doc.questions ?? []).filter((question) => (
    (spaceId === null || question.space_id === spaceId)
    && (split === null || question.split === split)
  ));
  const graded = selected.map((question) => {
    const grade = gradeQuestion(question, ctx);
    return {
      ...question,
      answer_grade: grade.answer_grade,
      missing_evidence: grade.missing_evidence,
    };
  });
  const counts = { complete: 0, partial: 0, missing: 0 };
  for (const question of graded) counts[question.answer_grade] += 1;
  const total = graded.length;
  const limitations = [];
  if (!total) limitations.push('当前空间没有能力问题，覆盖矩阵不具统计意义');
  if (!ctx.store) limitations.push('未找到 wiki 页面，页面类证据一律计为缺失');
  const report = {
    schema_version: COMPETENCY_COVERAGE_SCHEMA_VERSION,
    status: total ? 'complete' : 'insufficient_data',
    generated_at: now,
    source_digest: sourceDigest(workDir),
    space_id: spaceId,
    split,
    spaces,
    questions: graded,
    summary: {
      total,
      complete: counts.complete,
      partial: counts.partial,
      missing: counts.missing,
      coverage_rate: total ? Number((counts.complete / total).toFixed(3)) : null,
    },
    limitations,
  };
  report.checksum = viewChecksum(report);
  return report;
}

/** 覆盖矩阵落盘到 views/smartness/competency.json。 */
export function writeCompetencyCoverage(workDir, options = {}) {
  const report = coverageMatrix(workDir, options);
  const written = writeSmartnessView(workDir, COMPETENCY_VIEW_NAME, report);
  return { report, ...written };
}

/** 读取已落盘的覆盖视图（缺失返回 null）。 */
export function readCompetencyCoverage(workDir) {
  return readSmartnessView(workDir, COMPETENCY_VIEW_NAME);
}

/* ------------------------------------------------------------------ *
 * 小工具：确认视图目录未被动创建（供 CLI 默认零文件语义使用）
 * ------------------------------------------------------------------ */

export function smartnessViewExists(workDir) {
  return fs.existsSync(smartnessDir(workDir));
}
