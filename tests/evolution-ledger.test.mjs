import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ensureWork, workPaths } from '../src/lib/state.mjs';
import {
  EVENT_TYPES,
  NONDETERMINISTIC_FIELDS,
  appendLedgerEvent,
  beginApply,
  canonicalStringify,
  checkA3,
  confirmApply,
  ensureEvolutionConfig,
  evolutionMode,
  evolutionStatus,
  failApply,
  grantA3,
  hashEvent,
  materializeRecords,
  readBatchStatus,
  readEvolutionConfig,
  readGrants,
  readLedger,
  readManifest,
  rebuildManifest,
  reconcileLedger,
  replayFromLedger,
  revokeA3,
  upsertManifestEntry,
  verifyLedger,
  writeManifest,
} from '../src/lib/evolution-ledger.mjs';

const roots = new Set();

function makeWorkDir(prefix = 'wiki-rsi-evo-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.add(base);
  const workDir = path.join(base, 'work');
  ensureWork(workDir);
  return { base, workDir };
}

after(() => {
  for (const base of roots) fs.rmSync(base, { recursive: true, force: true });
});

function append(workDir, overrides = {}, options = {}) {
  const event = {
    evolution_id: overrides.evolution_id ?? 'evo-test-1',
    event: overrides.event ?? 'evolution_opened',
    space_id: overrides.space_id ?? 'root',
    ...overrides,
  };
  return appendLedgerEvent(workDir, event, { owner: 'test-writer', ...options });
}

function writeBatch(workDir, batchId, overrides = {}) {
  const p = workPaths(workDir);
  fs.writeFileSync(
    path.join(p.batches, `${batchId}.json`),
    `${JSON.stringify({ batch_id: batchId, commit: 'abc1234', rolled_back: null, ...overrides }, null, 2)}\n`,
    'utf8',
  );
}

function rewriteLedger(workDir, events) {
  fs.writeFileSync(workPaths(workDir).evolutionLedger, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
}

const fixedSnapshotEvent = {
  event_id: 'evt-fixed-0001',
  seq: 7,
  evolution_id: 'evo-fixture-1',
  event: 'applied',
  space_id: 'thermal',
  object: { kind: 'meta_l1_rule', id: 'meta-alias-max-len', from_version: 'v1', to_version: 'v2', digest: 'sha256:aaaa' },
  trigger: { type: 'review_feedback', refs: ['fb-1'] },
  candidate: { generator: 'deterministic_miner', risk: 'low', schema: 'l1_rule' },
  experiment: { protocol: 'offline_holdout', result: 'pass', n: 120 },
  decision: { mode: 'human', actor: 'owner', result: 'accept' },
  apply: { batch_id: 'batch-1', commit: null, rollback_ref: 'batch-1:0' },
  at: '2026-12-23T02:00:00.000Z',
  prev_hash: null,
};

test('1. canonicalStringify：键序、数组保序、null 显式、时间归一与固定哈希快照', () => {
  assert.equal(canonicalStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalStringify({ list: [3, 1, 2] }), '{"list":[3,1,2]}');
  assert.equal(canonicalStringify({ a: null }), '{"a":null}');
  assert.equal(canonicalStringify(null), 'null');
  assert.equal(canonicalStringify({ at: '2026-12-23T10:00:00+08:00' }), '{"at":"2026-12-23T02:00:00.000Z"}');
  assert.equal(canonicalStringify({ at: '2026-12-23T10:00:00Z', n: 120, ok: true }), '{"at":"2026-12-23T10:00:00.000Z","n":120,"ok":true}');
  // 非时间键上的同形字符串不应被归一
  assert.equal(canonicalStringify({ note: '2026-12-23T10:00:00+08:00' }), '{"note":"2026-12-23T10:00:00+08:00"}');

  // 同一瞬间的不同时区写法得到同一 event_hash
  const baseEvent = { evolution_id: 'evo-tz', event: 'applied', apply: { batch_id: 'b-1', commit: null, rollback_ref: 'b-1:0' } };
  assert.equal(
    hashEvent({ ...baseEvent, at: '2026-12-23T02:00:00.000Z' }),
    hashEvent({ ...baseEvent, at: '2026-12-23T10:00:00+08:00' }),
  );

  // 硬编码快照（防止 canonical 规则漂移）
  assert.equal(
    hashEvent(fixedSnapshotEvent),
    'sha256:9e490e08a86a4567f684a25311a451498be2cb88205a7a7fa175757ee72147ab',
  );
  assert.match(hashEvent(fixedSnapshotEvent), /^sha256:[0-9a-f]{64}$/);
});

test('2. 创世事件 prev_hash=null、seq=1，连续追加单调递增且哈希链连续', () => {
  const { workDir } = makeWorkDir();
  const first = append(workDir, { evolution_id: 'evo-chain', event: 'evolution_opened' });
  assert.equal(first.seq, 1);
  assert.equal(first.prev_hash, null);
  assert.equal(first.event_hash, hashEvent(first));
  assert.equal(first.space_id, 'root');

  const second = append(workDir, { evolution_id: 'evo-chain', event: 'proposal_created' });
  assert.equal(second.seq, 2);
  assert.equal(second.prev_hash, first.event_hash);

  const third = append(workDir, { evolution_id: 'evo-chain', event: 'validation_completed' });
  assert.equal(third.seq, 3);
  assert.equal(third.prev_hash, second.event_hash);

  const { events, invalid_lines } = readLedger(workDir);
  assert.equal(events.length, 3);
  assert.equal(invalid_lines, 0);
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(events[1].prev_hash, events[0].event_hash);
  assert.equal(events[2].prev_hash, events[1].event_hash);

  const verification = verifyLedger(workDir);
  assert.equal(verification.ok, true);
  assert.equal(verification.last_seq, 3);
  assert.equal(verification.last_event_hash, third.event_hash);
  assert.equal(verification.dangling_applies.length, 0);
});

test('3. 事件校验：未知字段、非法类型、applied 缺 batch_id/rollback_ref 均被拒且不落盘', () => {
  const { workDir } = makeWorkDir();
  const ledgerFile = workPaths(workDir).evolutionLedger;
  const invalidOnly = (predicate, label) => {
    assert.throws(predicate, (error) => {
      assert.equal(error.code, 'LEDGER_EVENT_INVALID', label);
      return true;
    }, label);
  };

  invalidOnly(
    () => append(workDir, { event: 'evolution_opened', bogus_field: true }),
    '未知顶层字段应被拒绝',
  );
  invalidOnly(
    () => append(workDir, { event: 'not_a_real_event' }),
    '非法事件类型应被拒绝',
  );
  invalidOnly(
    () => append(workDir, { evolution_id: '', event: 'evolution_opened' }),
    '空 evolution_id 应被拒绝',
  );
  invalidOnly(
    () => append(workDir, {
      event: 'applied',
      apply: { rollback_ref: 'batch-x:0' },
    }),
    'applied 缺 batch_id 应被拒绝',
  );
  invalidOnly(
    () => append(workDir, {
      event: 'applied',
      apply: { batch_id: 'batch-x' },
    }),
    'applied 缺 rollback_ref 应被拒绝',
  );
  invalidOnly(
    () => append(workDir, { event: 'apply_confirmed', apply: { batch_id: 'batch-x', commit: '' } }),
    'apply_confirmed 缺 commit 应被拒绝',
  );
  invalidOnly(
    () => append(workDir, { event: 'apply_failed', apply: { batch_id: 'batch-x' } }),
    'apply_failed 缺 error 应被拒绝',
  );
  invalidOnly(
    () => append(workDir, { event: 'rejected', decision: { result: 'reject' } }),
    'rejected 缺 reason 应被拒绝',
  );
  assert.equal(fs.existsSync(ledgerFile), false, '被拒绝的事件不应创建账本文件');
  assert.ok(EVENT_TYPES.includes('lock_takeover'));
});

test('4. 并发追加：两个子进程各追加 5 条，seq 1..10 无重复无空洞且链完整', async () => {
  const { base, workDir } = makeWorkDir('wiki-rsi-evo-concurrent-');
  const libUrl = pathToFileURL(path.resolve('src/lib/evolution-ledger.mjs')).href;
  const workerSource = [
    `import { appendLedgerEvent } from ${JSON.stringify(libUrl)};`,
    'const workDir = process.argv[2];',
    'const count = Number(process.argv[3]);',
    'const owner = `worker-${process.argv[4]}`;',
    'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
    'for (let i = 0; i < count; i++) {',
    '  let appended = null;',
    '  let lastError = null;',
    '  for (let attempt = 0; attempt < 500 && !appended; attempt++) {',
    '    try {',
    "      appended = appendLedgerEvent(workDir, { evolution_id: 'evo-concurrency', event: 'proposal_created', space_id: 'root' }, { owner });",
    '    } catch (error) {',
    '      lastError = error;',
    "      if (error.code !== 'LEDGER_LOCKED') throw error;",
    '      await sleep(2);',
    '    }',
    '  }',
    '  if (!appended) throw lastError ?? new Error("append failed");',
    '}',
  ].join('\n');
  const workerFile = path.join(base, 'worker.mjs');
  fs.writeFileSync(workerFile, `${workerSource}\n`, 'utf8');

  const children = ['a', 'b'].map((name) => spawn(
    process.execPath,
    [workerFile, workDir, '5', name],
    { cwd: path.resolve('.'), stdio: 'ignore', windowsHide: true },
  ));
  const exitCodes = await Promise.all(children.map((child) => new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  })));
  assert.deepEqual(exitCodes, [0, 0], '两个并发 worker 都应成功');

  const { events } = readLedger(workDir);
  assert.equal(events.length, 10);
  const seqs = events.map((event) => event.seq).sort((left, right) => left - right);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(new Set(seqs).size, 10, 'seq 不应重复');
  for (let i = 1; i < events.length; i++) {
    assert.equal(events[i].prev_hash, events[i - 1].event_hash, `第 ${i + 1} 条 prev_hash 应指向前一条`);
  }
  const verification = verifyLedger(workDir);
  assert.equal(verification.ok, true);
  assert.equal(verification.events, 10);
});

test('5. 锁：过期锁被接管并补 lock_takeover；未过期锁抛 LEDGER_LOCKED', () => {
  const { workDir } = makeWorkDir('wiki-rsi-evo-lock-');
  const p = workPaths(workDir);
  const lockFile = p.evolutionLedgerLock;

  // 过期锁：acquired_at 为过去时间且 ttl 很小 → 接管 + 业务事件 + lock_takeover 事件
  fs.writeFileSync(lockFile, `${JSON.stringify({
    owner: 'stale-owner',
    acquired_at: new Date(Date.now() - 3_600_000).toISOString(),
    ttl_ms: 1_000,
  })}\n`, 'utf8');
  const appended = append(workDir, { evolution_id: 'evo-takeover', event: 'evolution_opened' });
  assert.equal(appended.seq, 1);

  const { events } = readLedger(workDir);
  assert.equal(events.length, 2);
  const takeover = events.find((event) => event.event === 'lock_takeover');
  assert.ok(takeover, '接管后应补 lock_takeover 事件');
  assert.equal(takeover.from_owner, 'stale-owner');
  assert.equal(takeover.to_owner, 'test-writer');
  assert.equal(takeover.evolution_id, 'system');
  assert.equal(takeover.space_id, 'root');
  assert.equal(fs.existsSync(lockFile), false, '追加完成后应释放锁');

  // 未过期锁：直接拒绝
  fs.writeFileSync(lockFile, `${JSON.stringify({
    owner: 'live-owner',
    acquired_at: new Date().toISOString(),
    ttl_ms: 60_000,
  })}\n`, 'utf8');
  assert.throws(
    () => append(workDir, { evolution_id: 'evo-locked', event: 'evolution_opened' }),
    (error) => {
      assert.equal(error.code, 'LEDGER_LOCKED');
      return true;
    },
  );
  fs.rmSync(lockFile, { force: true });
});

test('6. beginApply fail-closed：账本不可写抛 LEDGER_UNWRITABLE；confirm/fail 成对配对', () => {
  const { workDir } = makeWorkDir('wiki-rsi-evo-apply-');
  const p = workPaths(workDir);

  // 账本路径被目录占用 → 任何 fs 错误都转换为 LEDGER_UNWRITABLE
  fs.mkdirSync(p.evolutionLedger);
  assert.throws(
    () => beginApply(workDir, {
      evolutionId: 'evo-unwritable',
      batchId: 'batch-unwritable',
      rollbackRef: 'batch-unwritable:0',
      object: { kind: 'meta_l1_rule', id: 'rule-unwritable' },
    }),
    (error) => {
      assert.equal(error.code, 'LEDGER_UNWRITABLE', '自动应用必须 fail-closed');
      assert.match(error.message, /进化账本不可写/);
      return true;
    },
  );
  fs.rmSync(p.evolutionLedger, { recursive: true, force: true });

  // 成功配对：applied（commit=null）→ apply_confirmed（真实 commit）
  writeBatch(workDir, 'batch-ok');
  const applied = beginApply(workDir, {
    evolutionId: 'evo-pair',
    spaceId: 'root',
    batchId: 'batch-ok',
    rollbackRef: 'batch-ok:0',
    object: { kind: 'meta_l1_rule', id: 'rule-a', from_version: 'v1', to_version: 'v2', digest: 'sha256:test' },
    decision: { mode: 'human', actor: 'owner', result: 'accept' },
  });
  assert.equal(applied.event, 'applied');
  assert.equal(applied.apply.batch_id, 'batch-ok');
  assert.equal(applied.apply.commit, null, 'applied 的 commit 必须是占位 null');
  confirmApply(workDir, { evolutionId: 'evo-pair', batchId: 'batch-ok', commit: 'abc1234' });

  // 失败配对：applied → apply_failed
  writeBatch(workDir, 'batch-fail');
  beginApply(workDir, {
    evolutionId: 'evo-fail',
    batchId: 'batch-fail',
    rollbackRef: 'batch-fail:0',
    object: { kind: 'meta_l1_rule', id: 'rule-b' },
  });
  failApply(workDir, { evolutionId: 'evo-fail', batchId: 'batch-fail', error: '模拟生效失败' });

  const verification = verifyLedger(workDir);
  assert.equal(verification.dangling_applies.length, 0);
  assert.equal(verification.ok, true);
});

test('7. reconcile：committed→confirmed(recovered)、rolled_back/missing→failed，重复调用幂等', () => {
  const { workDir } = makeWorkDir('wiki-rsi-evo-reconcile-');
  writeBatch(workDir, 'batch-committed', { commit: 'abc1234' });
  writeBatch(workDir, 'batch-rolled', { commit: 'def5678', rolled_back: { at: '2026-12-23T00:00:00.000Z', reviewer: 'owner', reason: '回退' } });
  // batch-missing 不写批次文件

  for (const [evolutionId, batchId] of [
    ['evo-r1', 'batch-committed'],
    ['evo-r2', 'batch-rolled'],
    ['evo-r3', 'batch-missing'],
  ]) {
    beginApply(workDir, {
      evolutionId,
      batchId,
      rollbackRef: `${batchId}:0`,
      object: { kind: 'candidate', id: evolutionId },
    });
  }

  const before = readLedger(workDir).events.length;
  assert.equal(before, 3);
  const first = reconcileLedger(workDir);
  assert.equal(first.dangling_before, 3);
  assert.equal(first.recovered, 1);
  assert.equal(first.failed, 2);

  const { events } = readLedger(workDir);
  const confirmed = events.find((event) => event.event === 'apply_confirmed' && event.apply?.batch_id === 'batch-committed');
  assert.ok(confirmed, 'committed 批次应补 apply_confirmed');
  assert.equal(confirmed.apply.commit, 'abc1234');
  assert.equal(confirmed.apply.recovered, true);
  const rolledFailed = events.find((event) => event.event === 'apply_failed' && event.apply?.batch_id === 'batch-rolled');
  assert.ok(rolledFailed, 'rolled_back 批次应补 apply_failed');
  assert.match(rolledFailed.apply.error, /已回滚/);
  const missingFailed = events.find((event) => event.event === 'apply_failed' && event.apply?.batch_id === 'batch-missing');
  assert.ok(missingFailed, 'missing 批次应补 apply_failed');
  assert.match(missingFailed.apply.error, /缺失/);

  // 幂等：再跑一次不产生新事件
  const countAfterFirst = events.length;
  const second = reconcileLedger(workDir);
  assert.equal(second.dangling_before, 0);
  assert.equal(second.recovered, 0);
  assert.equal(second.failed, 0);
  assert.equal(second.actions.length, 0);
  assert.equal(readLedger(workDir).events.length, countAfterFirst);
  assert.equal(verifyLedger(workDir).dangling_applies.length, 0);
});

test('8. verify 六类问题：链断裂、seq 重复/空洞、批次缺失、A3 越权、manifest 不一致、坏行', () => {
  // 8a 干净账本
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-clean-');
    append(workDir, { evolution_id: 'evo-clean', event: 'evolution_opened' });
    append(workDir, { evolution_id: 'evo-clean', event: 'proposal_created' });
    const verification = verifyLedger(workDir);
    assert.equal(verification.ok, true);
    assert.deepEqual(verification.issues, []);
  }

  // 8b prev_hash 被篡改 → LEDGER_CHAIN_BROKEN
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-chain-');
    append(workDir, { evolution_id: 'evo-chain-t', event: 'evolution_opened' });
    append(workDir, { evolution_id: 'evo-chain-t', event: 'proposal_created' });
    const events = readLedger(workDir).events;
    events[1].prev_hash = 'sha256:broken';
    rewriteLedger(workDir, events);
    const verification = verifyLedger(workDir);
    assert.equal(verification.ok, false);
    assert.ok(verification.issues.some((issue) => issue.code === 'LEDGER_CHAIN_BROKEN'));
  }

  // 8c seq 被改成重复/空洞 → LEDGER_SEQ_DUPLICATE + LEDGER_SEQ_GAP
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-seq-');
    append(workDir, { evolution_id: 'evo-seq-t', event: 'evolution_opened' });
    append(workDir, { evolution_id: 'evo-seq-t', event: 'proposal_created' });
    const events = readLedger(workDir).events;
    events[1].seq = 1;
    rewriteLedger(workDir, events);
    const verification = verifyLedger(workDir);
    assert.ok(verification.issues.some((issue) => issue.code === 'LEDGER_SEQ_DUPLICATE'));
  }
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-gap-');
    append(workDir, { evolution_id: 'evo-gap-t', event: 'evolution_opened' });
    append(workDir, { evolution_id: 'evo-gap-t', event: 'proposal_created' });
    const events = readLedger(workDir).events;
    events[1].seq = 5;
    rewriteLedger(workDir, events);
    const verification = verifyLedger(workDir);
    assert.ok(verification.issues.some((issue) => issue.code === 'LEDGER_SEQ_GAP'));
  }

  // 8d 批次文件缺失 → LEDGER_BATCH_MISSING（并伴随未配对）
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-batch-');
    beginApply(workDir, {
      evolutionId: 'evo-batch-t',
      batchId: 'batch-ghost',
      rollbackRef: 'batch-ghost:0',
      object: { kind: 'candidate', id: 'candidate-ghost' },
    });
    const verification = verifyLedger(workDir);
    assert.ok(verification.issues.some((issue) => issue.code === 'LEDGER_BATCH_MISSING'));
    assert.ok(verification.issues.some((issue) => issue.code === 'LEDGER_APPLY_UNPAIRED'));
  }

  // 8e A3 自动应用：无 grants 报越权；传入有效 grant 后不再报
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-a3-');
    writeBatch(workDir, 'batch-a3');
    beginApply(workDir, {
      evolutionId: 'evo-a3',
      batchId: 'batch-a3',
      rollbackRef: 'batch-a3:0',
      object: { kind: 'meta_l1_rule', id: 'rule-a3' },
      decision: { mode: 'auto', autonomy_level: 'A3', actor: 'system', result: 'accept' },
    });
    const unauthorized = verifyLedger(workDir);
    assert.ok(unauthorized.issues.some((issue) => issue.code === 'LEDGER_A3_UNAUTHORIZED'));
    const authorized = verifyLedger(workDir, {
      grants: [{ grant_id: 'grant-1', object_kind: 'meta_l1_rule', space_id: 'root', level: 'A3' }],
    });
    assert.ok(!authorized.issues.some((issue) => issue.code === 'LEDGER_A3_UNAUTHORIZED'));
    // grant 绑定到别的 object_id 时不得授权该对象（fail-closed）
    const wrongObject = verifyLedger(workDir, {
      grants: [{ grant_id: 'grant-2', object_kind: 'meta_l1_rule', space_id: 'root', level: 'A3', object_id: 'rule-other' }],
    });
    assert.ok(wrongObject.issues.some((issue) => issue.code === 'LEDGER_A3_UNAUTHORIZED'));
    const matchedObject = verifyLedger(workDir, {
      grants: [{ grant_id: 'grant-3', object_kind: 'meta_l1_rule', space_id: 'root', level: 'A3', object_id: 'rule-a3' }],
    });
    assert.ok(!matchedObject.issues.some((issue) => issue.code === 'LEDGER_A3_UNAUTHORIZED'));
  }

  // 8f manifest 被改 → LEDGER_MANIFEST_MISMATCH
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-manifest-');
    writeBatch(workDir, 'batch-manifest');
    beginApply(workDir, {
      evolutionId: 'evo-manifest-t',
      batchId: 'batch-manifest',
      rollbackRef: 'batch-manifest:0',
      object: { kind: 'meta_l1_rule', id: 'rule-manifest', from_version: 'v1', to_version: 'v2', digest: 'sha256:manifest' },
      decision: { mode: 'human', actor: 'owner', autonomy_level: 'A2', result: 'accept' },
    });
    confirmApply(workDir, { evolutionId: 'evo-manifest-t', batchId: 'batch-manifest', commit: 'abc1234' });
    materializeRecords(workDir);
    assert.equal(verifyLedger(workDir).ok, true);

    const p = workPaths(workDir);
    const manifest = JSON.parse(fs.readFileSync(p.selfManifest, 'utf8'));
    manifest.entries[0].version = 'v9';
    fs.writeFileSync(p.selfManifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const verification = verifyLedger(workDir);
    assert.equal(verification.ok, false);
    assert.ok(verification.issues.some((issue) => issue.code === 'LEDGER_MANIFEST_MISMATCH'));
  }

  // 8g 坏 JSON 行 → 不抛 + LEDGER_EVENT_INVALID
  {
    const { workDir } = makeWorkDir('wiki-rsi-evo-verify-badline-');
    append(workDir, { evolution_id: 'evo-bad-t', event: 'evolution_opened' });
    fs.appendFileSync(workPaths(workDir).evolutionLedger, '{不是合法 JSON\n', 'utf8');
    const ledgerResult = readLedger(workDir);
    assert.equal(ledgerResult.invalid_lines, 1);
    assert.equal(ledgerResult.events.length, 1);
    const verification = verifyLedger(workDir);
    assert.ok(verification.issues.some((issue) => issue.code === 'LEDGER_EVENT_INVALID'));
  }
});

test('9. manifest：upsert 幂等排序、从账本重建与 verify 一致性', () => {
  const { workDir } = makeWorkDir('wiki-rsi-evo-manifest-');
  writeBatch(workDir, 'batch-manifest-2');
  beginApply(workDir, {
    evolutionId: 'evo-manifest',
    batchId: 'batch-manifest-2',
    rollbackRef: 'batch-manifest-2:0',
    object: { kind: 'meta_l1_rule', id: 'rule-manifest-2', from_version: 'v1', to_version: 'v2', digest: 'sha256:dddd' },
    decision: { mode: 'human', actor: 'owner', autonomy_level: 'A2', result: 'accept' },
  });
  confirmApply(workDir, { evolutionId: 'evo-manifest', batchId: 'batch-manifest-2', commit: 'abc1234' });

  const entry = {
    kind: 'meta_l1_rule',
    id: 'rule-manifest-2',
    space_id: 'root',
    version: 'v2',
    digest: 'sha256:dddd',
    owner: 'owner',
    autonomy_level: 'A2',
    last_evolution_id: 'evo-manifest',
    rollback_ref: 'batch-manifest-2:0',
  };
  upsertManifestEntry(workDir, entry);
  upsertManifestEntry(workDir, { ...entry, digest: 'sha256:dddd' });
  const manifest = readManifest(workDir);
  assert.equal(manifest.entries.length, 1, '同 kind/id/space 的 upsert 不应重复');
  assert.equal(manifest.entries[0].version, 'v2');

  const rebuilt = rebuildManifest(workDir);
  assert.equal(rebuilt.entries.length, 1);
  assert.equal(rebuilt.entries[0].kind, 'meta_l1_rule');
  assert.equal(rebuilt.entries[0].id, 'rule-manifest-2');
  assert.equal(rebuilt.entries[0].version, 'v2');
  assert.equal(rebuilt.entries[0].digest, 'sha256:dddd');
  assert.equal(rebuilt.entries[0].last_evolution_id, 'evo-manifest');
  assert.equal(rebuilt.entries[0].rollback_ref, 'batch-manifest-2:0');

  writeManifest(workDir, rebuilt);
  assert.equal(verifyLedger(workDir).ok, true);
});

test('10. replay：materialize 后 equal；改确定性字段报路径；只改 at 仍 equal；磁盘缺失不一致', () => {
  const { workDir } = makeWorkDir('wiki-rsi-evo-replay-');
  const p = workPaths(workDir);
  writeBatch(workDir, 'batch-replay');

  append(workDir, { evolution_id: 'evo-replay-a', event: 'evolution_opened' });
  append(workDir, { evolution_id: 'evo-replay-a', event: 'proposal_created' });
  beginApply(workDir, {
    evolutionId: 'evo-replay-a',
    batchId: 'batch-replay',
    rollbackRef: 'batch-replay:0',
    object: { kind: 'candidate', id: 'candidate-replay', from_version: 'v0', to_version: 'v1', digest: 'sha256:r0' },
  });
  confirmApply(workDir, { evolutionId: 'evo-replay-a', batchId: 'batch-replay', commit: 'abc1234' });
  append(workDir, { evolution_id: 'evo-replay-b', event: 'evolution_opened' });

  // 引擎侧运行记录（同目录 <id>.json）不能被 materialize 覆盖
  const engineRecordFile = path.join(p.evolutionRecords, 'evo-replay-a.json');
  fs.mkdirSync(p.evolutionRecords, { recursive: true });
  fs.writeFileSync(engineRecordFile, `${JSON.stringify({ evolution_id: 'evo-replay-a', state: 'proposed', kind: 'candidate' }, null, 2)}\n`, 'utf8');
  const engineRecordBefore = fs.readFileSync(engineRecordFile, 'utf8');

  const materialized = materializeRecords(workDir);
  assert.equal(materialized.records, 2);
  assert.equal(materialized.manifest_entries, 1);
  assert.equal(fs.readFileSync(engineRecordFile, 'utf8'), engineRecordBefore, 'materialize 不得覆盖引擎运行记录');

  const equal = replayFromLedger(workDir);
  assert.equal(equal.replay_equal, true);
  assert.equal(equal.first_mismatch, null);
  assert.equal(equal.compared.records, 2);
  assert.equal(equal.compared.manifest, true);

  // 修改确定性字段 → 首个不一致路径精确到字段
  const recordFile = path.join(p.evolutionRecords, 'evo-replay-a.replay.json');
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  record.object.to_version = 'v9';
  fs.writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  const drift = replayFromLedger(workDir);
  assert.equal(drift.replay_equal, false);
  assert.equal(drift.first_mismatch.path, 'records.evo-replay-a.object.to_version');

  // 重新物化后一致；再只改 at / event_id 等白名单字段仍一致
  materializeRecords(workDir);
  assert.equal(replayFromLedger(workDir).replay_equal, true);
  const record2 = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  record2.at = '2031-01-01T00:00:00.000Z';
  record2.event_id = 'evt-tampered';
  record2.transitions[0].at = '2031-01-01T00:00:00.000Z';
  fs.writeFileSync(recordFile, `${JSON.stringify(record2, null, 2)}\n`, 'utf8');
  assert.equal(replayFromLedger(workDir).replay_equal, true);
  assert.ok(NONDETERMINISTIC_FIELDS.includes('at'));
  assert.ok(NONDETERMINISTIC_FIELDS.includes('event_id'));

  // 磁盘记录缺失 → 不一致，路径为 records.<id>
  fs.rmSync(recordFile, { force: true });
  const missing = replayFromLedger(workDir);
  assert.equal(missing.replay_equal, false);
  assert.equal(missing.first_mismatch.path, 'records.evo-replay-a');
});

test('11. config 默认 off 不落盘；ensure 写盘；paused 杀开关与 grant/revoke/checkA3', () => {
  const { workDir } = makeWorkDir('wiki-rsi-evo-config-');
  const p = workPaths(workDir);

  assert.equal(fs.existsSync(p.evolutionConfig), false, 'ensureWork 后不应生成 evolution-config');
  const defaults = readEvolutionConfig(workDir);
  assert.deepEqual(defaults, { mode: 'off', paused: false, max_ledger_events: 200_000, outcome_window_ms: 0 });
  assert.equal(evolutionMode(workDir), 'off');

  const configured = ensureEvolutionConfig(workDir, { mode: 'observe' });
  assert.equal(fs.existsSync(p.evolutionConfig), true);
  assert.equal(configured.mode, 'observe');
  assert.equal(readEvolutionConfig(workDir).mode, 'observe');

  ensureEvolutionConfig(workDir, { paused: true });
  assert.equal(readEvolutionConfig(workDir).paused, true);
  const paused = checkA3(workDir, { objectKind: 'meta_l1_rule', spaceId: 'root' });
  assert.equal(paused.granted, false);
  assert.equal(paused.reason, 'a3_paused');
  ensureEvolutionConfig(workDir, { paused: false });

  const grant = grantA3(workDir, { objectKind: 'meta_l1_rule', spaceId: 'root', level: 'A3', by: 'owner' });
  assert.match(grant.grant_id, /^grant-/);
  assert.equal(grant.object_kind, 'meta_l1_rule');
  assert.equal(grant.space_id, 'root');
  assert.ok(grant.created_at);
  assert.equal(grant.by, 'owner');
  assert.equal(fs.existsSync(p.evolutionGrants), true);
  assert.equal(readGrants(workDir).length, 1);
  const grantEvents = readLedger(workDir).events.filter((event) => event.event === 'grant_changed');
  assert.equal(grantEvents.length, 1);
  assert.equal(grantEvents[0].grant.action, 'granted');
  assert.equal(grantEvents[0].grant.grant_id, grant.grant_id);

  const granted = checkA3(workDir, { objectKind: 'meta_l1_rule', spaceId: 'root' });
  assert.equal(granted.granted, true);
  assert.equal(granted.reason, 'ok');
  assert.equal(granted.level, 'A3');

  const revoked = revokeA3(workDir, { grantId: grant.grant_id, by: 'owner', reason: '试点结束' });
  assert.ok(revoked.revoked_at);
  assert.equal(revoked.revoke_reason, '试点结束');
  assert.ok(readLedger(workDir).events.some((event) => event.event === 'grant_changed' && event.grant.action === 'revoked'));
  const afterRevoke = checkA3(workDir, { objectKind: 'meta_l1_rule', spaceId: 'root' });
  assert.equal(afterRevoke.granted, false);
  assert.equal(afterRevoke.reason, 'a3_not_granted');

  // 同对象类但不同空间 → 范围不匹配
  grantA3(workDir, { objectKind: 'meta_l1_rule', spaceId: 'thermal', by: 'owner' });
  const scopeMismatch = checkA3(workDir, { objectKind: 'meta_l1_rule', spaceId: 'root' });
  assert.equal(scopeMismatch.granted, false);
  assert.equal(scopeMismatch.reason, 'a3_scope_mismatch');
});

test('12. CLI：status/verify/pause/replay 的 JSON 输出与退出码', () => {
  const { workDir } = makeWorkDir('wiki-rsi-evo-cli-');
  const p = workPaths(workDir);
  const repoRoot = path.resolve('.');

  function runCli(args) {
    return spawnSync(process.execPath, ['src/commands/evolution.mjs', ...args, '--work', workDir], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    });
  }

  const status = runCli(['status', '--json']);
  assert.equal(status.status, 0, status.stderr);
  const statusBody = JSON.parse(status.stdout);
  assert.equal(statusBody.mode, 'off');
  assert.equal(statusBody.paused, false);
  assert.equal(statusBody.events, 0);
  assert.equal(fs.existsSync(p.evolutionConfig), false, 'status 默认不创建配置');
  assert.equal(fs.existsSync(p.evolutionLedger), false, 'status 默认不创建账本');

  append(workDir, { evolution_id: 'evo-cli', event: 'evolution_opened' });
  const verify = runCli(['verify', '--json']);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).ok, true);

  const badVerify = runCli(['verify']);
  assert.equal(badVerify.status, 0);

  const pause = runCli(['pause', '--actor', 'owner', '--reason', '演练', '--json']);
  assert.equal(pause.status, 0, pause.stderr);
  const pauseBody = JSON.parse(pause.stdout);
  assert.equal(pauseBody.config.paused, true);
  assert.equal(pauseBody.event.event, 'paused');
  assert.equal(readLedger(workDir).events.some((event) => event.event === 'paused'), true);

  const replayMissing = runCli(['replay', '--json']);
  assert.equal(replayMissing.status, 1);
  const replayBody = JSON.parse(replayMissing.stdout);
  assert.equal(replayBody.replay_equal, false);
  assert.equal(replayBody.first_mismatch.path, 'records.evo-cli');

  const reconcile = runCli(['reconcile', '--json']);
  assert.equal(reconcile.status, 0, reconcile.stderr);

  const grant = runCli(['grant', '--object', 'meta_l1_rule:rule-cli', '--space', 'root', '--level', 'A3', '--by', 'owner', '--json']);
  assert.equal(grant.status, 0, grant.stderr);
  const grantBody = JSON.parse(grant.stdout);
  assert.equal(grantBody.object_kind, 'meta_l1_rule');
  assert.equal(grantBody.object_id, 'rule-cli');

  const revoke = runCli(['revoke', '--grant', grantBody.grant_id, '--json']);
  assert.equal(revoke.status, 0, revoke.stderr);
  assert.ok(JSON.parse(revoke.stdout).revoked_at);

  const decide = runCli(['decide', '--id', 'evo-cli', '--action', 'accept', '--actor', 'owner', '--reason', '测试']);
  // 引擎存在但 evolution.mode=off 时也必须 fail-closed（exit 1），绝不假装已记录决定。
  assert.equal(decide.status, 1, 'mode=off 时 decide 必须 exit 1');
  assert.match(decide.stderr, /未接入|未启用|mode=off|进化/);
});
