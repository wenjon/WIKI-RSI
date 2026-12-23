/**
 * A2 阶段「智能成长最小版」D7：遮蔽来源的自测题集与自测运行。
 *
 * - generateQuiz：从 CQ（complete/partial）、active Claim、页面确定性抽样（按 id 排序取前 N）。
 *   公开题（quiz.json）不含证据 locator；答案私有（answers.json）含证据引用与 checksum，
 *   answers checksum 写入公开 manifest。
 * - runQuiz：走既有 query 检索，命中任一 required evidence = pass；
 *   证据在库但未命中 = retrieval_failure；证据不在库 = coverage_missing；
 *   无法加载/评分异常 = scorer_error。
 * - 只读推演，不写回 Claim。报告落盘 views/smartness/quiz-report.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './state.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, query } from './query.mjs';
import {
  gradeQuestion,
  loadCompetencyQuestions,
  loadEvidenceContext,
  parseEvidenceRef,
  readSmartnessView,
  sha256Hex,
  sourceDigest,
  stableStringify,
  viewChecksum,
  writeSmartnessView,
} from './competency.mjs';

export const QUIZ_SCHEMA_VERSION = 'wiki-rsi-quiz/1';
export const QUIZ_ANSWERS_SCHEMA_VERSION = 'wiki-rsi-quiz-answers/1';
export const QUIZ_REPORT_SCHEMA_VERSION = 'wiki-rsi-quiz-report/1';
export const QUIZ_REPORT_VIEW_NAME = 'quiz-report';
export const QUIZ_FAILURE_TYPES = ['coverage_missing', 'retrieval_failure', 'synthesis_failure', 'scorer_error'];
export const QUIZ_TOP_K = 3;

function todayFrom(now) {
  return new Date(now).toISOString().slice(0, 10);
}

/** 题集目录：eval/competency/<YYYY-MM-DD>/。 */
export function quizDir(workDir, { now = new Date().toISOString() } = {}) {
  return path.join(workDir, 'eval', 'competency', todayFrom(now));
}

export function quizPaths(workDir, { now = new Date().toISOString() } = {}) {
  const dir = quizDir(workDir, { now });
  return { dir, quiz_path: path.join(dir, 'quiz.json'), answers_path: path.join(dir, 'answers.json') };
}

/** answers.json 的 checksum：剔除 checksum/generated_at 后的 canonical JSON。 */
export function computeQuizAnswersChecksum(answersDoc) {
  const payload = {
    schema_version: answersDoc.schema_version ?? QUIZ_ANSWERS_SCHEMA_VERSION,
    answers: answersDoc.answers ?? [],
  };
  return `sha256:${sha256Hex(stableStringify(payload))}`;
}

function stripEvidenceRefs(refs) {
  return (refs ?? []).map(String);
}

/** 概要计数：公开题只给出证据条目数量，不给出 locator。 */
function publicQuestionOf(entry) {
  return {
    quiz_id: entry.quiz_id,
    question: entry.question,
    intent_class: entry.intent_class,
    split: entry.split,
    masked_evidence_count: entry.required_evidence.length,
  };
}

/**
 * 生成自测题集并落盘（公开题 quiz.json + 私有答案 answers.json）。
 * 返回 {quiz, answers, quiz_path, answers_path, counts}。
 */
export function generateQuiz(workDir, {
  spaceId = 'root',
  now = new Date().toISOString(),
  limit = 20,
} = {}) {
  const ctx = loadEvidenceContext(workDir);
  const cqDoc = loadCompetencyQuestions(workDir);
  const claims = ctx.claims;
  const entries = [];

  for (const cq of cqDoc.questions ?? []) {
    if (cq.space_id !== spaceId) continue;
    const grade = gradeQuestion(cq, ctx);
    if (grade.answer_grade !== 'complete' && grade.answer_grade !== 'partial') continue;
    entries.push({
      key: `cq:${cq.cq_id}`,
      question: cq.question,
      intent_class: cq.intent_class,
      split: cq.split === 'online' ? 'holdout' : cq.split,
      required_evidence: stripEvidenceRefs(cq.required_evidence),
      source_refs: stripEvidenceRefs(cq.required_evidence),
      answer_grade: grade.answer_grade,
    });
  }

  for (const claim of claims) {
    if (String(claim.state ?? claim.status ?? '') !== 'active') continue;
    const entity = ctx.glossary?.getEntity(claim.entity);
    if (!entity?.title) continue; // 无中文标题的实体不生成公开题，避免泄漏内部 id
    entries.push({
      key: `claim:${claim.claim_id}`,
      question: `「${entity.title}」的「${claim.key}」取值是什么？`,
      intent_class: 'lookup',
      split: 'train',
      required_evidence: [`claim:${claim.claim_id}`],
      source_refs: [
        `claim:${claim.claim_id}`,
        ...(claim.sources ?? []).map((source) => `doc:${source.doc_id}@${source.version}`),
      ],
      answer_grade: 'complete',
    });
  }

  const pages = ctx.store ? [...ctx.store.contentPages].sort((a, b) => a.id.localeCompare(b.id)) : [];
  for (const page of pages) {
    entries.push({
      key: `page:${page.id}`,
      question: `请简述「${page.title}」的核心结论。`,
      intent_class: 'lookup',
      split: 'train',
      required_evidence: [`page:${page.id}`],
      source_refs: [
        `page:${page.id}`,
        ...(page.sources ?? []).map((source) => `doc:${source.doc_id}@${source.version}`),
      ],
      answer_grade: 'complete',
    });
  }

  const selected = entries.slice(0, Math.max(0, limit)).map((entry) => ({
    ...entry,
    quiz_id: `QZ_${sha256Hex(entry.key).slice(0, 8)}`,
  }));

  const answers = selected.map((entry) => ({
    quiz_id: entry.quiz_id,
    required_evidence: entry.required_evidence,
    source_refs: entry.source_refs,
    answer_grade: entry.answer_grade,
  }));
  const answersDoc = {
    schema_version: QUIZ_ANSWERS_SCHEMA_VERSION,
    generated_at: now,
    answers,
  };
  answersDoc.checksum = computeQuizAnswersChecksum(answersDoc);

  const publicQuestions = selected.map(publicQuestionOf).sort((a, b) => a.quiz_id.localeCompare(b.quiz_id));
  const quiz = {
    schema_version: QUIZ_SCHEMA_VERSION,
    generated_at: now,
    source_digest: sourceDigest(workDir),
    date: todayFrom(now),
    space_id: spaceId,
    answers_checksum: answersDoc.checksum,
    questions: publicQuestions,
    counts: {
      total: publicQuestions.length,
      from_cq: selected.filter((entry) => entry.key.startsWith('cq:')).length,
      from_claim: selected.filter((entry) => entry.key.startsWith('claim:')).length,
      from_page: selected.filter((entry) => entry.key.startsWith('page:')).length,
    },
    limitations: [
      '自测题集是遮蔽来源的公开题面，证据 locator 只存在于私有答案文件',
      '答案依据是当前知识库快照，知识更新后通过率会变化',
    ],
  };
  quiz.checksum = viewChecksum(quiz);

  const paths = quizPaths(workDir, { now });
  writeJson(paths.quiz_path, quiz);
  writeJson(paths.answers_path, answersDoc);
  return { quiz, answers: answersDoc, quiz_path: paths.quiz_path, answers_path: paths.answers_path, counts: quiz.counts };
}

/** 读取题集与答案；任何结构/checksum 异常都会抛 Error（code='QUIZ_LOAD_FAILED'）。 */
export function loadQuiz(workDir, { quizPath = null, answersPath = null, now = new Date().toISOString() } = {}) {
  const paths = quizPaths(workDir, { now });
  const quizFile = quizPath ?? paths.quiz_path;
  const answersFile = answersPath ?? paths.answers_path;
  const fail = (message) => {
    const error = new Error(message);
    error.code = 'QUIZ_LOAD_FAILED';
    throw error;
  };
  if (!fs.existsSync(quizFile)) fail(`题集不存在: ${quizFile}`);
  if (!fs.existsSync(answersFile)) fail(`答案不存在: ${answersFile}`);
  const quiz = readJson(quizFile, null);
  const answers = readJson(answersFile, null);
  if (!quiz || !Array.isArray(quiz.questions)) fail('题集结构非法（缺少 questions 数组）');
  if (!answers || !Array.isArray(answers.answers)) fail('答案结构非法（缺少 answers 数组）');
  const actual = computeQuizAnswersChecksum(answers);
  if (String(answers.checksum ?? '') !== actual) fail('答案 checksum 校验失败，题集可能被篡改');
  if (String(quiz.answers_checksum ?? '') !== actual) fail('题集与答案的 checksum 不一致，题集可能被篡改');
  return { quiz, answers, quiz_path: quizFile, answers_path: answersFile };
}

function evidenceHit(parsed, result, ctx) {
  if (!parsed || !result) return false;
  const topPages = (result.pages ?? []).slice(0, QUIZ_TOP_K);
  const citations = result.citations ?? [];
  if (parsed.prefix === 'page') {
    return topPages.some((page) => page.id === parsed.id);
  }
  if (parsed.prefix === 'claim') {
    const cited = citations.some((citation) => (citation.claim_ids ?? []).includes(parsed.id));
    return cited || (result.claims ?? []).some((claim) => claim.claim_id === parsed.id);
  }
  // entity 引用：实体本身是页面 id，或 glossary 实体的 title 出现在命中页面。
  if (topPages.some((page) => page.id === parsed.id)) return true;
  const entity = ctx.glossary?.getEntity(parsed.id);
  if (!entity?.title) return false;
  return topPages.some((page) => {
    const current = ctx.store?.get(page.id);
    if (!current) return false;
    const names = [current.title, ...(current.aliases ?? [])].map((name) => String(name).trim());
    return names.includes(entity.title) || names.includes(entity.id);
  });
}

function evidenceExists(parsed, ctx) {
  if (!parsed) return false;
  if (parsed.prefix === 'page') return ctx.pageIds.has(parsed.id);
  if (parsed.prefix === 'claim') return ctx.claimIds.has(parsed.id);
  return ctx.entityIds.has(parsed.id);
}

/**
 * 运行自测（只读），返回报告对象（含失败分类），不写盘。
 */
export function runQuiz(workDir, {
  quizPath = null,
  answersPath = null,
  now = new Date().toISOString(),
} = {}) {
  const byFailure = { coverage_missing: 0, retrieval_failure: 0, synthesis_failure: 0, scorer_error: 0 };
  const details = [];
  const limitations = [];
  let quiz = null;
  let answers = null;
  let loadError = null;
  try {
    const loaded = loadQuiz(workDir, { quizPath, answersPath, now });
    quiz = loaded.quiz;
    answers = loaded.answers;
  } catch (error) {
    loadError = error;
    byFailure.scorer_error = 1;
    limitations.push(`题集无法加载，自测结果不可用：${error.message}`);
    details.push({ quiz_id: null, failure: 'scorer_error', error: error.message, hit_evidence: [], top_pages: [] });
  }

  let store = null;
  let glossary = null;
  let index = null;
  if (!loadError) {
    try {
      store = loadStore(workDir);
      glossary = loadGlossary(workDir);
      index = buildSearchIndex(store);
    } catch (error) {
      loadError = error;
      limitations.push(`知识库无法加载，自测结果不可用：${error.message}`);
    }
  }

  let total = 0;
  let passed = 0;
  if (!loadError) {
    const ctx = loadEvidenceContext(workDir);
    const answerByQuizId = new Map((answers.answers ?? []).map((answer) => [answer.quiz_id, answer]));
    for (const question of quiz.questions ?? []) {
      total += 1;
      const answer = answerByQuizId.get(question.quiz_id);
      if (!answer || !Array.isArray(answer.required_evidence)) {
        byFailure.scorer_error += 1;
        details.push({ quiz_id: question.quiz_id, failure: 'scorer_error', error: '缺少对应答案', hit_evidence: [], top_pages: [] });
        continue;
      }
      try {
        const result = query(store, glossary, index, question.question, { k: QUIZ_TOP_K });
        const parsedRefs = answer.required_evidence.map(parseEvidenceRef);
        const hitRefs = [];
        for (let i = 0; i < parsedRefs.length; i++) {
          if (evidenceHit(parsedRefs[i], result, ctx)) hitRefs.push(answer.required_evidence[i]);
        }
        const topPages = (result.pages ?? []).slice(0, QUIZ_TOP_K).map((page) => page.id);
        if (hitRefs.length) {
          passed += 1;
          details.push({ quiz_id: question.quiz_id, failure: null, hit_evidence: hitRefs, top_pages: topPages });
          continue;
        }
        const missingRefs = answer.required_evidence.filter((ref, i) => !evidenceExists(parsedRefs[i], ctx) && parsedRefs[i] !== null);
        const unparseable = parsedRefs.some((parsed) => parsed === null);
        const failure = (missingRefs.length > 0 || unparseable) ? 'coverage_missing' : 'retrieval_failure';
        byFailure[failure] += 1;
        details.push({
          quiz_id: question.quiz_id,
          failure,
          hit_evidence: [],
          top_pages: topPages,
          missing_evidence: missingRefs,
          required_evidence_count: answer.required_evidence.length,
        });
      } catch (error) {
        byFailure.scorer_error += 1;
        details.push({ quiz_id: question.quiz_id, failure: 'scorer_error', error: error.message, hit_evidence: [], top_pages: [] });
      }
    }
  }

  const failed = total - passed;
  const report = {
    schema_version: QUIZ_REPORT_SCHEMA_VERSION,
    status: total ? 'complete' : 'insufficient_data',
    generated_at: now,
    source_digest: sourceDigest(workDir),
    date: todayFrom(now),
    total,
    passed,
    failed,
    pass_rate: total ? Number((passed / total).toFixed(3)) : null,
    by_failure: byFailure,
    details,
    limitations,
  };
  report.checksum = viewChecksum(report);
  return report;
}

/** 落盘 views/smartness/quiz-report.json。 */
export function writeQuizReport(workDir, report) {
  const written = writeSmartnessView(workDir, QUIZ_REPORT_VIEW_NAME, report);
  return { report, ...written };
}

/** 读取已落盘的自测报告（缺失返回 null）。 */
export function readQuizReport(workDir) {
  return readSmartnessView(workDir, QUIZ_REPORT_VIEW_NAME);
}

/** 公开题面是否泄漏证据 locator（仅供测试/审计使用）。 */
export function publicQuizLeaksEvidence(quiz) {
  const text = stableStringify(quiz ?? {});
  return /"?(page|claim|entity):[A-Za-z0-9_-]+/.test(text);
}

/** 自测题集默认路径对应的日期目录是否存在（便于 CLI 判断）。 */
export function quizExists(workDir, { now = new Date().toISOString() } = {}) {
  const paths = quizPaths(workDir, { now });
  return fs.existsSync(paths.quiz_path) && fs.existsSync(paths.answers_path);
}
