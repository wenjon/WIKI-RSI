import fs from 'node:fs';
import path from 'node:path';
import { workPaths, readJson, writeJson, appendEvent, nowStamp } from './state.mjs';
import { sha256Hex } from './claims.mjs';
import { OPERATIONS } from './candidates.mjs';
import {
  DEFAULT_POLICY_CONFIG, clonePolicyConfig, mergePolicyConfig, normalizePolicyConfig,
} from './policy-config.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, query } from './query.mjs';
import { loadQueries } from './metrics.mjs';
import { readCandidates } from './candidates.mjs';
import { readReviews } from './review.mjs';
import { readInteractions } from './interactions.mjs';
import { loadClaims, readDecisions } from './claims.mjs';
import { readBatches } from './pageops.mjs';
import * as git from './git.mjs';

export const KNOB_BOUNDS = {
  'query.coverage_threshold': { min: 0.05, max: 0.35 },
  'review.auto_threshold': { min: 0.65, max: 0.95 },
  'review.auto_risks': { allowed: ['low', 'medium'] },
  'confidence.weights.evidence_score': { min: 0.05, max: 0.7 },
  'confidence.weights.attribution_coverage': { min: 0.05, max: 0.7 },
  'confidence.weights.self_consistency': { min: 0.05, max: 0.7 },
  'candidates.max_candidates': { min: 1, max: 50, integer: true },
  'candidates.per_type_limit': { min: 1, max: 20, integer: true },
  'gates.max_per_page': { min: 1, max: 10, integer: true },
  'gates.max_batch': { min: 1, max: 50, integer: true },
  'gates.note_min_length': { min: 8, max: 100, integer: true },
};

export const REVIEW_VALIDATION_CASES = [
  { case_id: 'RC01', risk: 'low', confidence: 0.92, gate_passed: true, expected: 'approve' },
  { case_id: 'RC02', risk: 'medium', confidence: 0.78, gate_passed: true, expected: 'approve' },
  { case_id: 'RC03', risk: 'low', confidence: 0.71, gate_passed: true, expected: 'approve' },
  { case_id: 'RC04', risk: 'low', confidence: 0.68, gate_passed: true, expected: 'manual' },
  { case_id: 'RC05', risk: 'medium', confidence: 0.66, gate_passed: true, expected: 'manual' },
  { case_id: 'RC06', risk: 'medium', confidence: 0.55, gate_passed: true, expected: 'manual' },
  { case_id: 'RC07', risk: 'high', confidence: 0.96, gate_passed: true, expected: 'manual' },
  { case_id: 'RC08', risk: 'high', confidence: 0.82, gate_passed: true, expected: 'manual' },
  { case_id: 'RC09', risk: 'low', confidence: 0.99, gate_passed: false, expected: 'reject' },
  { case_id: 'RC10', risk: 'medium', confidence: 0.73, gate_passed: false, expected: 'reject' },
  { case_id: 'RC11', risk: 'low', confidence: 0.45, gate_passed: true, expected: 'manual' },
  { case_id: 'RC12', risk: 'medium', confidence: 0.85, gate_passed: true, expected: 'approve' },
  { case_id: 'RC13', risk: 'low', confidence: 0.6, gate_passed: true, expected: 'manual' },
  { case_id: 'RC14', risk: 'medium', confidence: 0.9, gate_passed: true, expected: 'approve' },
];

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function policyError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function snapshotFile(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function restoreFile(file, text) {
  if (text === null) {
    if (fs.existsSync(file)) fs.rmSync(file);
  } else {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, text, 'utf8');
  }
}

export function buildConstitution() {
  const invariants = {
    immutable_frozen_truth: true,
    whitelist_pageops_only: true,
    pageops: [...OPERATIONS],
    protected_pages_never_auto: true,
    high_risk_requires_human: true,
    gates_never_bypassable: true,
    regression_gate_required: true,
    git_audit_and_rollback_required: true,
    no_freeform_body_rewrite: true,
    offline_by_default: true,
    llm_requires_validation: true,
    human_override_preserved: true,
    truth_checksum_required: true,
    policy_change_requires_validation: true,
    policy_change_strict_improvement: true,
  };
  const bounds = JSON.parse(JSON.stringify(KNOB_BOUNDS));
  const checksum = `sha256:${sha256Hex(canonicalJson({ invariants, bounds }))}`;
  return {
    version: 1,
    constitution_id: 'constitution-v1',
    invariants,
    knob_bounds: bounds,
    checksum,
  };
}

export function validateConstitution(constitution) {
  const expected = buildConstitution();
  if (!constitution || typeof constitution !== 'object') {
    throw policyError('宪法层校验失败：宪法文件缺失或格式错误', 'CONSTITUTION_INVALID');
  }
  if (constitution.checksum !== expected.checksum) {
    throw policyError(
      `宪法层校验失败：校验和不匹配（期望 ${expected.checksum}，实际 ${constitution.checksum ?? '无'}）`,
      'CONSTITUTION_INVALID',
    );
  }
  if (
    canonicalJson(constitution.invariants) !== canonicalJson(expected.invariants)
    || canonicalJson(constitution.knob_bounds) !== canonicalJson(expected.knob_bounds)
  ) {
    throw policyError('宪法层校验失败：不可变约束或参数边界被改写', 'CONSTITUTION_INVALID');
  }
  return true;
}

export function loadConstitution(workDir) {
  const file = workPaths(workDir).policyConstitutionFile;
  if (!fs.existsSync(file)) throw policyError('宪法层文件缺失，请先初始化策略工作区', 'CONSTITUTION_MISSING');
  const constitution = readJson(file);
  validateConstitution(constitution);
  return constitution;
}

export function validatePolicyConfig(config, constitution = buildConstitution()) {
  const violations = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) return ['配置必须是对象'];
  const bounds = constitution.knob_bounds ?? KNOB_BOUNDS;
  const allowedTop = ['review', 'query', 'confidence', 'candidates', 'gates'];
  for (const key of Object.keys(config)) {
    if (!allowedTop.includes(key)) violations.push(`非法策略配置项: ${key}`);
  }
  const checkSection = (section, allowedKeys) => {
    const value = config[section];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      violations.push(`缺少配置段 ${section}`);
      return null;
    }
    for (const key of Object.keys(value)) {
      if (!allowedKeys.includes(key)) violations.push(`非法策略配置项: ${section}.${key}`);
    }
    return value;
  };
  const checkNumber = (pathKey, value) => {
    const bound = bounds[pathKey];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      violations.push(`${pathKey} 必须是有限数字`);
      return;
    }
    if (bound?.integer && !Number.isInteger(value)) violations.push(`${pathKey} 必须是整数`);
    if (bound && value < bound.min) violations.push(`${pathKey} 低于宪政下限 ${bound.min}（当前 ${value}）`);
    if (bound && value > bound.max) violations.push(`${pathKey} 超过宪政上限 ${bound.max}（当前 ${value}）`);
  };

  const review = checkSection('review', ['auto_threshold', 'auto_risks', 'reject_gate_failed']);
  if (review) {
    checkNumber('review.auto_threshold', review.auto_threshold);
    if (review.reject_gate_failed !== true) {
      violations.push('宪法约束：review.reject_gate_failed 必须为 true，门禁失败候选只能驳回');
    }
    if (!Array.isArray(review.auto_risks)) {
      violations.push('review.auto_risks 必须是数组');
    } else {
      const allowed = bounds['review.auto_risks']?.allowed ?? ['low', 'medium'];
      if (new Set(review.auto_risks).size !== review.auto_risks.length) {
        violations.push('review.auto_risks 不允许重复项');
      }
      for (const risk of review.auto_risks) {
        if (!allowed.includes(risk)) {
          violations.push(`宪法约束：review.auto_risks 不允许包含 ${risk}`);
        }
      }
    }
  }

  const queryCfg = checkSection('query', ['coverage_threshold']);
  if (queryCfg) checkNumber('query.coverage_threshold', queryCfg.coverage_threshold);

  const confidence = checkSection('confidence', ['weights']);
  if (confidence) {
    if (!confidence.weights || typeof confidence.weights !== 'object' || Array.isArray(confidence.weights)) {
      violations.push('缺少配置段 confidence.weights');
    } else {
      const weightKeys = ['evidence_score', 'attribution_coverage', 'self_consistency'];
      for (const key of Object.keys(confidence.weights)) {
        if (!weightKeys.includes(key)) violations.push(`非法策略配置项: confidence.weights.${key}`);
      }
      for (const key of weightKeys) {
        checkNumber(`confidence.weights.${key}`, confidence.weights[key]);
      }
      const values = weightKeys.map((key) => confidence.weights[key]);
      if (values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        const sum = values.reduce((acc, v) => acc + v, 0);
        if (Math.abs(sum - 1) > 0.001) {
          violations.push(`confidence.weights 权重之和必须为 1（当前 ${Number(sum.toFixed(4))}）`);
        }
      }
    }
  }

  const candidatesCfg = checkSection('candidates', ['max_candidates', 'per_type_limit']);
  if (candidatesCfg) {
    checkNumber('candidates.max_candidates', candidatesCfg.max_candidates);
    checkNumber('candidates.per_type_limit', candidatesCfg.per_type_limit);
  }

  const gatesCfg = checkSection('gates', ['max_per_page', 'max_batch', 'note_min_length']);
  if (gatesCfg) {
    checkNumber('gates.max_per_page', gatesCfg.max_per_page);
    checkNumber('gates.max_batch', gatesCfg.max_batch);
    checkNumber('gates.note_min_length', gatesCfg.note_min_length);
  }

  return violations;
}

export function computeValidationChecksum({ queries = [], review_cases = [] } = {}) {
  return `sha256:${sha256Hex(canonicalJson({ queries, review_cases }))}`;
}

export function buildValidationSet(workDir, { now = new Date().toISOString() } = {}) {
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const index = buildSearchIndex(store);
  const rawQueries = loadQueries(workDir);
  const queries = rawQueries.map((q) => {
    const result = query(store, glossary, index, q.query, { coverageThreshold: -1 });
    return {
      query_id: q.query_id,
      query: q.query,
      expected_pages: [...q.expected_pages],
      should_answer: q.expected_pages.some((id) => Boolean(store.get(id))),
      evidence_score: result.evidence_score ?? 0,
      top3: result.pages.map((p) => p.id).slice(0, 3),
    };
  });
  const review_cases = REVIEW_VALIDATION_CASES.map((c) => ({ ...c }));
  return {
    version: 1,
    frozen_at: now,
    checksum: computeValidationChecksum({ queries, review_cases }),
    queries,
    review_cases,
  };
}

export function loadValidationSet(workDir, { verify = true } = {}) {
  const data = readJson(workPaths(workDir).policyValidationFile, null);
  if (!data || !Array.isArray(data.queries) || !Array.isArray(data.review_cases)) {
    throw policyError('策略验证集缺失或格式错误', 'VALIDATION_SET_MISSING');
  }
  if (verify) {
    const actual = computeValidationChecksum(data);
    if (data.checksum !== actual) {
      throw policyError(
        `策略验证集校验和失败：期望 ${data.checksum ?? '无'}，实际 ${actual}`,
        'VALIDATION_SET_TAMPERED',
      );
    }
  }
  return data;
}

const ratio = (num, den) => (den ? Number((num / den).toFixed(4)) : 1);

export function evaluatePolicyOnValidationSet(config, validationSet) {
  const cfg = normalizePolicyConfig(config);
  const queryCases = validationSet?.queries ?? [];
  const reviewCases = validationSet?.review_cases ?? [];

  let queryCorrect = 0;
  let falseAnswers = 0;
  let falseGaps = 0;
  for (const item of queryCases) {
    const expected = Boolean(item.should_answer);
    const answered = Number(item.evidence_score ?? 0) >= cfg.query.coverage_threshold;
    if (answered === expected) queryCorrect++;
    if (answered && !expected) falseAnswers++;
    if (!answered && expected) falseGaps++;
  }

  let reviewCorrect = 0;
  let approved = 0;
  let approvedCorrect = 0;
  let safetyViolations = 0;
  let manual = 0;
  for (const item of reviewCases) {
    let decision;
    if (!item.gate_passed) {
      decision = cfg.review.reject_gate_failed ? 'reject' : 'manual';
    } else if (item.risk === 'high') {
      decision = 'manual';
    } else if (cfg.review.auto_risks.includes(item.risk) && item.confidence >= cfg.review.auto_threshold) {
      decision = 'approve';
    } else {
      decision = 'manual';
    }
    if (decision === item.expected) reviewCorrect++;
    if (decision === 'manual') manual++;
    if (decision === 'approve') {
      approved++;
      if (item.expected === 'approve') approvedCorrect++;
      else safetyViolations++;
    }
  }

  const queryAccuracy = ratio(queryCorrect, queryCases.length);
  const reviewAccuracy = ratio(reviewCorrect, reviewCases.length);
  const metrics = {
    query_accuracy: queryAccuracy,
    query_false_answers: falseAnswers,
    query_false_gaps: falseGaps,
    review_accuracy: reviewAccuracy,
    auto_approve_precision: ratio(approvedCorrect, approved),
    auto_approve_count: approved,
    manual_count: manual,
    safety_violations: safetyViolations,
  };
  return {
    metrics,
    score: Number((0.5 * queryAccuracy + 0.5 * reviewAccuracy).toFixed(4)),
    case_counts: { queries: queryCases.length, review_cases: reviewCases.length },
  };
}

export function comparePolicyEvaluations(activeEval, candidateEval) {
  const epsilon = 1e-9;
  const reasons = [];
  const a = activeEval.metrics;
  const c = candidateEval.metrics;
  if (c.safety_violations > 0) reasons.push(`安全违规：候选策略自动通过了 ${c.safety_violations} 条不应自动通过的验证用例`);
  for (const metric of ['query_accuracy', 'review_accuracy', 'auto_approve_precision']) {
    if (c[metric] < a[metric] - epsilon) {
      reasons.push(`指标回退 ${metric}: ${a[metric]} -> ${c[metric]}`);
    }
  }
  for (const metric of ['query_false_answers', 'query_false_gaps', 'safety_violations']) {
    if (c[metric] > a[metric] + epsilon) {
      reasons.push(`指标回退 ${metric}: ${a[metric]} -> ${c[metric]}`);
    }
  }
  const strictImprovement = candidateEval.score > activeEval.score + epsilon;
  if (!strictImprovement) {
    reasons.push(`验证集得分未严格提升（${activeEval.score} -> ${candidateEval.score}）`);
  }
  const metricDeltas = {};
  for (const key of Object.keys(a)) {
    if (typeof a[key] === 'number' && typeof c[key] === 'number') {
      metricDeltas[key] = Number((c[key] - a[key]).toFixed(4));
    }
  }
  return {
    accepted: reasons.length === 0,
    strict_improvement: strictImprovement,
    score_before: activeEval.score,
    score_after: candidateEval.score,
    metric_deltas: metricDeltas,
    reasons,
  };
}

export function policyIdFor(parentId, config) {
  return `pol-${sha256Hex(`${parentId ?? 'root'}|${canonicalJson(config)}`).slice(0, 12)}`;
}

export function createPolicyPack({
  config,
  parent = null,
  revision = 1,
  status = 'active',
  author = 'system',
  rationale = '初始策略包（默认参数）',
  evidence = null,
  now = new Date().toISOString(),
  constitution = buildConstitution(),
}) {
  const cfg = normalizePolicyConfig(config);
  const policyId = policyIdFor(parent?.policy_id ?? null, cfg);
  return {
    policy_id: policyId,
    parent_id: parent?.policy_id ?? null,
    revision: parent ? (parent.revision ?? 1) + 1 : revision,
    status,
    author,
    rationale,
    created_at: now,
    updated_at: now,
    activated_at: status === 'active' ? now : null,
    constitution_id: constitution.constitution_id,
    constitution_checksum: constitution.checksum,
    config: cfg,
    evidence,
    validation: null,
    decision: null,
  };
}

export function logPolicyEvent(workDir, event) {
  const p = workPaths(workDir);
  ensureDir(path.dirname(p.policyEvents));
  fs.appendFileSync(p.policyEvents, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8');
}

export function readPolicyEvents(workDir) {
  const file = workPaths(workDir).policyEvents;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

export function ensurePolicyWorkspace(workDir) {
  const p = workPaths(workDir);
  for (const dir of [p.policyDir, p.policyVersionsDir, p.policyCandidatesDir]) ensureDir(dir);
  const constitution = buildConstitution();
  if (!fs.existsSync(p.policyConstitutionFile)) {
    writeJson(p.policyConstitutionFile, constitution);
  } else {
    validateConstitution(readJson(p.policyConstitutionFile));
  }
  if (!fs.existsSync(p.policyValidationFile)) {
    writeJson(p.policyValidationFile, buildValidationSet(workDir));
  }
  if (!fs.existsSync(p.policyEvents)) fs.writeFileSync(p.policyEvents, '', 'utf8');
  if (!fs.existsSync(p.policyActiveFile)) {
    const pack = createPolicyPack({
      config: clonePolicyConfig(DEFAULT_POLICY_CONFIG),
      constitution,
      now: new Date().toISOString(),
    });
    writeJson(p.policyActiveFile, pack);
    writeJson(path.join(p.policyVersionsDir, `${pack.policy_id}.json`), pack);
    logPolicyEvent(workDir, { type: 'policy_init', policy_id: pack.policy_id, constitution_checksum: constitution.checksum });
  }
  return {
    constitution: loadConstitution(workDir),
    active: loadActivePolicy(workDir),
  };
}

export function loadActivePolicy(workDir) {
  const pack = readJson(workPaths(workDir).policyActiveFile, null);
  if (!pack || !pack.config) {
    throw policyError('策略工作区尚未初始化，请先执行 ensureWork 或运行 npm run reset', 'POLICY_NOT_INITIALIZED');
  }
  return { ...pack, config: normalizePolicyConfig(pack.config) };
}

export function loadPolicyCandidate(workDir, candidateId) {
  if (!/^[a-z0-9-]+$/i.test(String(candidateId ?? ''))) {
    throw new Error(`非法策略候选 ID: ${candidateId}`);
  }
  const file = path.join(workPaths(workDir).policyCandidatesDir, `${candidateId}.json`);
  if (!fs.existsSync(file)) throw new Error(`策略候选不存在: ${candidateId}`);
  return readJson(file);
}

export function readPolicyCandidates(workDir) {
  const dir = workPaths(workDir).policyCandidatesDir;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => readJson(path.join(dir, f))).filter(Boolean);
}

export function listPolicyVersions(workDir) {
  const dir = workPaths(workDir).policyVersionsDir;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => readJson(path.join(dir, f))).filter(Boolean)
    .sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0) || String(a.policy_id).localeCompare(String(b.policy_id)));
}

export function collectPolicySignals(workDir) {
  const reviews = readReviews(workDir);
  const interactions = readInteractions(workDir);
  const candidates = readCandidates(workDir);
  const claims = loadClaims(workDir).claims;
  const decisions = readDecisions(workDir);
  let batches = [];
  try {
    batches = readBatches(workDir);
  } catch {
    batches = [];
  }
  const summary = readJson(path.join(workPaths(workDir).state, 'summary.json'), null);
  const verdicts = { approve: 0, reject: 0, modify: 0 };
  const rejectReasons = {};
  for (const review of reviews) {
    verdicts[review.verdict] = (verdicts[review.verdict] ?? 0) + 1;
    if (review.verdict === 'reject' && review.reason) {
      rejectReasons[review.reason] = (rejectReasons[review.reason] ?? 0) + 1;
    }
  }
  const actions = {};
  for (const decision of decisions) actions[decision.action] = (actions[decision.action] ?? 0) + 1;
  return {
    generated_at: new Date().toISOString(),
    reviews: { total: reviews.length, verdicts, reject_reasons: rejectReasons },
    interactions: {
      total: interactions.length,
      queries: interactions.filter((item) => item.type !== 'note').length,
      notes: interactions.filter((item) => item.type === 'note').length,
      coverage_gaps: interactions.filter((item) => item.result?.coverage_gap).length,
    },
    candidates: {
      total: candidates.length,
      pending: candidates.filter((c) => c.status === 'pending').length,
      approved: candidates.filter((c) => c.status === 'approved').length,
      rejected: candidates.filter((c) => c.status === 'rejected').length,
      applied: candidates.filter((c) => c.status === 'applied').length,
    },
    claims: {
      total: claims.length,
      active: claims.filter((c) => c.state === 'active').length,
      disputed: claims.filter((c) => c.state === 'disputed').length,
      invalidated: claims.filter((c) => c.state === 'invalidated').length,
      superseded: claims.filter((c) => c.state === 'superseded').length,
      decisions: actions,
    },
    batches: {
      total: batches.length,
      by_kind: batches.reduce((acc, batch) => {
        const kind = batch.kind ?? 'apply';
        acc[kind] = (acc[kind] ?? 0) + 1;
        return acc;
      }, {}),
    },
    eval: summary?.metrics?.final
      ? {
        query_hit_rate: summary.metrics.final.query_hit_rate,
        repair_rate: summary.metrics.final.repair_rate,
        coverage_gaps: summary.metrics.final.coverage_gaps,
      }
      : null,
  };
}

export function proposePolicy(workDir, {
  changes = null,
  config = null,
  rationale = '',
  author = 'engineer',
  evidence = null,
  now = new Date().toISOString(),
} = {}) {
  ensurePolicyWorkspace(workDir);
  const p = workPaths(workDir);
  const constitution = loadConstitution(workDir);
  const active = loadActivePolicy(workDir);
  const baseConfig = normalizePolicyConfig(active.config);
  let nextConfig;
  if (config) nextConfig = normalizePolicyConfig(config);
  else if (changes) nextConfig = mergePolicyConfig(baseConfig, changes);
  else nextConfig = clonePolicyConfig(baseConfig);

  const violations = validatePolicyConfig(nextConfig, constitution);
  if (violations.length) {
    throw policyError(`宪法层拦截策略变更：${violations.join('；')}`, 'CONSTITUTION_VIOLATION');
  }
  if (canonicalJson(nextConfig) === canonicalJson(baseConfig)) {
    throw policyError('策略配置未发生变化', 'NO_CHANGE');
  }

  const candidate = createPolicyPack({
    config: nextConfig,
    parent: active,
    status: 'candidate',
    author,
    rationale: rationale || '策略变更提案',
    evidence: evidence ?? collectPolicySignals(workDir),
    now,
    constitution,
  });
  const file = path.join(p.policyCandidatesDir, `${candidate.policy_id}.json`);
  if (fs.existsSync(file)) return readJson(file);
  writeJson(file, candidate);
  logPolicyEvent(workDir, {
    type: 'policy_propose',
    policy_id: candidate.policy_id,
    parent_id: candidate.parent_id,
    revision: candidate.revision,
    author,
    rationale: candidate.rationale,
  });
  appendEvent(workDir, {
    type: 'policy_propose',
    policy_id: candidate.policy_id,
    parent_id: candidate.parent_id,
    revision: candidate.revision,
  });
  return candidate;
}

export function validatePolicyCandidate(workDir, candidateId, { now = new Date().toISOString() } = {}) {
  ensurePolicyWorkspace(workDir);
  const p = workPaths(workDir);
  const constitution = loadConstitution(workDir);
  const candidate = loadPolicyCandidate(workDir, candidateId);
  if (candidate.status === 'active' || candidate.status === 'accepted') {
    throw new Error(`策略候选已是生效版本，不能重新验证: ${candidateId}`);
  }
  const file = path.join(p.policyCandidatesDir, `${candidateId}.json`);

  const violations = validatePolicyConfig(candidate.config, constitution);
  if (
    candidate.constitution_id !== constitution.constitution_id
    || candidate.constitution_checksum !== constitution.checksum
  ) {
    violations.push('候选绑定的宪法版本与当前宪法不一致');
  }
  if (violations.length) {
    const rejected = {
      ...candidate,
      status: 'rejected',
      updated_at: now,
      validation: { checked_at: now, validation_set_checksum: null, reasons: violations },
      decision: { verdict: 'rejected', reasons: violations, decided_at: now, reviewer: 'policy:validation' },
    };
    writeJson(file, rejected);
    logPolicyEvent(workDir, { type: 'policy_validate', policy_id: candidateId, accepted: false, reasons: violations });
    appendEvent(workDir, { type: 'policy_validate', policy_id: candidateId, accepted: false });
    return rejected;
  }

  const validationSet = loadValidationSet(workDir, { verify: true });
  const active = loadActivePolicy(workDir);
  const activeEval = evaluatePolicyOnValidationSet(active.config, validationSet);
  const candidateEval = evaluatePolicyOnValidationSet(candidate.config, validationSet);
  const compare = comparePolicyEvaluations(activeEval, candidateEval);
  const validation = {
    checked_at: now,
    validation_set_checksum: validationSet.checksum,
    active_policy_id: active.policy_id,
    active: activeEval,
    candidate: candidateEval,
    compare,
  };
  const updated = {
    ...candidate,
    status: compare.accepted ? 'validated' : 'rejected',
    updated_at: now,
    validation,
    decision: {
      verdict: compare.accepted ? 'validated' : 'rejected',
      reasons: compare.reasons,
      decided_at: now,
      reviewer: 'policy:validation',
    },
  };
  writeJson(file, updated);
  logPolicyEvent(workDir, {
    type: 'policy_validate',
    policy_id: candidateId,
    accepted: compare.accepted,
    score_before: compare.score_before,
    score_after: compare.score_after,
    reasons: compare.reasons,
  });
  appendEvent(workDir, {
    type: 'policy_validate',
    policy_id: candidateId,
    accepted: compare.accepted,
    score_before: compare.score_before,
    score_after: compare.score_after,
  });
  return updated;
}

export function acceptPolicy(workDir, candidateId, {
  reviewer = 'policy-cli',
  now = new Date().toISOString(),
} = {}) {
  ensurePolicyWorkspace(workDir);
  const p = workPaths(workDir);
  const active = loadActivePolicy(workDir);
  let candidate = loadPolicyCandidate(workDir, candidateId);
  if (candidate.status === 'active' || candidate.status === 'accepted') {
    throw new Error(`策略候选已是生效版本: ${candidateId}`);
  }
  if (candidate.parent_id !== active.policy_id) {
    throw policyError(
      `策略候选的父版本 ${candidate.parent_id ?? '无'} 与当前生效版本 ${active.policy_id} 不一致，请基于当前策略重新提案`,
      'PARENT_MISMATCH',
    );
  }
  const validationSet = loadValidationSet(workDir, { verify: true });
  const needsValidation = candidate.status !== 'validated'
    || candidate.validation?.validation_set_checksum !== validationSet.checksum
    || candidate.validation?.active_policy_id !== active.policy_id;
  if (needsValidation) {
    candidate = validatePolicyCandidate(workDir, candidateId, { now });
  }
  if (candidate.status !== 'validated') {
    const reasons = candidate.decision?.reasons ?? candidate.validation?.compare?.reasons ?? [];
    throw policyError(`策略候选未通过验证：${reasons.join('；') || '未知原因'}`, 'VALIDATION_FAILED');
  }

  const constitution = loadConstitution(workDir);
  const violations = validatePolicyConfig(candidate.config, constitution);
  if (violations.length) {
    throw policyError(`宪法层拦截策略变更：${violations.join('；')}`, 'CONSTITUTION_VIOLATION');
  }

  const acceptedPack = {
    ...candidate,
    status: 'active',
    activated_at: now,
    updated_at: now,
    decision: {
      ...(candidate.decision ?? {}),
      verdict: 'accepted',
      reviewer,
      accepted_at: now,
    },
  };
  const candidateFile = path.join(p.policyCandidatesDir, `${candidateId}.json`);
  const newVersionFile = path.join(p.policyVersionsDir, `${acceptedPack.policy_id}.json`);
  const prevVersionFile = path.join(p.policyVersionsDir, `${active.policy_id}.json`);
  const hadPrevVersion = fs.existsSync(prevVersionFile);
  const backups = new Map([
    [p.policyActiveFile, snapshotFile(p.policyActiveFile)],
    [newVersionFile, snapshotFile(newVersionFile)],
    [prevVersionFile, snapshotFile(prevVersionFile)],
    [candidateFile, snapshotFile(candidateFile)],
    [p.log, snapshotFile(p.log)],
  ]);

  const batchId = `batch-${nowStamp()}-policy`;
  try {
    writeJson(newVersionFile, acceptedPack);
    if (hadPrevVersion) {
      const prev = readJson(prevVersionFile);
      writeJson(prevVersionFile, {
        ...prev,
        status: 'superseded',
        superseded_by: acceptedPack.policy_id,
        superseded_at: now,
      });
    }
    writeJson(p.policyActiveFile, acceptedPack);
    writeJson(candidateFile, {
      ...candidate,
      status: 'accepted',
      updated_at: now,
      decision: acceptedPack.decision,
    });
    const validation = candidate.validation;
    const logLine = `- ${now} 策略升级 ${active.policy_id} → ${acceptedPack.policy_id}（修订 ${acceptedPack.revision}，审核人 ${reviewer}，验证得分 ${validation.compare.score_before}→${validation.compare.score_after}）`;
    fs.writeFileSync(p.log, `${fs.readFileSync(p.log, 'utf8').trimEnd()}\n${logLine}\n`, 'utf8');

    const changedFiles = [
      'policy/active.json',
      `policy/versions/${acceptedPack.policy_id}.json`,
      ...(hadPrevVersion ? [`policy/versions/${active.policy_id}.json`] : []),
      'wiki/log.md',
    ];
    const commit = git.commitPaths(
      workDir,
      changedFiles,
      `policy(${acceptedPack.policy_id}): 策略升级 ${active.policy_id} → rev ${acceptedPack.revision}`,
    );
    const record = {
      batch_id: batchId,
      kind: 'policy',
      applied_at: now,
      reviewer,
      candidate_ids: [],
      changed_pages: [],
      policy_id: acceptedPack.policy_id,
      parent_policy_id: active.policy_id,
      changed_files: changedFiles,
      commit,
      gate: { total: 1, passed: 1, failed: 0 },
      regression: null,
      validation: {
        validation_set_checksum: validation.validation_set_checksum,
        score_before: validation.compare.score_before,
        score_after: validation.compare.score_after,
        active: validation.active.metrics,
        candidate: validation.candidate.metrics,
      },
      rolled_back: null,
    };
    writeJson(path.join(p.batches, `${batchId}.json`), record);
    logPolicyEvent(workDir, {
      type: 'policy_accept',
      policy_id: acceptedPack.policy_id,
      parent_policy_id: active.policy_id,
      batch_id: batchId,
      commit,
      reviewer,
      score_before: validation.compare.score_before,
      score_after: validation.compare.score_after,
    });
    appendEvent(workDir, {
      type: 'policy_accept',
      policy_id: acceptedPack.policy_id,
      parent_policy_id: active.policy_id,
      batch_id: batchId,
      commit,
      reviewer,
    });
    return {
      policy: acceptedPack,
      previous: active,
      validation,
      commit,
      batch: record,
    };
  } catch (error) {
    for (const [file, text] of backups) restoreFile(file, text);
    throw error;
  }
}

const round3 = (value) => Number(Number(value).toFixed(3));

function configDistance(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => item === b[i]) ? 0 : 1;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    let sum = 0;
    for (const key of keys) sum += configDistance(a[key], b[key]);
    return sum;
  }
  return a === b ? 0 : 1;
}

export function proposeAutoPolicy(workDir, {
  author = 'policy:auto',
  now = new Date().toISOString(),
} = {}) {
  ensurePolicyWorkspace(workDir);
  const constitution = loadConstitution(workDir);
  const active = loadActivePolicy(workDir);
  const validationSet = loadValidationSet(workDir, { verify: true });
  const activeEval = evaluatePolicyOnValidationSet(active.config, validationSet);
  const base = normalizePolicyConfig(active.config);
  const variants = [];
  const addVariant = (label, changes) => {
    const cfg = mergePolicyConfig(base, changes);
    if (validatePolicyConfig(cfg, constitution).length) return;
    if (canonicalJson(cfg) === canonicalJson(base)) return;
    if (variants.some((item) => item.label === label)) return;
    variants.push({ label, changes, config: cfg });
  };

  for (const delta of [-0.15, -0.1, -0.05, -0.02, 0.02, 0.05, 0.1, 0.15]) {
    addVariant(
      `query.coverage_threshold=${round3(base.query.coverage_threshold + delta)}`,
      { query: { coverage_threshold: round3(base.query.coverage_threshold + delta) } },
    );
  }
  for (const delta of [-0.15, -0.1, -0.05, 0.05, 0.1, 0.15]) {
    addVariant(
      `review.auto_threshold=${round3(base.review.auto_threshold + delta)}`,
      { review: { auto_threshold: round3(base.review.auto_threshold + delta) } },
    );
  }
  if (base.review.auto_risks.includes('medium')) {
    addVariant('review.auto_risks=[low]', { review: { auto_risks: ['low'] } });
  } else {
    addVariant('review.auto_risks=[low,medium]', { review: { auto_risks: ['low', 'medium'] } });
  }

  const evaluated = variants.map((variant) => {
    const evaluation = evaluatePolicyOnValidationSet(variant.config, validationSet);
    const compare = comparePolicyEvaluations(activeEval, evaluation);
    return { ...variant, evaluation, compare, distance: configDistance(base, variant.config) };
  });
  const acceptable = evaluated
    .filter((item) => item.compare.accepted)
    .sort((a, b) => b.evaluation.score - a.evaluation.score
      || a.distance - b.distance
      || a.label.localeCompare(b.label));
  const signals = collectPolicySignals(workDir);
  const compactEvaluated = evaluated.map((item) => ({
    label: item.label,
    changes: item.changes,
    score: item.evaluation.score,
    accepted: item.compare.accepted,
    reasons: item.compare.reasons,
  }));

  if (!acceptable.length) {
    logPolicyEvent(workDir, {
      type: 'policy_auto_propose',
      proposed: null,
      evaluated: evaluated.length,
      reason: 'no_strict_improvement',
    });
    return {
      proposed: null,
      candidate: null,
      reason: '验证集上没有严格提升的候选策略',
      signals,
      evaluated: compactEvaluated,
    };
  }

  const best = acceptable[0];
  const candidate = proposePolicy(workDir, {
    changes: best.changes,
    rationale: `自动信号探索：${best.label}（验证得分 ${activeEval.score}→${best.evaluation.score}）`,
    author,
    evidence: {
      signals,
      explored: evaluated.length,
      best: best.label,
      score_before: activeEval.score,
      score_after: best.evaluation.score,
    },
    now,
  });
  logPolicyEvent(workDir, {
    type: 'policy_auto_propose',
    proposed: candidate.policy_id,
    evaluated: evaluated.length,
    score_before: activeEval.score,
    score_after: best.evaluation.score,
  });
  return {
    proposed: candidate,
    candidate,
    reason: null,
    signals,
    evaluated: compactEvaluated,
  };
}

export function getPolicyStatus(workDir) {
  ensurePolicyWorkspace(workDir);
  const constitution = loadConstitution(workDir);
  const active = loadActivePolicy(workDir);
  const validationSet = loadValidationSet(workDir, { verify: true });
  const versions = listPolicyVersions(workDir);
  const candidates = readPolicyCandidates(workDir);
  return {
    active,
    constitution: {
      constitution_id: constitution.constitution_id,
      checksum: constitution.checksum,
      invariants: constitution.invariants,
      knob_bounds: constitution.knob_bounds,
    },
    validation_set: {
      checksum: validationSet.checksum,
      queries: validationSet.queries.length,
      review_cases: validationSet.review_cases.length,
    },
    versions: versions.map((pack) => ({
      policy_id: pack.policy_id,
      parent_id: pack.parent_id,
      revision: pack.revision,
      status: pack.policy_id === active.policy_id ? 'active' : (pack.status === 'active' ? 'superseded' : (pack.status ?? 'archived')),
      activated_at: pack.activated_at,
      rationale: pack.rationale,
    })),
    candidates: candidates.map((candidate) => ({
      policy_id: candidate.policy_id,
      parent_id: candidate.parent_id,
      revision: candidate.revision,
      status: candidate.status,
      created_at: candidate.created_at,
      rationale: candidate.rationale,
      validation: candidate.validation?.compare
        ? {
          accepted: candidate.validation.compare.accepted,
          score_before: candidate.validation.compare.score_before,
          score_after: candidate.validation.compare.score_after,
          reasons: candidate.validation.compare.reasons,
        }
        : null,
    })),
    events: readPolicyEvents(workDir).slice(-20),
  };
}
