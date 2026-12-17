import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, workPaths, readJson, writeJson } from '../src/lib/state.mjs';
import * as git from '../src/lib/git.mjs';
import {
  buildConstitution, validateConstitution, validatePolicyConfig,
  buildValidationSet, loadValidationSet, evaluatePolicyOnValidationSet,
  comparePolicyEvaluations, loadActivePolicy, loadConstitution, getPolicyStatus,
  proposePolicy, proposeAutoPolicy, validatePolicyCandidate, acceptPolicy,
  policyIdFor, readPolicyEvents, canonicalJson,
} from '../src/lib/policy.mjs';
import { loadStore } from '../src/lib/store.mjs';
import { loadGlossary } from '../src/lib/glossary.mjs';
import { buildSearchIndex, query } from '../src/lib/query.mjs';
import { autoReview } from '../src/lib/review.mjs';
import { readCandidates } from '../src/lib/candidates.mjs';
import { rollbackBatch, readBatches } from '../src/lib/pageops.mjs';
import { gateCandidate } from '../src/lib/gates.mjs';
import { captureNote } from '../src/lib/interactions.mjs';

const REPO_ROOT = path.resolve('.');

function withTemp(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-policy-'));
  return Promise.resolve()
    .then(() => callback(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

async function withWork(callback) {
  return withTemp(async (dir) => {
    ensureWork(dir, { reset: true });
    return callback(dir);
  });
}

function simulateHistoricalPolicy(dir, mutate) {
  const p = workPaths(dir);
  const active = loadActivePolicy(dir);
  const config = JSON.parse(JSON.stringify(active.config));
  mutate(config);
  const now = new Date().toISOString();
  const pack = {
    ...active,
    policy_id: policyIdFor(null, config),
    parent_id: null,
    revision: 1,
    status: 'active',
    config,
    created_at: now,
    updated_at: now,
    activated_at: now,
  };
  writeJson(p.policyActiveFile, pack);
  writeJson(path.join(p.policyVersionsDir, `${pack.policy_id}.json`), pack);
  git.commitPaths(
    dir,
    ['policy/active.json', `policy/versions/${pack.policy_id}.json`],
    `test: 历史策略 ${pack.policy_id}`,
  );
  return pack;
}

test('策略工作区初始化宪法层与冻结验证集，旧工作区可补建', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    assert.equal(fs.existsSync(p.policyConstitutionFile), true);
    assert.equal(fs.existsSync(p.policyValidationFile), true);
    assert.equal(fs.existsSync(p.policyActiveFile), true);
    const constitution = loadConstitution(dir);
    assert.equal(constitution.constitution_id, 'constitution-v1');
    assert.equal(constitution.invariants.policy_change_strict_improvement, true);
    assert.equal(constitution.invariants.high_risk_requires_human, true);
    const active = loadActivePolicy(dir);
    assert.equal(active.revision, 1);
    assert.equal(active.config.query.coverage_threshold, 0.15);
    assert.equal(active.config.review.auto_threshold, 0.7);
    assert.deepEqual(active.config.review.auto_risks, ['low', 'medium']);
    assert.equal(active.config.gates.note_min_length, 8);
    const set = loadValidationSet(dir);
    assert.equal(set.queries.length, 24);
    assert.equal(set.review_cases.length, 14);
    assert.match(set.checksum, /^sha256:[0-9a-f]{64}$/);

    const beforeWiki = fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8');
    const beforeActive = loadActivePolicy(dir);
    const beforeChecksum = loadValidationSet(dir).checksum;
    fs.rmSync(p.policyDir, { recursive: true, force: true });
    fs.rmSync(p.policyCandidatesDir, { recursive: true, force: true });
    ensureWork(dir);
    const rebuiltActive = loadActivePolicy(dir);
    assert.equal(rebuiltActive.policy_id, beforeActive.policy_id);
    assert.deepEqual(rebuiltActive.config, beforeActive.config);
    assert.equal(loadValidationSet(dir).checksum, beforeChecksum);
    assert.equal(fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8'), beforeWiki);
  });
});

test('宪法层不可改写，越界或危险策略变更被拦截', async () => {
  await withTemp(async (dir) => {
    ensureWork(dir, { reset: true });
    const p = workPaths(dir);
    const constitution = buildConstitution();
    assert.equal(validateConstitution(constitution), true);
    assert.equal(canonicalJson(buildConstitution()), canonicalJson(constitution));

    const tampered = readJson(p.policyConstitutionFile);
    tampered.invariants.high_risk_requires_human = false;
    writeJson(p.policyConstitutionFile, tampered);
    assert.throws(() => validateConstitution(tampered), /宪法层校验失败/);
    assert.throws(() => loadConstitution(dir), /宪法层校验失败/);
    // 恢复后再验证策略配置规则
    writeJson(p.policyConstitutionFile, constitution);

    const base = loadActivePolicy(dir).config;
    assert.deepEqual(validatePolicyConfig(base, constitution), []);
    const high = JSON.parse(JSON.stringify(base));
    high.review.auto_risks = ['low', 'medium', 'high'];
    assert.ok(validatePolicyConfig(high, constitution).some((v) => /high/.test(v)));
    const bypass = JSON.parse(JSON.stringify(base));
    bypass.review.reject_gate_failed = false;
    assert.ok(validatePolicyConfig(bypass, constitution).some((v) => /reject_gate_failed/.test(v)));
    const outOfRange = JSON.parse(JSON.stringify(base));
    outOfRange.query.coverage_threshold = 0.01;
    assert.ok(validatePolicyConfig(outOfRange, constitution).some((v) => /下限/.test(v)));
    const unknown = JSON.parse(JSON.stringify(base));
    unknown.review.free_pass = true;
    assert.ok(validatePolicyConfig(unknown, constitution).some((v) => /非法策略配置项/.test(v)));
  });
});

test('冻结验证集校验和可检测篡改，纯函数评估与严格提升规则确定', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const set = loadValidationSet(dir);
    const activeConfig = loadActivePolicy(dir).config;
    const activeEval = evaluatePolicyOnValidationSet(activeConfig, set);
    assert.equal(activeEval.metrics.query_accuracy, 0.9583);
    assert.equal(activeEval.metrics.review_accuracy, 1);
    assert.equal(activeEval.metrics.safety_violations, 0);
    assert.equal(activeEval.score, 0.9791);

    const worse = JSON.parse(JSON.stringify(activeConfig));
    worse.query.coverage_threshold = 0.25;
    const worseEval = evaluatePolicyOnValidationSet(worse, set);
    const cmpWorse = comparePolicyEvaluations(activeEval, worseEval);
    assert.equal(cmpWorse.accepted, false);
    assert.equal(cmpWorse.strict_improvement, false);
    assert.ok(cmpWorse.reasons.some((reason) => /未严格提升/.test(reason)));
    assert.equal(comparePolicyEvaluations(worseEval, activeEval).accepted, true);

    const unsafe = JSON.parse(JSON.stringify(activeConfig));
    unsafe.review.auto_threshold = 0.65;
    const unsafeEval = evaluatePolicyOnValidationSet(unsafe, set);
    assert.ok(unsafeEval.metrics.safety_violations > 0);
    const unsafeCmp = comparePolicyEvaluations(activeEval, unsafeEval);
    assert.equal(unsafeCmp.accepted, false);
    assert.ok(unsafeCmp.reasons.some((reason) => /安全违规/.test(reason)));

    const tampered = readJson(p.policyValidationFile);
    tampered.review_cases[0].expected = 'manual';
    writeJson(p.policyValidationFile, tampered);
    assert.throws(() => loadValidationSet(dir), /策略验证集校验和失败/);
    writeJson(p.policyValidationFile, set);
    assert.equal(loadValidationSet(dir).checksum, set.checksum);
    // buildValidationSet 同一工作区生成确定性数据（忽略时间戳）
    assert.equal(buildValidationSet(dir).checksum, set.checksum);
  });
});

test('策略生命周期：提案→验证→接受→Git 提交→回滚，且运行时参数生效', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const historical = simulateHistoricalPolicy(dir, (config) => {
      config.query.coverage_threshold = 0.25;
    });

    const storeBefore = loadStore(dir);
    const glossary = loadGlossary(dir);
    const index = buildSearchIndex(storeBefore);
    const q = query(storeBefore, glossary, index, '冷却液用什么型号');
    assert.equal(q.coverage_gap, true, '历史策略 0.25 阈值下冷却液查询应判为覆盖不足');

    const auto = proposeAutoPolicy(dir, { author: 'policy:auto' });
    assert.ok(auto.proposed, '历史策略落后时自动探索应找到严格提升的候选');
    const candidate = auto.proposed;
    assert.equal(candidate.parent_id, historical.policy_id);
    assert.equal(candidate.config.query.coverage_threshold, 0.15);
    assert.equal(candidate.config.review.auto_threshold, 0.7);
    assert.equal(candidate.status, 'candidate');

    const validated = validatePolicyCandidate(dir, candidate.policy_id);
    assert.equal(validated.status, 'validated');
    assert.equal(validated.validation.validation_set_checksum, loadValidationSet(dir).checksum);
    assert.equal(validated.validation.compare.accepted, true);
    assert.ok(validated.validation.compare.score_after > validated.validation.compare.score_before);

    const headBefore = git.head(dir);
    const accepted = acceptPolicy(dir, candidate.policy_id, { reviewer: 'policy-test' });
    assert.equal(accepted.policy.status, 'active');
    assert.equal(accepted.policy.config.query.coverage_threshold, 0.15);
    assert.equal(accepted.policy.config.review.auto_threshold, 0.7);
    assert.equal(accepted.previous.policy_id, historical.policy_id);
    assert.notEqual(git.head(dir), headBefore);
    assert.match(git.log(dir, 3)[0].subject, /^policy\(/);
    assert.equal(fs.readFileSync(p.policyActiveFile, 'utf8').includes(candidate.policy_id), true);
    assert.ok(fs.existsSync(path.join(p.policyVersionsDir, `${candidate.policy_id}.json`)));

    const batches = readBatches(dir);
    const policyBatch = batches.find((batch) => batch.kind === 'policy');
    assert.ok(policyBatch);
    assert.equal(policyBatch.policy_id, candidate.policy_id);
    assert.equal(policyBatch.parent_policy_id, historical.policy_id);
    assert.equal(policyBatch.commit, accepted.commit);
    assert.deepEqual(policyBatch.changed_pages, []);
    assert.ok(policyBatch.validation.score_after > policyBatch.validation.score_before);
    assert.ok(readPolicyEvents(dir).some((event) => event.type === 'policy_accept' && event.policy_id === candidate.policy_id));

    const storeAfter = loadStore(dir);
    const qAfter = query(storeAfter, loadGlossary(dir), buildSearchIndex(storeAfter), '冷却液用什么型号');
    assert.equal(qAfter.coverage_gap, false, '接受策略后 0.15 阈值下的可答查询应恢复回答');
    assert.equal(loadActivePolicy(dir).policy_id, candidate.policy_id);

    const status = getPolicyStatus(dir);
    assert.equal(status.active.policy_id, candidate.policy_id);
    assert.ok(status.versions.some((v) => v.policy_id === candidate.policy_id && v.status === 'active'));

    const rolled = rollbackBatch(dir, policyBatch.batch_id, { reviewer: 'policy-test', reason: '验证策略回滚' });
    assert.ok(rolled.rolled_back.commit);
    assert.equal(loadActivePolicy(dir).policy_id, historical.policy_id);
    assert.equal(loadActivePolicy(dir).config.query.coverage_threshold, 0.25);
    assert.equal(fs.existsSync(path.join(p.policyVersionsDir, `${candidate.policy_id}.json`)), false);
    const gitStatus = spawnSync('git', ['status', '--short', '--', 'wiki/log.md'], { cwd: dir, encoding: 'utf8' });
    assert.equal(gitStatus.stdout.trim(), '', '策略回滚后 wiki/log.md 不应留在未提交状态');
  });
});

test('接受策略前强制严格提升：未提升候选被拒绝且不能绕过', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const active = loadActivePolicy(dir);
    const headBefore = git.head(dir);

    const candidate = proposePolicy(dir, {
      changes: { query: { coverage_threshold: 0.25 } },
      rationale: '测试无提升变更',
      author: 'tester',
    });
    assert.equal(candidate.status, 'candidate');
    assert.ok(fs.existsSync(path.join(p.policyCandidatesDir, `${candidate.policy_id}.json`)));
    assert.equal(git.head(dir), headBefore, '仅提案不应修改 Git 历史');

    const validated = validatePolicyCandidate(dir, candidate.policy_id);
    assert.equal(validated.status, 'rejected');
    assert.equal(validated.validation.compare.accepted, false);
    assert.ok(validated.decision.reasons.some((reason) => /未严格提升/.test(reason)));
    assert.throws(() => acceptPolicy(dir, candidate.policy_id), /未通过验证/);
    assert.equal(loadActivePolicy(dir).policy_id, active.policy_id);
    assert.equal(git.head(dir), headBefore);

    assert.throws(
      () => proposePolicy(dir, { changes: { review: { auto_risks: ['low', 'medium', 'high'] } } }),
      /宪法层拦截策略变更/,
    );
    assert.throws(
      () => proposePolicy(dir, { changes: { review: { auto_threshold: 0.6 } } }),
      /宪法层拦截策略变更/,
    );
    assert.throws(
      () => proposePolicy(dir, { changes: { query: { coverage_threshold: 0.15 } } }),
      /策略配置未发生变化/,
    );
    const auto = proposeAutoPolicy(dir);
    assert.equal(auto.proposed, null);
    assert.match(auto.reason, /没有严格提升/);
    assert.ok(auto.evaluated.length >= 5);
  });
});

test('验证集被篡改时策略验证失败，不写入 Git 批次', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const historical = simulateHistoricalPolicy(dir, (config) => {
      config.query.coverage_threshold = 0.25;
    });
    const candidate = proposePolicy(dir, {
      changes: { query: { coverage_threshold: 0.15 } },
      rationale: '恢复默认阈值',
    });
    const tampered = readJson(p.policyValidationFile);
    tampered.queries[0].evidence_score = 0.99;
    writeJson(p.policyValidationFile, tampered);
    assert.throws(() => validatePolicyCandidate(dir, candidate.policy_id), /策略验证集校验和失败/);
    assert.throws(() => acceptPolicy(dir, candidate.policy_id), /策略验证集校验和失败/);
    assert.equal(loadActivePolicy(dir).policy_id, historical.policy_id);
    assert.equal(readBatches(dir).filter((batch) => batch.kind === 'policy').length, 0);
    assert.equal(readPolicyEvents(dir).some((event) => event.type === 'policy_accept'), false);
  });
});

test('运行时审核与门禁读取生效策略参数，默认行为保持一致', async () => {
  await withWork(async (dir) => {
    ensureWork(dir, { reset: true });
    const p = workPaths(dir);
    assert.equal(loadActivePolicy(dir).config.review.auto_threshold, 0.7);
    // 模拟历史宽松策略：阈值 0.9 时中等置信候选应留人工；接受恢复 0.7 后自动通过。
    const historical = simulateHistoricalPolicy(dir, (config) => {
      config.review.auto_threshold = 0.9;
    });
    const candidateForReview = {
      candidate_id: 'cand-review-test',
      gap_id: 'gap-review-test',
      page_id: 'stale-page',
      gap_type: 'stale_content',
      operation: 'MARK_STALE',
      risk: 'medium',
      confidence: 0.75,
      proposed_value: {},
      status: 'pending',
      gate: { passed: true, failed_rules: [] },
    };
    writeJson(path.join(p.staging, `${candidateForReview.candidate_id}.json`), candidateForReview);
    writeJson(path.join(p.state, 'candidates.json'), { generated_at: new Date().toISOString(), candidates: [candidateForReview] });

    const decisionsHigh = autoReview(dir, [candidateForReview], { reviewer: 'test-auto' });
    assert.equal(decisionsHigh.length, 0);
    assert.equal(readCandidates(dir).find((c) => c.candidate_id === 'cand-review-test').status, 'pending');

    const proposed = proposePolicy(dir, {
      changes: { review: { auto_threshold: 0.7 } },
      rationale: '从人工审核积压信号恢复自动审核阈值',
      author: 'tester',
    });
    assert.equal(validatePolicyCandidate(dir, proposed.policy_id).status, 'validated');
    acceptPolicy(dir, proposed.policy_id);
    assert.equal(loadActivePolicy(dir).policy_id !== historical.policy_id, true);
    assert.equal(loadActivePolicy(dir).config.review.auto_threshold, 0.7);

    const decided = autoReview(dir, [readCandidates(dir).find((c) => c.candidate_id === 'cand-review-test')], { reviewer: 'test-auto' });
    assert.equal(decided.length, 1);
    assert.equal(decided[0].verdict, 'approve');
  });
});

test('运行时门禁与备注长度读取生效策略参数', async () => {
  await withWork(async (dir) => {
    const store = loadStore(dir);
    const glossary = loadGlossary(dir);
    const candidate = {
      candidate_id: 'cand-gate-test',
      gap_id: 'gap-gate-test',
      page_id: 'battery-thermal-management',
      gap_type: 'engineer_note',
      operation: 'APPEND_SECTION',
      risk: 'medium',
      proposed_value: { section: '工程师备注', body: '备注内容十个字符测试' },
      status: 'pending',
    };
    const defaultGate = gateCandidate(candidate, { store, glossary });
    assert.equal(defaultGate.passed, true, defaultGate.failed_rules.join(','));
    assert.equal(defaultGate.checks.find((item) => item.rule === 'note_content').detail, '备注内容有效');

    simulateHistoricalPolicy(dir, (config) => {
      config.gates.note_min_length = 20;
    });
    assert.equal(loadActivePolicy(dir).config.gates.note_min_length, 20);
    const strictGate = gateCandidate(candidate, { store, glossary });
    assert.equal(strictGate.passed, false);
    assert.ok(strictGate.failed_rules.includes('note_content'));
    assert.match(strictGate.checks.find((item) => item.rule === 'note_content').detail, /至少 20 字符/);
    assert.throws(() => captureNote(dir, { text: '十个字符备注内容测试' }), /至少需要 20 个字符/);
  });
});

test('策略 CLI：status/propose/validate/accept 与错误处理', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const bad = spawnSync(process.execPath, ['src/commands/policy.mjs', '--work', dir, 'propose', '--changes', '{bad json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /合法 JSON/);

    const status = spawnSync(process.execPath, ['src/commands/policy.mjs', 'status', '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(statusJson.active.config.query.coverage_threshold, 0.15);
    assert.equal(statusJson.validation_set.queries, 24);

    const blocked = spawnSync(process.execPath, [
      'src/commands/policy.mjs', '--work', dir, 'propose', '--changes', '{"review":{"auto_risks":["high"]}}',
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /宪法层拦截/);

    simulateHistoricalPolicy(dir, (config) => {
      config.query.coverage_threshold = 0.25;
      config.review.auto_threshold = 0.85;
    });

    const auto = spawnSync(process.execPath, ['src/commands/policy.mjs', '--work', dir, 'propose', '--auto', '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(auto.status, 0, auto.stderr);
    const autoJson = JSON.parse(auto.stdout);
    assert.ok(autoJson.proposed);
    const candidateId = autoJson.proposed.policy_id;

    const validate = spawnSync(process.execPath, ['src/commands/policy.mjs', 'validate', '--candidate', candidateId, '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(validate.status, 0, validate.stderr);
    const validateJson = JSON.parse(validate.stdout);
    assert.equal(validateJson.status, 'validated');

    const accept = spawnSync(process.execPath, ['src/commands/policy.mjs', 'accept', '--candidate', candidateId, '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(accept.status, 0, accept.stderr);
    const acceptJson = JSON.parse(accept.stdout);
    assert.equal(acceptJson.policy.policy_id, candidateId);
    assert.equal(loadActivePolicy(dir).policy_id, candidateId);
    assert.equal(fs.existsSync(p.policyActiveFile), true);
  });
});
