/**
 * A2 阶段「智能成长最小版」验收测试。
 * 覆盖 D5 能力问题/覆盖矩阵、D6 健康与问题待办、D7 遮蔽自测、D8 记分卡、
 * D9 术语索引、D10 CLI 与 ingest 钩子，以及默认零文件约束。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { ensureWork, workPaths, readJson, writeJson } from '../src/lib/state.mjs';
import { loadStore, writePage } from '../src/lib/store.mjs';
import { loadClaims, claimIdFor, logicalKey } from '../src/lib/claims.mjs';
import { ingestAll } from '../src/lib/ingest.mjs';
import {
  ANSWER_GRADES,
  coverageMatrix,
  competencyQuestionsPath,
  loadCompetencyQuestions,
  readSmartnessView,
  seedCompetencyQuestionsFromQueries,
  smartnessDir,
  smartnessViewPath,
  validateCompetencyQuestion,
  viewChecksum,
  writeCompetencyCoverage,
  writeCompetencyQuestions,
} from '../src/lib/competency.mjs';
import {
  HEALTH_ISSUE_TYPES,
  diagnoseKnowledgeHealth,
  readHealthReport,
  writeHealthReport,
} from '../src/lib/health.mjs';
import {
  backlogStatePath,
  buildQuestionBacklog,
  writeQuestionBacklog,
} from '../src/lib/question-backlog.mjs';
import { readTermIndex, rebuildTermIndex } from '../src/lib/terms.mjs';
import {
  QUIZ_ANSWERS_SCHEMA_VERSION,
  QUIZ_SCHEMA_VERSION,
  computeQuizAnswersChecksum,
  generateQuiz,
  quizPaths,
  runQuiz,
  writeQuizReport,
} from '../src/lib/quiz.mjs';
import {
  SCORECARD_DIMENSIONS,
  buildSmartnessScorecard,
  writeSmartnessScorecard,
} from '../src/lib/scorecard.mjs';

const REPO_ROOT = path.resolve('.');
const NOW = '2026-12-20T00:00:00.000Z';
const DAY_MS = 86400000;

function plusDays(base, days) {
  return new Date(new Date(base).getTime() + days * DAY_MS).toISOString();
}

async function withWork(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-smartness-'));
  try {
    ensureWork(dir, { reset: true });
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(script, args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, 'src', 'commands', script), ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function makeCq(overrides = {}) {
  return {
    cq_id: 'CQ90',
    space_id: 'root',
    question: '冷却液用什么型号？',
    intent_class: 'lookup',
    required_evidence: ['page:coolant-spec'],
    scope: '测试',
    priority: 'medium',
    split: 'train',
    source: 'owner',
    linked_claims: [],
    answer_grade: 'complete',
    version: 1,
    ...overrides,
  };
}

function makeClaim({
  entity,
  key,
  value,
  scope = 'all',
  state = 'active',
  sources = [{ doc_id: 'test-doc', version: 'v1.0', status: 'active', locator: '第 1 节', effective: null }],
  claim_id = null,
} = {}) {
  const firstSource = sources[0] ?? { doc_id: 'test-doc', version: 'v1.0' };
  const id = claim_id ?? claimIdFor({
    entity,
    key,
    scope,
    value,
    doc_id: firstSource.doc_id,
    version: firstSource.version,
  });
  return {
    claim_id: id,
    entity,
    key,
    scope,
    value,
    logical_key: logicalKey(entity, key, scope),
    state,
    sources,
    valid_from: null,
    valid_to: null,
    updated_at: NOW,
  };
}

function writeClaimsFile(dir, claims) {
  writeJson(workPaths(dir).claimsFile, { version: 1, updated_at: NOW, claims });
}

function readClaimsText(dir) {
  return fs.readFileSync(workPaths(dir).claimsFile, 'utf8');
}

function makePage(overrides = {}) {
  return {
    id: 'smartness-fixture-page',
    title: '智能成长测试页',
    type: 'concept',
    aliases: [],
    tags: ['测试'],
    status: 'active',
    confidence: 'medium',
    doc_version: 1,
    valid_from: null,
    valid_to: null,
    updated_at: null,
    protected: false,
    sources: [{ doc_id: 'fixture-doc', version: 'v1.0', status: 'active', locator: '', effective: null }],
    attributes: [],
    conflicts: [],
    body: '# 智能成长测试页\n\n## 核心结论\n测试内容。\n',
    ...overrides,
  };
}

function addGlossaryEntity(dir, entity) {
  const glossaryFile = workPaths(dir).glossary;
  const glossary = readJson(glossaryFile, { entities: [] });
  glossary.entities.push(entity);
  writeJson(glossaryFile, glossary);
}

function patchGlossaryEntity(dir, id, patch) {
  const glossaryFile = workPaths(dir).glossary;
  const glossary = readJson(glossaryFile, { entities: [] });
  const entity = glossary.entities.find((item) => item.id === id);
  assert.ok(entity, `术语实体不存在: ${id}`);
  Object.assign(entity, patch);
  writeJson(glossaryFile, glossary);
}

function writeGapsFile(dir, gaps) {
  writeJson(path.join(dir, 'state', 'gaps.json'), { generated_at: NOW, gaps });
}

test('D5 能力问题 schema 校验、确定性 checksum 与落盘', async () => {
  await withWork(async (dir) => {
    assert.deepEqual(validateCompetencyQuestion(makeCq()), []);

    const broken = makeCq({
      cq_id: '',
      space_id: '',
      question: '',
      intent_class: 'unknown',
      required_evidence: ['badprefix:coolant-spec', 'page:'],
      scope: '',
      priority: 'urgent',
      split: 'dev',
      source: 'guess',
      linked_claims: null,
      answer_grade: 'yes',
      version: 0,
    });
    assert.ok(validateCompetencyQuestion(broken).length >= 10);
    assert.ok(validateCompetencyQuestion(makeCq(), { existingIds: ['CQ90'] }).some((e) => e.includes('重复')));

    const first = writeCompetencyQuestions(dir, [makeCq(), makeCq({ cq_id: 'CQ91' })], { now: NOW });
    assert.match(first.checksum, /^sha256:[0-9a-f]{64}$/);
    assert.equal(viewChecksum(first), first.checksum);
    assert.ok(fs.existsSync(competencyQuestionsPath(dir)));
    assert.equal(first.questions.length, 2);
    assert.deepEqual(first.questions.map((q) => q.cq_id), ['CQ90', 'CQ91']);
    assert.ok(first.limitations.length >= 1);

    const second = writeCompetencyQuestions(dir, [makeCq(), makeCq({ cq_id: 'CQ91' })], { now: plusDays(NOW, 3) });
    assert.equal(second.checksum, first.checksum, 'checksum 不应包含 generated_at');

    const loaded = loadCompetencyQuestions(dir);
    assert.equal(loaded.questions.length, 2);
    assert.equal(viewChecksum(loaded), loaded.checksum);

    const tampered = structuredClone(loaded);
    tampered.questions[0].answer_grade = 'missing';
    assert.notEqual(viewChecksum(tampered), loaded.checksum);

    assert.throws(
      () => writeCompetencyQuestions(dir, [makeCq({ intent_class: 'bad' })], { now: NOW }),
      (error) => error.code === 'COMPETENCY_QUESTIONS_INVALID',
    );
  });
});

test('D5 seed 与覆盖矩阵：complete/partial/missing、空集 insufficient_data', async () => {
  await withWork(async (dir) => {
    const queriesData = readJson(workPaths(dir).queries, { queries: [] });
    const seeded = seedCompetencyQuestionsFromQueries(dir, { now: NOW });
    assert.equal(seeded.doc.questions.length, queriesData.queries.length);
    for (const question of seeded.doc.questions) {
      assert.equal(question.source, 'real_task');
      assert.ok(ANSWER_GRADES.includes(question.answer_grade));
      assert.ok(question.required_evidence.every((ref) => ref.startsWith('page:')));
    }
    assert.equal(seeded.doc.schema_version, 'wiki-rsi-competency-questions/1');

    const written = writeCompetencyCoverage(dir, { now: NOW });
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'competency')));
    assert.equal(written.report.status, 'complete');
    assert.ok(written.report.summary.complete > 0);
    assert.equal(written.report.summary.total, written.report.questions.length);
    assert.equal(written.report.summary.coverage_rate, Number((written.report.summary.complete / written.report.summary.total).toFixed(3)));
    assert.deepEqual(written.report.spaces, ['root']);

    writeCompetencyQuestions(dir, [
      makeCq({ cq_id: 'CQ90', required_evidence: ['page:coolant-spec', 'page:no-such-page-xyz'] }),
      makeCq({ cq_id: 'CQ91', required_evidence: ['page:no-such-page-xyz'], answer_grade: 'missing' }),
    ], { now: NOW });
    const mixed = coverageMatrix(dir, { now: NOW });
    assert.equal(mixed.status, 'complete');
    assert.equal(mixed.summary.total, 2);
    assert.equal(mixed.summary.partial, 1);
    assert.equal(mixed.summary.missing, 1);
    const partialQuestion = mixed.questions.find((question) => question.cq_id === 'CQ90');
    assert.equal(partialQuestion.answer_grade, 'partial');
    assert.deepEqual(partialQuestion.missing_evidence, ['page:no-such-page-xyz']);

    const holdoutOnly = coverageMatrix(dir, { split: 'holdout', now: NOW });
    assert.equal(holdoutOnly.status, 'insufficient_data');
    assert.equal(holdoutOnly.summary.total, 0);
    assert.equal(holdoutOnly.summary.coverage_rate, null);
    assert.ok(holdoutOnly.limitations.some((line) => line.includes('没有能力问题')));

    fs.rmSync(competencyQuestionsPath(dir), { force: true });
    const empty = coverageMatrix(dir, { now: NOW });
    assert.equal(empty.status, 'insufficient_data');
    assert.deepEqual(empty.questions, []);
    assert.equal(empty.summary.total, 0);
    assert.equal(empty.summary.coverage_rate, null);
  });
});

test('D9 术语索引：冲突、事实关联、归一化与 checksum 稳定性', async () => {
  await withWork(async (dir) => {
    await ingestAll(dir, {});
    const activeClaims = loadClaims(dir).claims.filter((claim) => claim.state === 'active');
    assert.ok(activeClaims.length > 0);

    addGlossaryEntity(dir, {
      id: 'coolant-dup',
      title: '冷却液别名冲突',
      type: 'concept',
      surface_forms: ['冷却液'],
      summary: '与 coolant-spec 冲突的测试实体',
    });
    patchGlossaryEntity(dir, 'coolant-spec', { surface_forms: ['冷却液', '冷却液规格', 'ＣＯＯＬＡＮＴ'] });

    const first = rebuildTermIndex(dir, { now: NOW });
    const report = first.report;
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'terms')));
    assert.match(report.checksum, /^sha256:[0-9a-f]{64}$/);
    assert.equal(viewChecksum(report), report.checksum);
    assert.equal(report.summary.claims_linked, activeClaims.length);
    assert.ok(report.summary.conflicts >= 1);

    const coolantTerm = report.terms.find((term) => term.normalized === '冷却液');
    assert.ok(coolantTerm, '缺少「冷却液」术语条目');
    assert.equal(coolantTerm.conflict, true);
    assert.deepEqual(coolantTerm.conflicts, ['coolant-dup', 'coolant-spec']);
    assert.ok(coolantTerm.refs.some((ref) => ref.type === 'glossary' && ref.id === 'coolant-spec'));

    const fullWidth = report.terms.find((term) => term.normalized === 'coolant');
    assert.ok(fullWidth, '全角字母未归一化到 coolant');
    assert.ok(fullWidth.surface_forms.includes('ＣＯＯＬＡＮＴ'));

    const claimRefTerm = report.terms.find((term) => term.refs.some((ref) => ref.type === 'claim'));
    assert.ok(claimRefTerm, '术语索引未关联 active 事实');
    const pageRefTerm = report.terms.find((term) => term.refs.some((ref) => ref.type === 'page'));
    assert.ok(pageRefTerm, '术语索引未关联页面标题/别名');

    const normalizedOrder = report.terms.map((term) => term.normalized);
    assert.deepEqual(normalizedOrder, [...normalizedOrder].sort());

    const later = rebuildTermIndex(dir, { now: plusDays(NOW, 5) });
    assert.equal(later.report.checksum, report.checksum, '术语索引 checksum 不应随 generated_at 变化');

    const view = readTermIndex(dir);
    assert.equal(view.summary.terms, report.summary.terms);
    assert.equal(view.summary.conflicts, report.summary.conflicts);
  });
});

test('D6 知识健康：九类缺陷可确定性检出，issue_id/优先级/债务排序稳定', async () => {
  await withWork(async (dir) => {
    writeClaimsFile(dir, [
      makeClaim({
        entity: 'coolant-spec',
        key: 'coolant_type',
        value: 'G12++',
        state: 'superseded',
        sources: [{ doc_id: 'coolant-spec-v1', version: 'v1.0', status: 'active', locator: '第 3 节', effective: null }],
      }),
      makeClaim({
        entity: 'soc-estimation',
        key: 'soc_accuracy',
        value: '±2%',
        state: 'disputed',
        sources: [{ doc_id: 'soc-display-guideline-008', version: 'v1.0', status: 'active', locator: '第 2 节', effective: null }],
      }),
      makeClaim({ entity: 'dup-entity', key: 'dup_key', value: 'A', scope: 'all' }),
      makeClaim({ entity: 'dup-entity', key: 'dup_key', value: 'B', scope: 'all' }),
    ]);
    writeCompetencyQuestions(dir, [
      makeCq({ cq_id: 'CQ90', required_evidence: ['page:missing-page-xyz'], answer_grade: 'missing' }),
    ], { now: NOW });
    addGlossaryEntity(dir, {
      id: 'coolant-dup',
      title: '冷却液别名冲突',
      type: 'concept',
      surface_forms: ['冷却液'],
      summary: '术语冲突测试',
    });
    writePage(dir, makePage({
      id: 'oversized-fixture',
      title: '超长测试页',
      body: '# 超长测试页\n\n## 核心结论\n' + '测试内容'.repeat(1500),
    }));
    writeGapsFile(dir, [
      {
        gap_id: 'gap:broken_link:oversized-fixture',
        gap_type: 'broken_link',
        page_id: 'oversized-fixture',
        target: 'no-such-page',
        severity: 'high',
      },
    ]);

    const health = diagnoseKnowledgeHealth(dir, { now: NOW, includeSystemDegradation: false });
    const types = new Set(health.issues.map((issue) => issue.type));
    for (const type of HEALTH_ISSUE_TYPES) {
      assert.ok(types.has(type), `未检出缺陷类型: ${type}`);
    }
    assert.ok(health.issues.some((issue) => issue.type === 'oversized_page' && issue.key === 'oversized-fixture'));
    assert.ok(health.issues.some((issue) => issue.type === 'orphan_page' && issue.key === 'oversized-fixture'));
    assert.ok(health.issues.some((issue) => issue.type === 'broken_link' && issue.key === 'gap:broken_link:oversized-fixture'));
    assert.ok(health.issues.some((issue) => issue.type === 'uncovered_cq' && issue.related_cq === 'CQ90'));
    assert.ok(health.issues.some((issue) => issue.type === 'term_conflict' && issue.key === '冷却液'));

    for (const issue of health.issues) {
      assert.match(issue.issue_id, /^KH_[0-9a-f]{10}$/);
      assert.equal(issue.system_degradation, false);
      assert.equal(issue.priority_score, Number(((issue.impact * issue.urgency) / issue.cost).toFixed(3)));
    }
    assert.equal(health.summary.total, health.issues.length);
    assert.deepEqual(Object.keys(health.summary.types).sort(), [...HEALTH_ISSUE_TYPES].sort());
    const typeSum = HEALTH_ISSUE_TYPES.reduce((sum, type) => sum + health.summary.types[type], 0);
    assert.equal(typeSum, health.summary.total);
    assert.equal(
      health.summary.severity.high + health.summary.severity.medium + health.summary.severity.low,
      health.summary.total,
    );

    const debt = health.debt;
    assert.deepEqual(debt.map((item) => item.rank), debt.map((_, index) => index + 1));
    const scores = debt.map((item) => item.priority_score);
    assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
    for (const item of debt) {
      assert.ok(health.issues.some((issue) => issue.issue_id === item.issue_id));
    }
    assert.ok(health.debt.length > 0);

    writeHealthReport(dir, health);
    const view = readHealthReport(dir);
    assert.equal(view.checksum, health.checksum);
    assert.equal(view.summary.total, health.summary.total);
  });
});

test('D6 系统降级与知识债分离，且 checksum 不随 generated_at 变化', async () => {
  await withWork(async (dir) => {
    writeClaimsFile(dir, [
      makeClaim({ entity: 'soc-estimation', key: 'soc_accuracy', value: '±2%', state: 'disputed' }),
    ]);

    const first = diagnoseKnowledgeHealth(dir, { now: NOW });
    const second = diagnoseKnowledgeHealth(dir, { now: plusDays(NOW, 4) });
    assert.equal(first.checksum, second.checksum, '健康报告 checksum 不应包含 generated_at');
    assert.equal(viewChecksum(first), first.checksum);

    assert.ok(first.system_degradation.length >= 1);
    assert.ok(first.system_degradation.every((item) => item.system_degradation === true));
    assert.ok(first.issues.every((issue) => issue.system_degradation === false));
    const degradationIds = new Set(first.system_degradation.map((item) => item.issue_id));
    assert.ok(first.debt.every((item) => !degradationIds.has(item.issue_id)));
    assert.ok(first.issues.every((issue) => !degradationIds.has(issue.issue_id)));

    const codes = first.system_degradation.map((item) => item.code);
    assert.deepEqual(codes, [...codes].sort());
    assert.ok(codes.includes('real_corpus_unavailable'));
    assert.ok(first.limitations.some((line) => line.includes('系统降级') && line.includes('不计入知识债')));

    const tampered = structuredClone(first);
    tampered.summary.total = 99;
    assert.notEqual(viewChecksum(tampered), first.checksum);
  });
});

test('D6 问题待办：去重、配额、冷却、忽略、过期与空集', async () => {
  await withWork(async (dir) => {
    writeClaimsFile(dir, [
      makeClaim({ entity: 'soc-estimation', key: 'soc_accuracy', value: '±2%', state: 'disputed' }),
      makeClaim({
        entity: 'coolant-spec',
        key: 'coolant_type',
        value: 'G12++',
        state: 'superseded',
        sources: [{ doc_id: 'coolant-spec-v1', version: 'v1.0', status: 'active', locator: '第 3 节', effective: null }],
      }),
      makeClaim({ entity: 'dup-entity', key: 'dup_key', value: 'A', scope: 'all' }),
      makeClaim({ entity: 'dup-entity', key: 'dup_key', value: 'B', scope: 'all' }),
    ]);
    writeCompetencyQuestions(dir, [
      makeCq({ cq_id: 'CQ90', required_evidence: ['page:missing-page-xyz'], answer_grade: 'missing' }),
    ], { now: NOW });
    addGlossaryEntity(dir, {
      id: 'coolant-dup',
      title: '冷却液别名冲突',
      type: 'concept',
      surface_forms: ['冷却液'],
      summary: '术语冲突测试',
    });
    writeGapsFile(dir, [
      { gap_id: 'gap:dup-1', gap_type: 'broken_link', page_id: 'coolant-spec', target: 'no-such-page' },
      { gap_id: 'gap:dup-2', gap_type: 'broken_link', page_id: 'coolant-spec', target: 'no-such-page' },
    ]);

    const health = diagnoseKnowledgeHealth(dir, { now: NOW });
    const first = buildQuestionBacklog(dir, { now: NOW, health, limit: 3 });
    assert.equal(first.status, 'complete');
    assert.ok(first.questions.length > 0 && first.questions.length <= 3);
    assert.equal(new Set(first.questions.map((question) => question.signature)).size, first.questions.length);
    assert.ok(first.summary.candidates >= 6);
    assert.ok(first.summary.duplicate >= 1, '同页面同目标的重复缺口应被去重');
    assert.ok(first.summary.quota >= 1, '超出配额的问题应被抑制');
    assert.equal(first.summary.questions, first.questions.length);
    assert.equal(first.summary.suppressed, first.suppressed.length);

    const priorities = first.questions.map((question) => question.priority);
    assert.deepEqual(priorities, [...priorities].sort((a, b) => b - a));
    for (const question of first.questions) {
      assert.match(question.question_id, /^QB_[0-9a-f]{8}$/);
      assert.equal(question.space_id, 'root');
      assert.equal(question.expires_at, plusDays(NOW, 30));
      assert.equal(question.cooldown_until, plusDays(NOW, 7));
      assert.equal(question.created_at, NOW);
      assert.ok(['high', 'medium', 'low'].includes(question.priority_band));
    }
    assert.ok(first.limitations.some((line) => line.includes('配额')));
    const written = writeQuestionBacklog(dir, first);
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'question-backlog')));
    assert.equal(written.doc.checksum, first.checksum);

    const topQuestion = first.questions[0];
    writeJson(backlogStatePath(dir), {
      version: 1,
      ignored: {},
      cooldowns: { [topQuestion.signature]: { until: plusDays(NOW, 3) } },
    });
    const cooled = buildQuestionBacklog(dir, { now: NOW, health, limit: 10 });
    assert.ok(!cooled.questions.some((question) => question.signature === topQuestion.signature));
    assert.ok(cooled.suppressed.some((item) => item.signature === topQuestion.signature && item.reason === 'cooldown'));
    assert.ok(cooled.summary.cooldown >= 1);
    writeQuestionBacklog(dir, cooled);

    writeJson(backlogStatePath(dir), {
      version: 1,
      ignored: { [topQuestion.signature]: { reason: '人工判定无需追问' } },
      cooldowns: {},
    });
    const ignored = buildQuestionBacklog(dir, { now: NOW, health, limit: 10 });
    assert.ok(!ignored.questions.some((question) => question.signature === topQuestion.signature));
    assert.ok(ignored.suppressed.some((item) => item.signature === topQuestion.signature && item.reason === 'ignored'));
    assert.ok(ignored.summary.ignored >= 1);

    const overdue = plusDays(NOW, 40);
    const refreshed = buildQuestionBacklog(dir, { now: overdue, health, limit: 10 });
    assert.ok(refreshed.questions.length > 0 && refreshed.questions.length <= 10);
    assert.ok(refreshed.questions.every((question) => question.created_at === overdue));
    assert.ok(refreshed.questions.every((question) => question.expires_at === plusDays(overdue, 30)));

    const unexpired = buildQuestionBacklog(dir, { now: plusDays(NOW, 1), health, limit: 10 });
    assert.ok(unexpired.questions.every((question) => question.created_at === NOW), '未过期的既有问题应被复用');
  });

  await withWork(async (dir) => {
    const empty = buildQuestionBacklog(dir, { now: NOW });
    assert.equal(empty.status, 'empty');
    assert.deepEqual(empty.questions, []);
    assert.equal(empty.summary.candidates, 0);
    assert.equal(empty.summary.questions, 0);
    assert.ok(empty.limitations.some((line) => line.includes('没有可追问的问题')));
  });
});

test('D7 自测题集遮蔽证据来源，答案 checksum 绑定且不写回 Claim', async () => {
  await withWork(async (dir) => {
    await ingestAll(dir, {});
    seedCompetencyQuestionsFromQueries(dir, { now: NOW });

    const generated = generateQuiz(dir, { now: NOW, limit: 30 });
    assert.equal(generated.counts.total, generated.quiz.questions.length);
    assert.ok(generated.counts.from_cq >= 1);
    assert.ok(generated.counts.from_claim >= 1);
    assert.match(generated.quiz.checksum, /^sha256:[0-9a-f]{64}$/);

    const publicText = fs.readFileSync(generated.quiz_path, 'utf8');
    for (const leak of ['page:', 'claim:', 'entity:', 'doc:']) {
      assert.ok(!publicText.includes(leak), `公开题面泄漏证据前缀: ${leak}`);
    }
    for (const claim of loadClaims(dir).claims.slice(0, 5)) {
      assert.ok(!publicText.includes(claim.claim_id));
    }
    for (const page of loadStore(dir).contentPages.slice(0, 5)) {
      assert.ok(!publicText.includes(page.id), `公开题面泄漏页面 id: ${page.id}`);
    }
    assert.ok(publicText.includes('masked_evidence_count'));

    const answers = readJson(generated.answers_path, null);
    assert.equal(answers.schema_version, QUIZ_ANSWERS_SCHEMA_VERSION);
    assert.equal(answers.checksum, computeQuizAnswersChecksum(answers));
    assert.equal(generated.quiz.answers_checksum, answers.checksum);
    assert.ok(answers.answers.some((answer) => answer.required_evidence.some((ref) => ref.startsWith('claim:'))));
    assert.ok(answers.answers.some((answer) => answer.required_evidence.some((ref) => ref.startsWith('page:'))));
    assert.ok(answers.answers.some((answer) => answer.source_refs.length >= 1));

    const claimsBefore = readClaimsText(dir);
    const report = runQuiz(dir, {
      quizPath: generated.quiz_path,
      answersPath: generated.answers_path,
      now: NOW,
    });
    assert.equal(report.status, 'complete');
    assert.equal(report.total, generated.quiz.questions.length);
    assert.equal(report.passed + report.failed, report.total);
    assert.ok(report.passed >= 1);
    assert.equal(report.pass_rate, Number((report.passed / report.total).toFixed(3)));
    assert.equal(Object.keys(report.by_failure).sort().join(','), ['coverage_missing', 'retrieval_failure', 'scorer_error', 'synthesis_failure'].sort().join(','));
    writeQuizReport(dir, report);
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'quiz-report')));
    assert.equal(readSmartnessView(dir, 'quiz-report').checksum, report.checksum);
    assert.equal(readClaimsText(dir), claimsBefore, '自测不得写回 Claim');
  });
});

test('D7 自测失败分类：retrieval_failure/coverage_missing/scorer_error 与篡改检测', async () => {
  await withWork(async (dir) => {
    const paths = quizPaths(dir, { now: NOW });
    const answersDoc = {
      schema_version: QUIZ_ANSWERS_SCHEMA_VERSION,
      generated_at: NOW,
      answers: [
        { quiz_id: 'QZ_a', required_evidence: ['page:coolant-spec'], source_refs: ['page:coolant-spec'], answer_grade: 'complete' },
        { quiz_id: 'QZ_b', required_evidence: ['page:coolant-spec'], source_refs: ['page:coolant-spec'], answer_grade: 'complete' },
        { quiz_id: 'QZ_c', required_evidence: ['page:no-such-page-xyz'], source_refs: [], answer_grade: 'missing' },
      ],
    };
    answersDoc.checksum = computeQuizAnswersChecksum(answersDoc);
    const quizDoc = {
      schema_version: QUIZ_SCHEMA_VERSION,
      generated_at: NOW,
      date: NOW.slice(0, 10),
      space_id: 'root',
      answers_checksum: answersDoc.checksum,
      questions: [
        { quiz_id: 'QZ_a', question: '冷却液用什么型号？', intent_class: 'lookup', split: 'train', masked_evidence_count: 1 },
        { quiz_id: 'QZ_b', question: '火星天气如何预报？', intent_class: 'lookup', split: 'train', masked_evidence_count: 1 },
        { quiz_id: 'QZ_c', question: '冷却液用什么型号？', intent_class: 'lookup', split: 'train', masked_evidence_count: 1 },
      ],
    };
    quizDoc.checksum = viewChecksum(quizDoc);
    writeJson(paths.quiz_path, quizDoc);
    writeJson(paths.answers_path, answersDoc);

    const report = runQuiz(dir, { quizPath: paths.quiz_path, answersPath: paths.answers_path, now: NOW });
    assert.equal(report.status, 'complete');
    assert.equal(report.total, 3);
    assert.equal(report.passed, 1);
    assert.equal(report.by_failure.retrieval_failure, 1);
    assert.equal(report.by_failure.coverage_missing, 1);
    assert.equal(report.by_failure.scorer_error, 0);
    assert.ok(report.details.find((detail) => detail.quiz_id === 'QZ_b' && detail.failure === 'retrieval_failure'));
    assert.ok(report.details.find((detail) => detail.quiz_id === 'QZ_c' && detail.failure === 'coverage_missing'));
    assert.ok(report.details.find((detail) => detail.quiz_id === 'QZ_c').missing_evidence.includes('page:no-such-page-xyz'));

    const tamperedAnswers = structuredClone(answersDoc);
    tamperedAnswers.answers[0].required_evidence = ['page:stabilizer-bushing'];
    writeJson(paths.answers_path, tamperedAnswers);
    const tampered = runQuiz(dir, { quizPath: paths.quiz_path, answersPath: paths.answers_path, now: NOW });
    assert.equal(tampered.status, 'insufficient_data');
    assert.equal(tampered.total, 0);
    assert.equal(tampered.by_failure.scorer_error, 1);
    assert.ok(tampered.limitations.some((line) => line.includes('checksum')));

    const absent = runQuiz(dir, {
      quizPath: path.join(paths.dir, 'absent-quiz.json'),
      answersPath: path.join(paths.dir, 'absent-answers.json'),
      now: NOW,
    });
    assert.equal(absent.status, 'insufficient_data');
    assert.equal(absent.by_failure.scorer_error, 1);
    assert.ok(absent.limitations.some((line) => line.includes('无法加载')));
  });
});

test('D8 记分卡：六维度逐项披露、样本不足显式标注、不输出综合分', async () => {
  await withWork(async (dir) => {
    const sparse = buildSmartnessScorecard(dir, { now: NOW });
    assert.deepEqual(Object.keys(sparse.dimensions), SCORECARD_DIMENSIONS);
    assert.ok(!Object.prototype.hasOwnProperty.call(sparse, 'score'));
    assert.ok(!Object.prototype.hasOwnProperty.call(sparse, 'total_score'));
    assert.ok(!Object.prototype.hasOwnProperty.call(sparse, 'composite_score'));
    for (const dimension of Object.values(sparse.dimensions)) {
      assert.ok(!Object.prototype.hasOwnProperty.call(dimension, 'score'));
    }
    for (const name of ['capability_coverage', 'grounding', 'task_success', 'questioning', 'learning']) {
      assert.equal(sparse.dimensions[name].status, 'insufficient_data', `${name} 应标注样本不足`);
      assert.ok(typeof sparse.dimensions[name].reason === 'string' && sparse.dimensions[name].reason.length > 0);
    }
    assert.equal(sparse.dimensions.retrieval.status, 'complete');
    assert.ok(sparse.dimensions.retrieval.sample_size > 0);
    assert.equal(sparse.dimensions.retrieval.top3_recall, null);
    assert.match(sparse.checksum, /^sha256:[0-9a-f]{64}$/);
    assert.equal(viewChecksum(sparse), sparse.checksum);
    assert.ok(sparse.limitations.some((line) => line.includes('综合分')));

    writeSmartnessScorecard(dir, sparse);
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'scorecard')));

    await ingestAll(dir, {});
    seedCompetencyQuestionsFromQueries(dir, { now: NOW });
    writeCompetencyCoverage(dir, { now: NOW });
    const health = diagnoseKnowledgeHealth(dir, { now: NOW });
    writeHealthReport(dir, health);
    writeQuestionBacklog(dir, buildQuestionBacklog(dir, { now: NOW, health, limit: 10 }));

    const full = buildSmartnessScorecard(dir, { now: NOW });
    assert.equal(full.dimensions.capability_coverage.status, 'complete');
    assert.ok(full.dimensions.capability_coverage.sample_size > 0);
    assert.equal(full.dimensions.capability_coverage.source, 'views/smartness/competency.json');
    assert.equal(full.dimensions.grounding.status, 'complete');
    assert.ok(full.dimensions.grounding.sample_size > 0);
    assert.equal(full.dimensions.retrieval.status, 'complete');
    assert.equal(full.dimensions.questioning.status, 'complete');
    assert.equal(full.dimensions.task_success.status, 'insufficient_data');
    assert.equal(full.dimensions.task_success.evidence_presence, null);
    assert.equal(full.dimensions.learning.status, 'insufficient_data');
    assert.equal(full.dimensions.learning.retained_rate, null);

    const later = buildSmartnessScorecard(dir, { now: plusDays(NOW, 6) });
    assert.equal(later.checksum, full.checksum, '记分卡 checksum 不应包含 generated_at');
  });
});

test('D10 CLI diagnose/quiz/report 可用，未知子命令与空参数 exit 1', async () => {
  await withWork(async (dir) => {
    const diagnose = runCli('smartness.mjs', ['diagnose', '--work', dir, '--space', 'root']);
    assert.equal(diagnose.status, 0, diagnose.stderr);
    assert.match(diagnose.stdout, /智能成长诊断/);
    assert.match(diagnose.stdout, /术语索引/);
    assert.match(diagnose.stdout, /知识健康/);
    assert.match(diagnose.stdout, /问题待办/);
    assert.match(diagnose.stdout, /系统降级/);
    for (const name of ['competency', 'health', 'question-backlog', 'terms']) {
      assert.ok(fs.existsSync(smartnessViewPath(dir, name)), `diagnose 未写入 ${name} 视图`);
    }

    const quiz = runCli('smartness.mjs', ['quiz', '--work', dir]);
    assert.equal(quiz.status, 0, quiz.stderr);
    assert.match(quiz.stdout, /智能成长自测/);
    assert.match(quiz.stdout, /通过率/);
    assert.match(quiz.stdout, /失败分类/);
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'quiz-report')));
    assert.ok(fs.existsSync(path.join(dir, 'eval', 'competency')));

    const report = runCli('smartness.mjs', ['report', '--work', dir]);
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /智能成长记分卡/);
    assert.match(report.stdout, /capability_coverage/);
    assert.match(report.stdout, /不输出综合分/);
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'scorecard')));

    const json = runCli('smartness.mjs', ['diagnose', '--work', dir, '--json']);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.ok(parsed.competency && parsed.health && parsed.backlog && parsed.terms);

    const unknown = runCli('smartness.mjs', ['nope', '--work', dir]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /未知子命令/);
    assert.match(unknown.stderr, /用法/);

    const missing = runCli('smartness.mjs', []);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /用法/);
  });
});

test('D0 默认零文件：智能成长不隐式创建视图/问题库/自测目录', async () => {
  await withWork(async (dir) => {
    assert.ok(!fs.existsSync(smartnessDir(dir)), 'views/smartness 不应在初始化时创建');
    assert.ok(!fs.existsSync(competencyQuestionsPath(dir)), 'state/competency-questions.json 不应在初始化时创建');
    assert.ok(!fs.existsSync(path.join(dir, 'eval', 'competency')), 'eval/competency 不应在初始化时创建');
    assert.ok(!fs.existsSync(path.join(dir, 'eval', 'reports', 'real')), 'eval/reports/real 不应在初始化时创建');
    assert.ok(fs.existsSync(path.join(dir, 'eval', 'queries.json')));
  });
});

test('D9/D10 ingest 钩子：摄入成功后刷新术语索引，dry-run 与失败路径不影响摄入', async () => {
  await withWork(async (dir) => {
    const first = runCli('ingest.mjs', ['--doc', 'coolant-spec-v2', '--work', dir]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /coolant-spec-v2: ingested/);
    const termsPath = smartnessViewPath(dir, 'terms');
    assert.ok(fs.existsSync(termsPath), '摄入成功后应生成术语索引视图');
    const firstSummary = readTermIndex(dir).summary;
    assert.ok(firstSummary.claims_linked >= 1);

    const snapshot = fs.readFileSync(termsPath, 'utf8');
    const dryRun = runCli('ingest.mjs', ['--doc', 'coolant-spec-v2', '--dry-run', '--work', dir]);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.equal(fs.readFileSync(termsPath, 'utf8'), snapshot, 'dry-run 不应重建术语索引');
  });

  await withWork(async (dir) => {
    const all = runCli('ingest.mjs', ['--all', '--work', dir]);
    assert.equal(all.status, 0, all.stderr);
    assert.match(all.stdout, /汇总/);
    assert.ok(fs.existsSync(smartnessViewPath(dir, 'terms')));
    assert.ok(readTermIndex(dir).summary.claims_linked >= 1);
  });

  await withWork(async (dir) => {
    const blocker = path.join(dir, 'views');
    fs.writeFileSync(blocker, '占位文件，使术语索引目录不可创建', 'utf8');
    const result = runCli('ingest.mjs', ['--doc', 'coolant-spec-v2', '--work', dir]);
    assert.equal(result.status, 0, '术语索引重建失败不得阻塞摄入');
    assert.match(result.stdout, /coolant-spec-v2: ingested/);
    assert.match(result.stderr, /术语索引重建失败（已跳过）/);
    assert.ok(loadClaims(dir).claims.length >= 1, '摄入失败路径仍应写入 Claim');
    assert.ok(!fs.existsSync(smartnessViewPath(dir, 'terms')));
  });
});
