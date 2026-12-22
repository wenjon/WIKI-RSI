import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;

function makeWorkDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-server-'));
  const demo = spawnSync(process.execPath, ['src/commands/demo.mjs', '--work', dir], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(demo.status, 0, demo.stderr || demo.stdout);
  return dir;
}

function startServer(workDir) {
  const child = spawn(process.execPath, ['src/commands/serve.mjs', '--port', String(PORT), '--work', workDir], {
    cwd: path.resolve('.'),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('服务器启动超时'));
    }, 15000);
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('已启动')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务器提前退出 (${code}): ${output}`));
    });
  });
}

test('HTTP 控制台：静态页、健康检查、状态与问答 API', async () => {
  const workDir = makeWorkDir();
  const child = await startServer(workDir);
  try {
    const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.port, PORT);
    assert.equal(health.auth_mode, 'demo');

    const whoami = await fetch(`${BASE}/api/whoami`).then((r) => r.json());
    assert.equal(whoami.identity_strength, 'demo');
    assert.equal(whoami.auth_mode, 'demo');
    assert.equal(whoami.role, 'system');

    const state = await fetch(`${BASE}/api/state`).then((r) => r.json());
    assert.equal(state.counts.pages, 16);
    assert.ok(state.pages.length >= 16);
    assert.ok(state.candidates.length >= 15);
    assert.ok(state.gaps.length >= 15);
    assert.ok(state.summary);
    assert.equal(state.summary.truth.total, 14);

    const index = await fetch(`${BASE}/`).then((r) => r.text());
    assert.match(index, /Wiki RSI/);
    assert.match(index, /治理控制台/);
    assert.match(index, /知识库盘点/);
    assert.match(index, /缺口与交互/);
    assert.match(index, /data-nav="gaps-report"/);
    assert.match(index, /id="breadcrumb"/);

    const pendingDiff = await fetch(`${BASE}/api/candidate-diff?id=cand-05`).then((r) => r.json());
    assert.equal(pendingDiff.candidate_id, 'cand-05');
    assert.equal(pendingDiff.file, 'wiki/12v-battery-drain.md');
    assert.equal(pendingDiff.before, null);
    assert.match(pendingDiff.after, /12V 蓄电池亏电/);

    const appliedDiff = await fetch(`${BASE}/api/candidate-diff?id=cand-01`).then((r) => r.json());
    assert.equal(appliedDiff.candidate_id, 'cand-01');
    assert.ok(appliedDiff.before);
    assert.ok(appliedDiff.after);
    assert.ok(appliedDiff.after.length > appliedDiff.before.length);

    const missingDiff = await fetch(`${BASE}/api/candidate-diff?id=cand-99`);
    assert.equal(missingDiff.status, 404);

    const query = await fetch(`${BASE}/api/query?q=${encodeURIComponent('颠簸路面底盘异响怎么排查？')}`).then((r) => r.json());
    assert.equal(query.coverage_gap, false);
    assert.ok(query.answer.length > 0);
    assert.ok(query.citations.length > 0);

    const missing = await fetch(`${BASE}/api/query?q=${encodeURIComponent('12V 蓄电池亏电怎么排查')}`).then((r) => r.json());
    assert.equal(missing.coverage_gap, true);

    // v1.0 A1 G8：资料请求走 authorize(space)；未授权子空间必须被拒绝。
    const crossSpace = await fetch(`${BASE}/api/material-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wiki-actor': 'owner' },
      body: JSON.stringify({ title: '跨空间资料', space_id: 'warehouse' }),
    });
    assert.equal(crossSpace.status, 403);
    assert.equal((await crossSpace.json()).code, 'FORBIDDEN_SPACE');

    const badReview = await fetch(`${BASE}/api/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ candidate_id: 'cand-99', verdict: 'approve' }),
    });
    assert.equal(badReview.status, 400);

    const malformed = await fetch(`${BASE}/api/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(malformed.status, 400);

    const approve = await fetch(`${BASE}/api/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ candidate_id: 'cand-05', verdict: 'approve', reviewer: 'test' }),
    });
    assert.equal(approve.status, 200);

    const policyPath = path.join(workDir, 'state', 'policy.json');
    const defaultPolicy = fs.readFileSync(policyPath, 'utf8');
    fs.writeFileSync(policyPath, JSON.stringify({
      regression: {
        enabled: true,
        metrics: ['pending_count'],
        directions: { pending_count: 'higher' },
        tolerance: 0,
        require_baseline: true,
      },
    }), 'utf8');
    const blocked = await fetch(`${BASE}/api/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewer: 'test' }),
    });
    assert.equal(blocked.status, 409);
    const blockedData = await blocked.json();
    assert.equal(blockedData.code, 'REGRESSION_BLOCKED');
    assert.equal(blockedData.regression.passed, false);
    assert.equal(blockedData.regression.metrics[0].name, 'pending_count');
    const afterBlocked = await fetch(`${BASE}/api/state`).then((r) => r.json());
    assert.equal(afterBlocked.counts.pages, 16);
    assert.equal(afterBlocked.candidates.find((c) => c.candidate_id === 'cand-05').status, 'approved');
    fs.writeFileSync(policyPath, defaultPolicy, 'utf8');

    const apply = await fetch(`${BASE}/api/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewer: 'test' }),
    });
    assert.equal(apply.status, 200);
    const applyData = await apply.json();
    assert.equal(applyData.batch.regression.passed, true);
    assert.equal(applyData.batch.regression.checked, true);
    const after = await fetch(`${BASE}/api/state`).then((r) => r.json());
    assert.equal(after.counts.pages, 17);
    assert.equal(after.summary.metrics.final.applied_count, 13);
    assert.ok(after.reports.final.generated_at);

    const oldBatch = after.batches[0].batch_id;
    const outOfOrder = await fetch(`${BASE}/api/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch_id: oldBatch }),
    });
    assert.equal(outOfOrder.status, 400);
    const latestBatch = after.batches.at(-1).batch_id;
    const rollback = await fetch(`${BASE}/api/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch_id: latestBatch, reviewer: 'test', reason: '验证' }),
    });
    assert.equal(rollback.status, 200);
    const afterRollback = await fetch(`${BASE}/api/state`).then((r) => r.json());
    assert.equal(afterRollback.counts.pages, 16);
    assert.equal(afterRollback.summary.metrics.final.applied_count, 12);
    assert.ok(afterRollback.reports.final.generated_at);

    const traversal = await fetch(`${BASE}/../src/lib/state.mjs`);
    assert.equal(traversal.status, 404);
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
