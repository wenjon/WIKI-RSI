import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, workPaths, readJson, writeJson, readEvents } from '../src/lib/state.mjs';
import { loadStore } from '../src/lib/store.mjs';
import { loadGlossary } from '../src/lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../src/lib/query.mjs';
import { loadQueries } from '../src/lib/metrics.mjs';
import { detectAll } from '../src/lib/detectors.mjs';
import { loadClaims } from '../src/lib/claims.mjs';
import { ingestAll } from '../src/lib/ingest.mjs';
import { rollbackBatch, readBatches } from '../src/lib/pageops.mjs';
import * as git from '../src/lib/git.mjs';
import {
  buildStructureViews, getStructureStatus, verifyStructureViews, readStructureView,
  STRUCTURE_VERSION, MANAGED_BEGIN, MANAGED_END,
} from '../src/lib/structure.mjs';

const REPO_ROOT = path.resolve('.');

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-structure-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function wikiPageSnapshot(dir) {
  const wikiDir = path.join(dir, 'wiki');
  const snapshot = new Map();
  for (const name of fs.readdirSync(wikiDir).filter((file) => file.endsWith('.md') && file !== 'log.md').sort()) {
    snapshot.set(name, fs.readFileSync(path.join(wikiDir, name), 'utf8'));
  }
  return snapshot;
}

function evalBaseline(dir) {
  const store = loadStore(dir);
  const glossary = loadGlossary(dir);
  const index = buildSearchIndex(store);
  const queryEval = evaluateQueries(store, glossary, index, loadQueries(dir));
  const gaps = detectAll(store, glossary, queryEval);
  return {
    pageIds: store.contentPages.map((page) => page.id).sort(),
    queryTotals: queryEval.totals,
    queryResults: queryEval.results,
    gapIds: gaps.map((gap) => gap.gap_id).sort(),
  };
}

test('空账本工作区可确定性构建结构视图，受管边界完整且不改变页面与查询评测', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const beforePages = wikiPageSnapshot(dir);
    const beforeEval = evalBaseline(dir);
    const beforeHead = git.head(dir);

    const result = buildStructureViews(dir, { reviewer: 'structure-test', now: '2026-12-17T00:00:00.000Z' });
    assert.equal(result.changed, true);
    assert.equal(result.status, 'built');
    assert.match(result.view_id, /^view-[0-9a-f]{12}$/);
    assert.match(result.source_digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(result.manifest.structure_version, STRUCTURE_VERSION);
    assert.equal(result.manifest.generated_at, '2026-12-17T00:00:00.000Z');
    assert.equal(result.manifest.inputs.pages, 14);
    assert.equal(result.manifest.inputs.claims, 0);
    assert.equal(result.manifest.inputs.domains, 3);
    assert.equal(result.manifest.inputs.communities >= 2, true);
    assert.deepEqual(result.manifest.inputs.claim_states, { active: 0, disputed: 0, invalidated: 0, superseded: 0 });
    assert.equal(result.manifest.policy_id, readJson(p.policyActiveFile).policy_id);
    assert.equal(result.manifest.files.some((file) => file.path === 'overview.md' && file.kind === 'overview'), true);
    assert.equal(result.manifest.files.some((file) => file.path === 'synthesis.md' && file.kind === 'synthesis'), true);
    assert.equal(result.manifest.files.some((file) => file.path === 'communities.md' && file.kind === 'communities'), true);
    for (const domain of ['热管理', '电子电气', '底盘']) {
      assert.equal(result.manifest.files.some((file) => file.kind === 'domain' && file.domain === domain), true);
    }
    assert.equal(fs.existsSync(p.viewsManifest), true);
    assert.equal(fs.existsSync(path.join(p.viewsDir, 'overview.md')), true);
    assert.equal(fs.existsSync(path.join(p.viewsDir, 'synthesis.md')), true);
    assert.equal(fs.existsSync(path.join(p.viewsDir, 'communities.md')), true);

    for (const file of result.manifest.files) {
      const content = readStructureView(dir, file.path);
      assert.equal(content.startsWith(MANAGED_BEGIN), true, `${file.path} 缺少受管起始标记`);
      assert.equal(content.trimEnd().endsWith(MANAGED_END), true, `${file.path} 缺少受管结束标记`);
      assert.equal(content.split(MANAGED_BEGIN).length - 1, 1, `${file.path} 受管起始标记应唯一`);
      assert.equal(content.split(MANAGED_END).length - 1, 1, `${file.path} 受管结束标记应唯一`);
      assert.match(content, /^<!-- structure:managed:begin[^\n]*-->\n# /);
    }
    const overview = readStructureView(dir, 'overview.md');
    assert.match(overview, /Claim 账本: 共 0/);
    assert.match(overview, /\[热管理\]\(domains\/热管理\.md\)/);
    const synthesis = readStructureView(dir, 'synthesis.md');
    assert.match(synthesis, /账本为空/);
    assert.match(synthesis, /不新增、不修改任何事实/);

    assert.notEqual(git.head(dir), beforeHead);
    assert.match(git.log(dir, 1)[0].subject, /^structure\(view-/);
    const batches = readBatches(dir);
    const structureBatch = batches.find((batch) => batch.kind === 'structure');
    assert.ok(structureBatch);
    assert.equal(structureBatch.batch_id, result.batch.batch_id);
    assert.equal(structureBatch.view_id, result.view_id);
    assert.equal(structureBatch.source_digest, result.source_digest);
    assert.equal(structureBatch.commit, result.commit);
    assert.deepEqual(structureBatch.candidate_ids, []);
    assert.deepEqual(structureBatch.changed_pages, []);
    assert.equal(structureBatch.files.length, result.manifest.files.length);
    assert.ok(readEvents(dir).some((event) => event.type === 'structure_build' && event.view_id === result.view_id));
    assert.match(fs.readFileSync(p.log, 'utf8'), /结构视图 view-.*构建/);

    const status = getStructureStatus(dir);
    assert.equal(status.exists, true);
    assert.equal(status.view_id, result.view_id);
    assert.equal(status.fresh, true);
    assert.equal(status.verify.ok, true);
    assert.equal(status.inputs.pages, 14);
    const verification = verifyStructureViews(dir);
    assert.equal(verification.ok, true);
    assert.equal(verification.fresh, true);
    assert.deepEqual(verification.problems, []);

    assert.deepEqual(wikiPageSnapshot(dir), beforePages, '结构构建不应改写或新增 wiki 页面文件');
    const afterStore = loadStore(dir);
    assert.equal(afterStore.contentPages.length, 14, '结构视图不得被 loadStore 当作 wiki 页面');
    const afterEval = evalBaseline(dir);
    assert.deepEqual(afterEval.pageIds, beforeEval.pageIds);
    assert.deepEqual(afterEval.queryTotals, beforeEval.queryTotals);
    assert.deepEqual(afterEval.queryResults, beforeEval.queryResults);
    assert.deepEqual(afterEval.gapIds, beforeEval.gapIds);
  });
});

test('摄入后结构视图展示 Claim、领域、争议与失效状态，幂等重建不重复提交', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    await ingestAll(dir);
    const ingested = loadClaims(dir);
    assert.ok(ingested.claims.length >= 10, '摄入后 Claim 账本应有内容');
    const coolant = ingested.claims.find((claim) => claim.entity === 'coolant-spec' && claim.key === 'coolant_type' && claim.state === 'active');
    assert.ok(coolant);
    assert.equal(String(coolant.value).includes('G13'), true);

    const now = '2026-12-17T01:02:03.000Z';
    const disputed = {
      claim_id: 'claim-test-disputed',
      logical_key: 'coolantspec::coolanttype::all',
      entity: 'coolant-spec',
      key: 'coolant_type',
      value: 'G12++',
      scope: 'all',
      state: 'disputed',
      authority: 'internal',
      valid_from: '2025-12-01',
      valid_to: null,
      sources: [{ doc_id: 'coolant-spec-v1', version: 'v1.0', effective: '2025-12-01', locator: '2.0 规格', quote: '整车冷却液使用 G12++ 规格', quote_hash: 'sha256:test-disputed' }],
      supersedes: null,
      superseded_by: null,
      disputed_with: [coolant.claim_id],
      disputed_by: [],
      created_at: now,
      updated_at: now,
      last_decision_id: null,
    };
    const invalidated = {
      claim_id: 'claim-test-invalidated',
      logical_key: 'otapolicy::rollbackwindow::all',
      entity: 'ota-update-policy',
      key: 'rollback_window_min',
      value: '10',
      scope: 'all',
      state: 'invalidated',
      authority: 'internal',
      valid_from: '2025-01-01',
      valid_to: '2026-01-01',
      sources: [{ doc_id: 'ota-policy-007', version: 'v1.0', effective: '2025-01-01', locator: '3.1 回滚', quote: '回滚窗口 10 分钟', quote_hash: 'sha256:test-invalidated' }],
      supersedes: null,
      superseded_by: null,
      disputed_with: [],
      disputed_by: [],
      created_at: now,
      updated_at: now,
      last_decision_id: null,
    };
    const claims = [...ingested.claims, disputed, invalidated];
    writeJson(p.claimsFile, { version: 1, updated_at: now, claims });

    const result = buildStructureViews(dir, { reviewer: 'structure-test' });
    assert.equal(result.changed, true);
    assert.equal(result.manifest.inputs.claims, claims.length);
    assert.equal(result.manifest.inputs.claim_states.disputed, 1);
    assert.equal(result.manifest.inputs.claim_states.invalidated, 1);
    assert.equal(result.manifest.inputs.claim_states.active >= 10, true);
    assert.equal(result.manifest.generated_from.claim_ids.includes('claim-test-disputed'), true);
    assert.equal(result.manifest.generated_from.claim_ids.includes('claim-test-invalidated'), true);

    const overview = readStructureView(dir, 'overview.md');
    assert.match(overview, new RegExp(`Claim 账本: 共 ${claims.length}`));
    assert.match(overview, /disputed 1/);
    assert.match(overview, /invalidated 1/);

    const synthesis = readStructureView(dir, 'synthesis.md');
    assert.match(synthesis, /冷却液规格（coolant-spec）/);
    assert.match(synthesis, /coolant_type.*G13/);
    assert.match(synthesis, /\[disputed\] coolant_type.*G12\+\+/);
    assert.match(synthesis, /状态说明: 争议中/);
    assert.match(synthesis, /\[invalidated\] rollback_window_min = 10/);
    assert.match(synthesis, /状态说明: 已失效/);
    assert.match(synthesis, /coolant-spec-v2/);

    const domain = readStructureView(dir, 'domains/热管理.md');
    assert.match(domain, /冷却液规格/);
    assert.match(domain, /coolant_type.*G13/);
    assert.match(domain, /\[disputed\] coolant-spec\.coolant_type.*G12\+\+/);

    const communities = readStructureView(dir, 'communities.md');
    assert.match(communities, /## community-01/);
    assert.match(communities, /聚类规则/);

    const headBefore = git.head(dir);
    const batchCountBefore = readBatches(dir).filter((batch) => batch.kind === 'structure').length;
    const generatedAt = result.manifest.generated_at;
    const second = buildStructureViews(dir, { reviewer: 'structure-test' });
    assert.equal(second.changed, false);
    assert.equal(second.status, 'unchanged');
    assert.equal(second.view_id, result.view_id);
    assert.equal(second.source_digest, result.source_digest);
    assert.equal(second.commit, null);
    assert.equal(second.batch, null);
    assert.equal(second.manifest.generated_at, generatedAt);
    assert.equal(git.head(dir), headBefore, '幂等重建不应产生新提交');
    assert.equal(readBatches(dir).filter((batch) => batch.kind === 'structure').length, batchCountBefore);

    fs.appendFileSync(path.join(p.viewsDir, 'synthesis.md'), '\n手工篡改\n', 'utf8');
    const tampered = verifyStructureViews(dir);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.fresh, true);
    assert.ok(tampered.problems.some((problem) => problem.path === 'synthesis.md' && /校验和不匹配/.test(problem.reason)));
    const repaired = buildStructureViews(dir, { reviewer: 'structure-test' });
    assert.equal(repaired.changed, true);
    assert.equal(verifyStructureViews(dir).ok, true);
    assert.equal(readStructureView(dir, 'synthesis.md').includes('手工篡改'), false);
  });
});

test('结构视图批次可通过现有回滚机制撤销并恢复上一版视图', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const first = buildStructureViews(dir, { reviewer: 'structure-test', now: '2026-12-17T00:00:00.000Z' });
    assert.equal(first.changed, true);
    assert.ok(first.batch);

    const claimsData = loadClaims(dir);
    const nextClaims = [...claimsData.claims, {
      claim_id: 'claim-rollback-demo',
      logical_key: 'wheelalignment::toe::all',
      entity: 'wheel-alignment',
      key: 'front_toe',
      value: '0.10°',
      scope: 'all',
      state: 'active',
      authority: 'internal',
      valid_from: '2026-12-01',
      valid_to: null,
      sources: [{ doc_id: 'chassis-ride-004', version: 'v2.0', effective: '2026-12-01', locator: '4.1 定位', quote: '前束角 0.10°', quote_hash: 'sha256:test-rollback' }],
      supersedes: null,
      superseded_by: null,
      disputed_with: [],
      disputed_by: [],
      created_at: '2026-12-17T00:00:00.000Z',
      updated_at: '2026-12-17T00:00:00.000Z',
      last_decision_id: null,
    }];
    writeJson(p.claimsFile, { version: 1, updated_at: '2026-12-17T00:00:00.000Z', claims: nextClaims });
    const second = buildStructureViews(dir, { reviewer: 'structure-test', now: '2026-12-17T00:10:00.000Z' });
    assert.equal(second.changed, true);
    assert.equal(readStructureView(dir, 'synthesis.md').includes('claim-rollback-demo'), true);

    const rolledSecond = rollbackBatch(dir, second.batch.batch_id, { reviewer: 'structure-test', reason: '回滚结构重建' });
    assert.ok(rolledSecond.rolled_back.commit);
    assert.equal(getStructureStatus(dir).view_id, first.view_id);
    assert.equal(readStructureView(dir, 'synthesis.md').includes('claim-rollback-demo'), false);
    assert.equal(verifyStructureViews(dir).ok, true);
    let gitStatus = spawnSync('git', ['status', '--short', '--', 'wiki/log.md'], { cwd: dir, encoding: 'utf8' });
    assert.equal(gitStatus.stdout.trim(), '', '结构回滚后 wiki/log.md 不应留下未提交状态');

    const rolledFirst = rollbackBatch(dir, first.batch.batch_id, { reviewer: 'structure-test', reason: '回滚首次结构构建' });
    assert.ok(rolledFirst.rolled_back.commit);
    assert.equal(getStructureStatus(dir).exists, false);
    assert.equal(fs.existsSync(path.join(p.viewsDir, 'overview.md')), false);
    assert.equal(fs.existsSync(p.viewsManifest), false);
    assert.equal(loadStore(dir).contentPages.length, 14);
    gitStatus = spawnSync('git', ['status', '--short', '--', 'wiki/log.md'], { cwd: dir, encoding: 'utf8' });
    assert.equal(gitStatus.stdout.trim(), '');
  });
});

test('结构 CLI：build/status/verify、默认构建与篡改检测', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const before = spawnSync(process.execPath, ['src/commands/structure.mjs', 'status', '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(before.status, 0, before.stderr);
    const beforeJson = JSON.parse(before.stdout);
    assert.equal(beforeJson.exists, false);

    const build = spawnSync(process.execPath, ['src/commands/structure.mjs', '--work', dir, 'build', '--json', '--reviewer', 'cli-test'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(build.status, 0, build.stderr);
    const buildJson = JSON.parse(build.stdout);
    assert.equal(buildJson.changed, true);
    assert.equal(buildJson.batch.kind, 'structure');
    assert.equal(buildJson.batch.reviewer, 'cli-test');

    const again = spawnSync(process.execPath, ['src/commands/structure.mjs', 'build', '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).changed, false);

    const status = spawnSync(process.execPath, ['src/commands/structure.mjs', 'status', '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(statusJson.exists, true);
    assert.equal(statusJson.fresh, true);
    assert.equal(statusJson.verify.ok, true);
    assert.equal(statusJson.inputs.pages, 14);

    const verify = spawnSync(process.execPath, ['src/commands/structure.mjs', 'verify', '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(JSON.parse(verify.stdout).ok, true);

    fs.appendFileSync(path.join(p.viewsDir, 'overview.md'), '\n篡改内容\n', 'utf8');
    const badVerify = spawnSync(process.execPath, ['src/commands/structure.mjs', 'verify', '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.notEqual(badVerify.status, 0);
    const badJson = JSON.parse(badVerify.stdout);
    assert.equal(badJson.ok, false);
    assert.ok(badJson.problems.some((problem) => problem.path === 'overview.md'));

    const repair = spawnSync(process.execPath, ['src/commands/structure.mjs', '--work', dir, '--json'], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(repair.status, 0, repair.stderr);
    assert.equal(JSON.parse(repair.stdout).changed, true);
    assert.equal(verifyStructureViews(dir).ok, true);

    const unknown = spawnSync(process.execPath, ['src/commands/structure.mjs', 'unknown', '--work', dir], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /未知子命令/);
  });
});
