import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, workPaths, readJson, writeJson } from '../src/lib/state.mjs';
import { loadStore, validatePage } from '../src/lib/store.mjs';
import { loadGlossary } from '../src/lib/glossary.mjs';
import { buildSearchIndex, query } from '../src/lib/query.mjs';
import {
  loadClaims, readDecisions, loadIngestState, logicalKey, normalizeValue,
  claimIdFor, decisionIdFor, planClaimOps,
} from '../src/lib/claims.mjs';
import { createExtractor } from '../src/lib/extractor.mjs';
import { ingestDoc, ingestAll } from '../src/lib/ingest.mjs';
import { rollbackBatch, readBatches } from '../src/lib/pageops.mjs';
import * as git from '../src/lib/git.mjs';

const REPO_ROOT = path.resolve('.');

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-fact-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function activeClaims(dir) {
  return loadClaims(dir).claims.filter((c) => c.state === 'active');
}

test('claims 纯函数：logicalKey/归一化/确定性 id', () => {
  assert.equal(logicalKey('E1', 'Key', 'ALL'), logicalKey('e1', 'key', 'all'));
  assert.equal(logicalKey('a', 'b', ''), logicalKey('a', 'b', 'all'));
  assert.equal(normalizeValue('  G13  '), normalizeValue('g13'));
  assert.equal(normalizeValue(45), '45');
  const a = claimIdFor({ entity: 'e1', key: 'k', scope: 'all', value: 'V', doc_id: 'd1', version: 'v1.0' });
  const b = claimIdFor({ entity: 'E1', key: 'K', scope: 'ALL', value: ' v ', doc_id: 'd1', version: 'v1.0' });
  assert.equal(a, b);
  assert.notEqual(a, claimIdFor({ entity: 'e1', key: 'k', scope: 'all', value: 'V2', doc_id: 'd1', version: 'v1.0' }));
  const da = decisionIdFor({ doc_id: 'd1', source_hash: 'h', logical_key: 'lk', action: 'ADD', claim_id: a, seq: 0 });
  const db = decisionIdFor({ doc_id: 'd1', source_hash: 'h', logical_key: 'lk', action: 'ADD', claim_id: a, seq: 0 });
  assert.equal(da, db);
});

test('新工作区初始化空账本，旧工作区缺失账本可补建', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    assert.deepEqual(loadClaims(dir).claims, []);
    assert.equal(fs.readFileSync(p.decisions, 'utf8'), '');
    assert.deepEqual(loadIngestState(dir).docs, {});
    const beforeWiki = fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8');
    fs.rmSync(p.claimsDir, { recursive: true, force: true });
    ensureWork(dir);
    assert.deepEqual(loadClaims(dir).claims, []);
    assert.equal(fs.existsSync(p.decisions), true);
    assert.deepEqual(loadIngestState(dir).docs, {});
    assert.equal(fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8'), beforeWiki);
  });
});

test('rule 抽取器定位 fixture 原文证据并支持无元数据回退', async () => {
  await withWork(async (dir) => {
    const glossary = loadGlossary(dir);
    const doc = glossary.getDoc('dfmea-003');
    const rawText = fs.readFileSync(path.join(dir, doc.path), 'utf8');
    const extractor = createExtractor('rule');
    assert.equal(extractor.available, true);
    assert.equal(extractor.mode, 'rule');
    const version = doc.versions[0];
    const out = extractor.extract({ doc, version, rawText, entities: [...glossary.entities.values()] });
    const torque = out.claims.find((c) => c.key === 'torque_nm');
    assert.equal(torque.entity, 'stabilizer-bushing');
    assert.equal(torque.value, 45);
    assert.equal(torque.scope, 'front');
    assert.equal(torque.evidence.match, 'exact');
    assert.match(torque.evidence.locator, /#L\d+$/);
    assert.ok(rawText.includes(torque.evidence.quote));
    const order = out.claims.find((c) => c.key === 'inspection_order');
    assert.ok(order.evidence.quote);
    assert.ok(rawText.includes(order.evidence.quote));
    assert.match(order.evidence.locator, /#L\d+$/);
    assert.ok(['exact', 'tokens'].includes(order.evidence.match));

    const coolantDoc = glossary.getDoc('coolant-spec-v2');
    const coolantText = fs.readFileSync(path.join(dir, coolantDoc.path), 'utf8');
    const coolantOut = extractor.extract({
      doc: coolantDoc, version: coolantDoc.versions[0], rawText: coolantText,
      entities: [...glossary.entities.values()],
    });
    const coolant = coolantOut.claims.find((c) => c.key === 'coolant_type');
    assert.equal(coolant.value, 'G13');
    assert.equal(coolant.evidence.match, 'exact');
    assert.ok(coolant.evidence.quote.includes('G13'));
  });

  const rule = createExtractor('rule');
  const plain = rule.extract({
    doc: { doc_id: 'note-1', mentions: ['coolant-spec'], attributes: [] },
    version: { version: 'v1.0', effective: '2026-01-01', status: 'active' },
    rawText: '# 备注\n\n生效日期：2026-01-01\n维护周期: 12 个月\n冷却液类型：G13\n',
    entities: [],
  });
  assert.deepEqual(plain.claims.map((c) => `${c.key}=${c.value}`), ['维护周期=12 个月', '冷却液类型=G13']);
  assert.equal(plain.claims[0].evidence.match, 'exact');
  assert.match(plain.claims[0].evidence.locator, /#L\d+$/);

  const noEntity = rule.extract({
    doc: { doc_id: 'note-2', mentions: [], attributes: [] },
    version: { version: 'v1.0', effective: '2026-01-01', status: 'active' },
    rawText: '# 空白文档\n\n没有实体信息。\n',
    entities: [],
  });
  assert.deepEqual(noEntity.claims, []);
  assert.ok(noEntity.warnings.length >= 1);
});

test('LLM 适配器：缺 key 不可用、可注入 fetch 解析严格 JSON', async () => {
  const missing = createExtractor('llm', { env: {} });
  assert.equal(missing.available, false);
  assert.match(missing.unavailableReason, /OPENAI_API_KEY/);
  assert.throws(() => createExtractor('bogus', { env: {} }), /未知抽取器/);

  let captured = null;
  const fakeFetch = async (url, options) => {
    captured = { url, options, body: JSON.parse(options.body) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              claims: [{
                entity: 'coolant-spec', key: 'coolant_type', value: 'G13', scope: 'all',
                quote: '冷却液规格升级为 G13', locator: '2.0 规格',
              }],
            }),
          },
        }],
      }),
    };
  };
  const llm = createExtractor('llm', {
    env: { OPENAI_API_KEY: 'test-key-value', OPENAI_BASE_URL: 'https://llm.example.test/v1/', WIKI_LLM_MODEL: 'test-model' },
    fetchImpl: fakeFetch,
  });
  assert.equal(llm.available, true);
  const out = await llm.extract({
    doc: { doc_id: 'coolant-spec-v2', title: '冷却液规格 2026' },
    version: { version: 'v2.0', effective: '2026-09-01', status: 'active' },
    rawText: '冷却液规格升级为 G13，冰点 -45°C。',
    entities: [{ id: 'coolant-spec', title: '冷却液规格', surface_forms: ['冷却液'] }],
  });
  assert.equal(captured.url, 'https://llm.example.test/v1/chat/completions');
  assert.equal(captured.body.model, 'test-model');
  assert.equal(captured.body.temperature, 0);
  assert.equal(captured.body.response_format.type, 'json_object');
  assert.match(captured.options.headers.authorization, /^Bearer /);
  assert.equal(out.claims.length, 1);
  assert.equal(out.claims[0].evidence.match, 'llm');
  assert.equal(out.claims[0].value, 'G13');

  const badJson = createExtractor('llm', {
    env: { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://llm.example.test/v1' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) }),
  });
  await assert.rejects(
    () => badJson.extract({ doc: { doc_id: 'd', title: 't' }, version: { version: 'v1.0' }, rawText: 'x', entities: [] }),
    /不是合法 JSON/,
  );

  const httpError = createExtractor('llm', {
    env: { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://llm.example.test/v1' },
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  await assert.rejects(
    () => httpError.extract({ doc: { doc_id: 'd', title: 't' }, version: { version: 'v1.0' }, rawText: 'x', entities: [] }),
    /HTTP 500/,
  );
});

test('planClaimOps 六类决策与三级优先级确定性', () => {
  const ev = { quote: '原文行', locator: '正文#L1', line: 1, match: 'exact' };
  const now = '2026-12-17T00:00:00.000Z';
  const today = '2026-12-17';
  const official = { doc_id: 'doc-a', authority: 'official', title: 'A' };
  const v1 = { version: 'v1.0', status: 'active', effective: '2026-01-01' };

  const addPlan = planClaimOps({
    claims: [], extracted: [{ entity: 'e1', key: 'k', value: 'A', scope: 'all', evidence: ev }],
    doc: official, version: v1, today, sourceHash: 'h1', extractor: 'rule', now,
  });
  assert.equal(addPlan.decisions[0].action, 'ADD');
  assert.equal(addPlan.claims.length, 1);
  assert.equal(addPlan.claims[0].state, 'active');
  const initialClaimId = addPlan.claims[0].claim_id;
  const initialDecisionId = addPlan.decisions[0].decision_id;

  const repeatPlan = planClaimOps({
    claims: [], extracted: [{ entity: 'e1', key: 'k', value: 'A', scope: 'all', evidence: ev }],
    doc: official, version: v1, today, sourceHash: 'h1', extractor: 'rule', now,
  });
  assert.equal(repeatPlan.claims[0].claim_id, initialClaimId);
  assert.equal(repeatPlan.decisions[0].decision_id, initialDecisionId);

  let claims = addPlan.claims;
  const decisions = [...addPlan.decisions];

  const noopPlan = planClaimOps({
    claims, extracted: [{ entity: 'e1', key: 'k', value: ' a ', scope: 'all', evidence: ev }],
    doc: { doc_id: 'doc-b', authority: 'official' },
    version: { version: 'v1.1', status: 'active', effective: '2026-02-01' },
    today, sourceHash: 'h2', now,
  });
  assert.equal(noopPlan.decisions[0].action, 'NOOP');
  assert.equal(noopPlan.claims.length, 1);
  assert.equal(noopPlan.claims[0].sources.length, 2);
  claims = noopPlan.claims;
  decisions.push(...noopPlan.decisions);

  const coexistPlan = planClaimOps({
    claims, extracted: [{ entity: 'e1', key: 'k', value: 'B', scope: 'front', evidence: ev }],
    doc: { doc_id: 'doc-c', authority: 'official' },
    version: { version: 'v1.2', status: 'active', effective: '2026-03-01' },
    today, sourceHash: 'h3', now,
  });
  assert.equal(coexistPlan.decisions[0].action, 'COEXIST');
  assert.equal(coexistPlan.claims.filter((c) => c.state === 'active').length, 2);
  claims = coexistPlan.claims;
  decisions.push(...coexistPlan.decisions);

  const updatePlan = planClaimOps({
    claims, extracted: [{ entity: 'e1', key: 'k', value: 'C', scope: 'all', evidence: ev }],
    doc: { doc_id: 'doc-d', authority: 'official' },
    version: { version: 'v2.0', status: 'active', effective: '2026-06-01' },
    today, sourceHash: 'h4', now,
  });
  assert.equal(updatePlan.decisions[0].action, 'UPDATE');
  const oldClaim = updatePlan.claims.find((c) => c.claim_id === initialClaimId);
  const newClaim = updatePlan.claims.find((c) => c.claim_id === updatePlan.decisions[0].claim_id);
  assert.equal(oldClaim.state, 'superseded');
  assert.equal(oldClaim.superseded_by, newClaim.claim_id);
  assert.equal(oldClaim.valid_to, today);
  assert.equal(oldClaim.value, 'A');
  assert.equal(newClaim.state, 'active');
  assert.equal(newClaim.supersedes, initialClaimId);
  assert.equal(newClaim.value, 'C');
  claims = updatePlan.claims;
  decisions.push(...updatePlan.decisions);

  const disputePlan = planClaimOps({
    claims, extracted: [{ entity: 'e1', key: 'k', value: 'D', scope: 'all', evidence: ev }],
    doc: { doc_id: 'doc-e', authority: 'internal' },
    version: { version: 'v9.0', status: 'active', effective: '2026-12-01' },
    today, sourceHash: 'h5', now,
  });
  assert.equal(disputePlan.decisions[0].action, 'DISPUTE');
  const disputed = disputePlan.claims.find((c) => c.claim_id === disputePlan.decisions[0].claim_id);
  const stillActive = disputePlan.claims.find((c) => c.claim_id === newClaim.claim_id);
  assert.equal(disputed.state, 'disputed');
  assert.deepEqual(disputed.disputed_with, [newClaim.claim_id]);
  assert.equal(stillActive.state, 'active');
  assert.ok(stillActive.disputed_by.includes(disputed.claim_id));
  assert.equal(stillActive.value, 'C');
  claims = disputePlan.claims;
  decisions.push(...disputePlan.decisions);

  const oldDocPlan = planClaimOps({
    claims, extracted: [{ entity: 'e2', key: 'legacy', value: 'X', scope: 'all', evidence: ev }],
    doc: { doc_id: 'doc-old', authority: 'official' },
    version: { version: 'v1.0', status: 'active', effective: '2025-01-01' },
    today, sourceHash: 'h6', now,
  });
  assert.equal(oldDocPlan.decisions[0].action, 'ADD');
  const invalidatePlan = planClaimOps({
    claims: oldDocPlan.claims,
    extracted: [],
    doc: { doc_id: 'doc-other', authority: 'official' },
    version: { version: 'v2.0', status: 'active', effective: '2026-12-01' },
    today, sourceHash: 'h7', now,
    glossary: {
      getVersion: (docId) => ({ status: docId === 'doc-old' ? 'superseded' : 'active' }),
    },
  });
  assert.equal(invalidatePlan.decisions.length, 1);
  assert.equal(invalidatePlan.decisions[0].action, 'INVALIDATE');
  const invalidated = invalidatePlan.claims.find((c) => c.entity === 'e2');
  assert.equal(invalidated.state, 'invalidated');
  assert.equal(invalidated.valid_to, today);
  decisions.push(...invalidatePlan.decisions);

  const actions = new Set(decisions.map((d) => d.action));
  assert.deepEqual(actions, new Set(['ADD', 'NOOP', 'COEXIST', 'UPDATE', 'DISPUTE', 'INVALIDATE']));
  const decisionIds = decisions.map((d) => d.decision_id);
  assert.equal(new Set(decisionIds).size, decisionIds.length);
  for (const decision of decisions) {
    for (const key of [
      'decision_id', 'at', 'doc_id', 'source_hash', 'extractor', 'action', 'logical_key',
      'claim_id', 'previous_claim_id', 'value', 'previous_value', 'reason', 'evidence',
    ]) {
      assert.ok(key in decision, `决策缺少字段 ${key}`);
    }
  }
});

test('单文档摄入：ADD、受管区块、人工正文保护与查询引用', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const pagePath = path.join(p.wiki, 'coolant-spec.md');
    const before = fs.readFileSync(pagePath, 'utf8');
    const headBefore = git.head(dir);

    const res = await ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17' });
    assert.equal(res.status, 'ingested');
    assert.equal(res.version, 'v2.0');
    assert.equal(res.extractor, 'rule');
    assert.equal(res.decisions.length, 1);
    assert.equal(res.decisions[0].action, 'ADD');
    assert.equal(res.decisions[0].logical_key, 'coolant-spec::coolant_type::all');
    assert.notEqual(git.head(dir), headBefore);

    const ledger = loadClaims(dir).claims;
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].state, 'active');
    assert.equal(ledger[0].value, 'G13');
    assert.equal(ledger[0].logical_key, logicalKey('coolant-spec', 'coolant_type', 'all'));
    assert.equal(ledger[0].sources[0].doc_id, 'coolant-spec-v2');
    assert.equal(ledger[0].sources[0].version, 'v2.0');
    assert.match(ledger[0].sources[0].quote_hash, /^sha256:[0-9a-f]{64}$/);
    assert.ok(ledger[0].sources[0].locator);

    const decisions = readDecisions(dir);
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].claim_id, ledger[0].claim_id);
    assert.equal(ledger[0].last_decision_id, decisions[0].decision_id);
    const ingestState = loadIngestState(dir);
    assert.equal(ingestState.docs['coolant-spec-v2'].sha256, res.source_hash);
    assert.deepEqual(ingestState.docs['coolant-spec-v2'].decision_ids, [decisions[0].decision_id]);

    const after = fs.readFileSync(pagePath, 'utf8');
    assert.ok(after.includes('## 事实清单（自动生成）'));
    assert.ok(after.includes('<!-- claims:begin -->'));
    assert.ok(after.includes('<!-- claims:end -->'));
    assert.ok(after.includes('G13'));
    assert.ok(after.includes('coolant-spec-v2@v2.0'));
    assert.equal(after.split('## 事实清单（自动生成）').length - 1, 1);
    const bodyOf = (text) => text.slice(text.indexOf('\n---\n', 3) + 5);
    assert.equal(
      bodyOf(after).split('## 事实清单（自动生成）')[0].trim(),
      bodyOf(before).split('## 变更记录')[0].trim(),
    );
    assert.equal(
      after.slice(after.indexOf('attributes:'), after.indexOf('conflicts:')),
      before.slice(before.indexOf('attributes:'), before.indexOf('conflicts:')),
    );
    assert.equal(
      after.slice(after.indexOf('sources:'), after.indexOf('attributes:')),
      before.slice(before.indexOf('sources:'), before.indexOf('attributes:')),
    );
    assert.ok(after.includes('- 2026-08-15 初始版本'));

    const batches = readBatches(dir);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].batch_id, res.batch_id);
    assert.equal(batches[0].kind, 'ingest');
    assert.deepEqual(batches[0].candidate_ids, []);
    assert.equal(batches[0].doc_id, 'coolant-spec-v2');
    assert.deepEqual(batches[0].decision_ids, [decisions[0].decision_id]);
    assert.ok(batches[0].changed_pages.includes('coolant-spec'));
    assert.equal(batches[0].commit, res.commit);
    assert.match(git.log(dir, 3)[0].subject, /^ingest\(coolant-spec-v2@v2\.0\)/);
    assert.ok(fs.readFileSync(p.log, 'utf8').includes('摄入 coolant-spec-v2@v2.0'));

    const store = loadStore(dir);
    const glossary = loadGlossary(dir);
    const q = query(store, glossary, buildSearchIndex(store), '冷却液用什么型号');
    assert.equal(q.coverage_gap, false);
    assert.equal(q.pages[0].id, 'coolant-spec');
    assert.ok(q.citations[0].claim_ids.includes(ledger[0].claim_id));
    assert.equal(q.claims.length, 1);
    assert.equal(q.claims[0].value, 'G13');
    assert.equal(q.claims[0].state, 'active');
    assert.equal(q.claims[0].sources[0].doc_id, 'coolant-spec-v2');

    const headAfter = git.head(dir);
    const second = await ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17' });
    assert.equal(second.status, 'skipped');
    assert.equal(second.reason, 'unchanged');
    assert.equal(git.head(dir), headAfter);
    assert.equal(loadClaims(dir).claims.length, 1);
    assert.equal(readDecisions(dir).length, 1);
  });
});

test('未使用账本时查询与评测结果保持向后兼容', async () => {
  await withWork(async (dir) => {
    const store = loadStore(dir);
    const glossary = loadGlossary(dir);
    const index = buildSearchIndex(store);
    const q = query(store, glossary, index, '冷却液用什么型号');
    assert.deepEqual(q.claims, []);
    assert.deepEqual(q.citations[0].claim_ids, []);
    assert.equal(q.coverage_gap, false);
    const empty = query(store, glossary, index, '');
    assert.deepEqual(empty.claims, []);
    const gap = query(store, glossary, index, '轮胎胎压报警怎么复位');
    if (gap.coverage_gap) assert.deepEqual(gap.claims, []);
  });
});

test('未来版本不参与抽取，废止文档跳过，路径越界被拒绝', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const res = await ingestDoc(dir, 'thermal-safety-002', { today: '2026-12-17' });
    assert.equal(res.status, 'ingested');
    assert.equal(res.version, 'v2.1');
    const claim = activeClaims(dir).find((c) => c.key === 'alarm_threshold_celsius');
    assert.equal(claim.value, 55);
    assert.equal(claim.sources[0].version, 'v2.1');

    const superseded = await ingestDoc(dir, 'coolant-spec-v1', { today: '2026-12-17' });
    assert.equal(superseded.status, 'skipped');
    assert.equal(superseded.reason, 'no_effective_active_version');

    const before = fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8');
    const idx = readJson(p.rawIndex);
    idx.docs.push({
      doc_id: 'evil-doc',
      title: '越界来源',
      authority: 'official',
      path: '../outside.md',
      versions: [{ version: 'v1.0', status: 'active', effective: '2026-01-01', superseded_by: null }],
      mentions: ['coolant-spec'],
      attributes: [{ entity: 'coolant-spec', key: 'coolant_type', value: 'G99', scope: 'all' }],
    });
    writeJson(p.rawIndex, idx);
    const headBefore = git.head(dir);
    await assert.rejects(() => ingestDoc(dir, 'evil-doc', { today: '2026-12-17' }), /路径非法/);
    assert.equal(git.head(dir), headBefore);
    assert.equal(fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8'), before);
    assert.equal(loadClaims(dir).claims.some((c) => c.value === 'G99'), false);
  });
});

test('确定性校验：伪造引文与未知实体被拒绝且不落账', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const headBefore = git.head(dir);
    const badExtractor = {
      name: 'llm',
      mode: 'llm',
      available: true,
      extract: async () => ({
        claims: [
          {
            entity: 'coolant-spec', key: 'coolant_type', value: 'G13', scope: 'all',
            evidence: { quote: '原文中不存在的伪造引文', locator: '2.0', line: null, match: 'llm' },
          },
          {
            entity: 'not-in-glossary', key: 'foo', value: 'bar', scope: 'all',
            evidence: { quote: '冷却液规格升级为 G13', locator: '2.0', line: null, match: 'llm' },
          },
        ],
        warnings: [],
      }),
    };
    const res = await ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17', extractor: badExtractor });
    assert.equal(res.status, 'rejected');
    assert.equal(res.rejected.length, 2);
    const errors = res.rejected.flatMap((r) => r.errors).join('；');
    assert.match(errors, /证据引文无法在原文定位/);
    assert.match(errors, /未知实体/);
    assert.equal(loadClaims(dir).claims.length, 0);
    assert.equal(readDecisions(dir).length, 0);
    assert.equal(readBatches(dir).length, 0);
    assert.equal(git.head(dir), headBefore);
    assert.equal(fs.existsSync(path.join(p.wiki, 'coolant-spec.md')), true);
  });
});

test('dry-run 只读：返回决策但不写文件不提交', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const headBefore = git.head(dir);
    const pageBefore = fs.readFileSync(path.join(p.wiki, 'stabilizer-bushing.md'), 'utf8');
    const claimsBefore = fs.readFileSync(p.claimsFile, 'utf8');
    const res = await ingestDoc(dir, 'dfmea-003', { today: '2026-12-17', dryRun: true });
    assert.equal(res.status, 'dry-run');
    assert.equal(res.dry_run, true);
    assert.equal(res.decisions.length, 2);
    assert.deepEqual(res.decisions.map((d) => d.action), ['ADD', 'ADD']);
    assert.equal(res.commit, null);
    assert.equal(git.head(dir), headBefore);
    assert.equal(fs.readFileSync(p.claimsFile, 'utf8'), claimsBefore);
    assert.equal(fs.readFileSync(p.decisions, 'utf8'), '');
    assert.equal(fs.readFileSync(path.join(p.wiki, 'stabilizer-bushing.md'), 'utf8'), pageBefore);
    assert.equal(readBatches(dir).length, 0);
  });
});

test('摄入批次可通过 rollbackBatch 回滚账本、页面与日志', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const claimsBefore = fs.readFileSync(p.claimsFile, 'utf8');
    const pageBefore = fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8');
    const logBefore = fs.readFileSync(p.log, 'utf8');
    const res = await ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17' });
    assert.equal(res.status, 'ingested');
    assert.equal(readBatches(dir).length, 1);
    const rolled = rollbackBatch(dir, res.batch_id, { reviewer: 'test', reason: '回滚摄入' });
    assert.ok(rolled.rolled_back);
    assert.equal(fs.readFileSync(p.claimsFile, 'utf8'), claimsBefore);
    assert.equal(fs.readFileSync(path.join(p.wiki, 'coolant-spec.md'), 'utf8'), pageBefore);
    assert.equal(loadClaims(dir).claims.length, 0);
    assert.equal(readDecisions(dir).length, 0);
    assert.equal(loadIngestState(dir).docs['coolant-spec-v2'], undefined);
    const logAfter = fs.readFileSync(p.log, 'utf8');
    assert.ok(!logAfter.includes('摄入 coolant-spec-v2@v2.0'));
    assert.ok(logAfter.length >= logBefore.length);
    const record = readBatches(dir)[0];
    assert.equal(record.batch_id, res.batch_id);
    assert.equal(record.rolled_back.commit, rolled.rolled_back.commit);
    const subjects = git.log(dir, 5).map((l) => l.subject);
    assert.match(subjects[0], /^revert\(/);
  });
});

test('UPDATE/DISPUTE 与受管区块人工正文保护', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const pagePath = path.join(p.wiki, 'stabilizer-bushing.md');
    const manualLine = '人工补充：前悬架扭矩需复检，本段不可被自动覆盖。';
    const original = fs.readFileSync(pagePath, 'utf8');
    fs.writeFileSync(pagePath, original.replace('## 变更记录', `${manualLine}\n\n## 变更记录`), 'utf8');

    const first = await ingestDoc(dir, 'dfmea-003', { today: '2026-12-17' });
    assert.equal(first.status, 'ingested');
    assert.equal(activeClaims(dir).filter((c) => c.entity === 'stabilizer-bushing').length, 1);

    const idx = readJson(p.rawIndex);
    const doc = idx.docs.find((d) => d.doc_id === 'dfmea-003');
    doc.versions = [{ version: 'v3.1', status: 'active', effective: '2026-12-01', superseded_by: null }];
    doc.attributes.find((a) => a.key === 'torque_nm').value = 50;
    writeJson(p.rawIndex, idx);
    const rawFile = path.join(dir, doc.path);
    const rawText = fs.readFileSync(rawFile, 'utf8').replace('标准扭矩 45 N·m', '标准扭矩 50 N·m');
    fs.writeFileSync(rawFile, rawText, 'utf8');

    const second = await ingestDoc(dir, 'dfmea-003', { today: '2026-12-17' });
    assert.equal(second.status, 'ingested');
    const decisionMap = Object.fromEntries(second.decisions.map((d) => [d.logical_key, d.action]));
    assert.equal(decisionMap['stabilizer-bushing::torque_nm::front'], 'UPDATE');
    assert.equal(decisionMap['chassis-noise-troubleshooting::inspection_order::all'], 'NOOP');

    const torqueClaims = loadClaims(dir).claims.filter((c) => c.logical_key === 'stabilizer-bushing::torque_nm::front');
    const oldTorque = torqueClaims.find((c) => c.value === 45);
    const newTorque = torqueClaims.find((c) => c.value === 50);
    assert.equal(oldTorque.state, 'superseded');
    assert.equal(oldTorque.superseded_by, newTorque.claim_id);
    assert.equal(newTorque.state, 'active');
    assert.equal(newTorque.supersedes, oldTorque.claim_id);

    let pageText = fs.readFileSync(pagePath, 'utf8');
    assert.equal(pageText.split(manualLine).length - 1, 1);
    assert.equal(pageText.split('## 事实清单（自动生成）').length - 1, 1);
    assert.equal(pageText.split('<!-- claims:begin -->').length - 1, 1);
    assert.equal(pageText.split('<!-- claims:end -->').length - 1, 1);
    assert.ok(pageText.includes('`torque_nm`（scope: front）：50'));
    assert.ok(!pageText.includes('`torque_nm`（scope: front）：45'));

    const idx2 = readJson(p.rawIndex);
    idx2.docs.push({
      doc_id: 'bench-torque-900',
      title: '台架扭矩补充记录',
      authority: 'internal',
      path: 'raw/docs/bench-torque-900.md',
      versions: [{ version: 'v1.0', status: 'active', effective: '2026-12-10', superseded_by: null }],
      mentions: ['stabilizer-bushing'],
      attributes: [{ entity: 'stabilizer-bushing', key: 'torque_nm', value: 40, scope: 'front' }],
    });
    writeJson(p.rawIndex, idx2);
    fs.writeFileSync(
      path.join(dir, 'raw/docs/bench-torque-900.md'),
      '# 台架扭矩补充记录\n\n前悬架稳定杆衬套复测扭矩 40 N·m。\n',
      'utf8',
    );
    const third = await ingestDoc(dir, 'bench-torque-900', { today: '2026-12-17' });
    assert.equal(third.status, 'ingested');
    assert.equal(third.decisions[0].action, 'DISPUTE');
    const afterDispute = loadClaims(dir).claims.filter((c) => c.logical_key === 'stabilizer-bushing::torque_nm::front');
    const disputed = afterDispute.find((c) => c.state === 'disputed');
    const active = afterDispute.find((c) => c.state === 'active');
    assert.equal(disputed.value, 40);
    assert.deepEqual(disputed.disputed_with, [newTorque.claim_id]);
    assert.equal(active.value, 50);
    assert.ok(active.disputed_by.includes(disputed.claim_id));
    pageText = fs.readFileSync(pagePath, 'utf8');
    assert.ok(pageText.includes('[disputed]'));
    assert.ok(pageText.includes('40'));
    assert.ok(pageText.includes('冲突'));
    assert.equal(pageText.split(manualLine).length - 1, 1);
    assert.equal(pageText.split('## 事实清单（自动生成）').length - 1, 1);
  });
});

test('来源废止触发 INVALIDATE 并从受管区块移除', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const idx = readJson(p.rawIndex);
    idx.docs.push({
      doc_id: 'temp-policy',
      title: '临时策略',
      authority: 'official',
      path: 'raw/docs/temp-policy.md',
      versions: [{ version: 'v1.0', status: 'active', effective: '2026-01-01', superseded_by: null }],
      mentions: ['wheel-alignment'],
      attributes: [{ entity: 'wheel-alignment', key: 'demo_threshold', value: 'A', scope: 'all' }],
    });
    writeJson(p.rawIndex, idx);
    fs.writeFileSync(path.join(dir, 'raw/docs/temp-policy.md'), '# 临时策略\n\ndemo_threshold: A\n', 'utf8');
    const first = await ingestDoc(dir, 'temp-policy', { today: '2026-12-17' });
    assert.equal(first.decisions[0].action, 'ADD');
    const pagePath = path.join(p.wiki, 'wheel-alignment.md');
    assert.ok(fs.readFileSync(pagePath, 'utf8').includes('`demo_threshold`'));

    const nextIdx = readJson(p.rawIndex);
    nextIdx.docs.find((d) => d.doc_id === 'temp-policy').versions = [{
      version: 'v1.0', status: 'superseded', effective: '2026-01-01', superseded_by: 'other-policy/v2.0',
    }];
    nextIdx.docs.push({
      doc_id: 'other-policy',
      title: '替代策略',
      authority: 'official',
      path: 'raw/docs/other-policy.md',
      versions: [{ version: 'v2.0', status: 'active', effective: '2026-12-01', superseded_by: null }],
      mentions: ['wheel-alignment'],
      attributes: [{ entity: 'wheel-alignment', key: 'new_threshold', value: 'B', scope: 'all' }],
    });
    writeJson(p.rawIndex, nextIdx);
    fs.writeFileSync(path.join(dir, 'raw/docs/other-policy.md'), '# 替代策略\n\nnew_threshold: B\n', 'utf8');

    const second = await ingestDoc(dir, 'other-policy', { today: '2026-12-17' });
    assert.equal(second.status, 'ingested');
    const actions = second.decisions.map((d) => d.action);
    assert.ok(actions.includes('ADD'));
    assert.ok(actions.includes('INVALIDATE'));
    const ledger = loadClaims(dir).claims;
    const oldClaim = ledger.find((c) => c.key === 'demo_threshold');
    const newClaim = ledger.find((c) => c.key === 'new_threshold');
    assert.equal(oldClaim.state, 'invalidated');
    assert.equal(oldClaim.valid_to, '2026-12-17');
    assert.equal(newClaim.state, 'active');
    assert.equal(newClaim.value, 'B');

    const pageText = fs.readFileSync(pagePath, 'utf8');
    assert.ok(!pageText.includes('`demo_threshold`'));
    assert.ok(pageText.includes('`new_threshold`'));
    assert.ok(pageText.includes('B'));
  });
});

test('缺页实体自动生成 draft 页面并进入索引与检索', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const glossaryData = readJson(p.glossary);
    glossaryData.entities.push({
      id: 'tpms-sensor',
      title: '胎压传感器',
      type: 'entity',
      surface_forms: ['胎压传感器'],
      summary: '监测轮胎压力与温度的传感器',
    });
    writeJson(p.glossary, glossaryData);
    const idx = readJson(p.rawIndex);
    idx.docs.push({
      doc_id: 'tpms-note-001',
      title: '胎压传感器说明',
      authority: 'internal',
      path: 'raw/docs/tpms-note-001.md',
      versions: [{ version: 'v1.0', status: 'active', effective: '2026-12-01', superseded_by: null }],
      mentions: ['tpms-sensor'],
      attributes: [{ entity: 'tpms-sensor', key: 'wake_interval_min', value: 30, scope: 'all' }],
    });
    writeJson(p.rawIndex, idx);
    fs.writeFileSync(path.join(dir, 'raw/docs/tpms-note-001.md'), '# 胎压传感器说明\n\n胎压传感器唤醒间隔: 30 分钟。\n', 'utf8');

    const res = await ingestDoc(dir, 'tpms-note-001', { today: '2026-12-17' });
    assert.equal(res.status, 'ingested');
    assert.equal(res.decisions[0].action, 'ADD');
    assert.ok(res.changed_pages.includes('tpms-sensor'));

    const store = loadStore(dir);
    const page = store.get('tpms-sensor');
    assert.ok(page);
    assert.equal(page.status, 'draft');
    assert.equal(page.title, '胎压传感器');
    assert.equal(page.type, 'entity');
    assert.deepEqual(validatePage(page), []);
    assert.equal(store.warnings.length, 0);
    assert.ok(page.body.includes('## 事实清单（自动生成）'));
    assert.ok(page.body.includes('wake_interval_min'));
    assert.ok(page.body.includes('30'));
    assert.ok(page.body.includes('## 核心结论'));
    assert.ok(page.body.includes('## 证据与适用条件'));
    assert.ok(page.body.includes('## 变更记录'));
    assert.ok(fs.readFileSync(p.indexPath, 'utf8').includes('[[tpms-sensor]]'));

    const q = query(store, loadGlossary(dir), buildSearchIndex(store), '胎压传感器唤醒间隔');
    assert.ok(q.pages.some((item) => item.id === 'tpms-sensor'));
  });
});

test('LLM 缺失密钥时 ingest 明确报错且不写文件', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const headBefore = git.head(dir);
    const claimsBefore = fs.readFileSync(p.claimsFile, 'utf8');
    await assert.rejects(
      () => ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17', extractor: 'llm', env: {} }),
      /LLM 适配器不可用/,
    );
    assert.equal(git.head(dir), headBefore);
    assert.equal(fs.readFileSync(p.claimsFile, 'utf8'), claimsBefore);
    assert.equal(readBatches(dir).length, 0);
  });
});

test('ingestAll 按来源顺序摄入并跳过废止/无属性文档', async () => {
  await withWork(async (dir) => {
    const out = await ingestAll(dir, { today: '2026-12-17' });
    assert.equal(out.summary.total, 14);
    assert.equal(out.summary.ingested, 10);
    assert.equal(out.summary.skipped, 4);
    const coolant = out.results.find((r) => r.doc_id === 'coolant-spec-v2');
    assert.equal(coolant.status, 'ingested');
    const skippedDoc = out.results.find((r) => r.doc_id === 'coolant-spec-v1');
    assert.equal(skippedDoc.reason, 'no_effective_active_version');
    assert.equal(loadIngestState(dir).docs['coolant-spec-v2'].status, 'ingested');
    assert.equal(readBatches(dir).length, 10);
    const again = await ingestAll(dir, { today: '2026-12-17' });
    assert.equal(again.summary.ingested, 0);
    assert.equal(again.results.filter((r) => r.status === 'skipped' && r.reason === 'unchanged').length, 10);
  });
});

test('ingest CLI：参数校验、dry-run、--all 与 LLM 缺配置错误', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const missingArgs = spawnSync(process.execPath, ['src/commands/ingest.mjs', '--work', dir], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.notEqual(missingArgs.status, 0);
    assert.match(missingArgs.stderr, /用法|必须/);

    const bothArgs = spawnSync(process.execPath, ['src/commands/ingest.mjs', '--work', dir, '--doc', 'coolant-spec-v2', '--all'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.notEqual(bothArgs.status, 0);

    const unknownDoc = spawnSync(process.execPath, ['src/commands/ingest.mjs', '--work', dir, '--doc', 'no-such-doc'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.notEqual(unknownDoc.status, 0);
    assert.match(unknownDoc.stderr, /来源不存在/);

    const dry = spawnSync(process.execPath, ['src/commands/ingest.mjs', '--work', dir, '--doc', 'dfmea-003', '--dry-run'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry-run/);
    assert.match(dry.stdout, /ADD/);
    assert.equal(loadClaims(dir).claims.length, 0);

    const env = { ...process.env };
    delete env.OPENAI_API_KEY;
    const llmNoKey = spawnSync(
      process.execPath,
      ['src/commands/ingest.mjs', '--work', dir, '--doc', 'dfmea-003', '--extractor', 'llm'],
      { cwd: REPO_ROOT, encoding: 'utf8', env },
    );
    assert.notEqual(llmNoKey.status, 0);
    assert.match(llmNoKey.stderr, /LLM 适配器不可用/);
    assert.equal(loadClaims(dir).claims.length, 0);

    const all = spawnSync(process.execPath, ['src/commands/ingest.mjs', '--work', dir, '--all'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(all.status, 0, all.stderr);
    assert.match(all.stdout, /汇总/);
    assert.ok(loadClaims(dir).claims.length >= 10);
    assert.ok(fs.readFileSync(p.batches ? path.join(p.batches, fs.readdirSync(p.batches)[0]) : '', 'utf8').includes('"ingest"'));
  });
});
