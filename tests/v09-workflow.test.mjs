import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { runFullScan, readFullScanCheckpoint } from '../src/lib/scanner.mjs';
import { buildDecisionWindow } from '../src/lib/decision-window.mjs';

const PORT = 8897;
const BASE = `http://127.0.0.1:${PORT}`;

function makeWorkDir(prefix = 'wiki-rsi-workflow-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

async function callJson(route, options = {}) {
  const response = await fetch(`${BASE}${route}`, options);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body };
}

function postJson(route, payload, actor = null) {
  const headers = { 'content-type': 'application/json' };
  if (actor) headers['x-wiki-actor'] = actor;
  return callJson(route, { method: 'POST', headers, body: JSON.stringify(payload) });
}

test('v0.9 端到端：角色守卫、门户查询闭环、决策窗口、资料请求与联合检索', async () => {
  const workDir = makeWorkDir();
  const child = await startServer(workDir);
  const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');
  try {
    // 身份与角色守卫
    const whoamiDefault = await callJson('/api/whoami');
    assert.equal(whoamiDefault.body.role, 'system');
    const whoamiOwner = await callJson('/api/whoami?actor=owner');
    assert.equal(whoamiOwner.body.role, 'business');

    const ownerScan = await postJson('/api/scan', { tier: 'nightly' }, 'owner');
    assert.equal(ownerScan.status, 403);
    assert.equal(ownerScan.body.code, 'FORBIDDEN_ROLE');
    const ownerApply = await postJson('/api/apply', { reviewer: 'owner' }, 'owner');
    assert.equal(ownerApply.status, 403);
    assert.equal(ownerApply.body.code, 'FORBIDDEN_ROLE');

    // 检查点属治理信息：业务角色不可读，系统角色可读（v1.0 §16 G8 修复的回归）
    const ownerCheckpoint = await callJson('/api/scan/full/checkpoint?actor=owner');
    assert.equal(ownerCheckpoint.status, 403);
    assert.equal(ownerCheckpoint.body.code, 'FORBIDDEN_ROLE');
    const systemCheckpoint = await callJson('/api/scan/full/checkpoint?actor=maintainer');
    assert.equal(systemCheckpoint.status, 200);
    assert.ok('checkpoint' in systemCheckpoint.body);

    // 门户：独立页面 + 查询回答 + 满意度反馈
    const portal = await fetch(`${BASE}/portal`).then((r) => r.text());
    assert.match(portal, /id="feedback-helpful"/);
    assert.match(portal, /id="history-card"/);
    const query = await callJson(`/api/query/agent?q=${encodeURIComponent('颠簸路面底盘异响怎么排查？')}&llm=0`);
    assert.equal(query.status, 200);
    assert.ok(query.body.answer.length > 0);
    assert.ok(Array.isArray(query.body.citations));
    const feedback = await postJson('/api/interactions', { type: 'feedback', text: '颠簸路面底盘异响怎么排查？', verdict: 'helpful' }, 'owner');
    assert.equal(feedback.status, 200);
    assert.equal(feedback.body.type, 'feedback');
    assert.equal(feedback.body.verdict, 'helpful');
    const interactionsFile = path.join(workDir, 'state', 'interactions.jsonl');
    assert.ok(fs.readFileSync(interactionsFile, 'utf8').includes('feedback'));

    // 资料请求：business 发起 → 白名单校验 → 本人上传 → 系统接入
    const created = await postJson('/api/material-requests', { title: '12V 蓄电池亏电排查手册', description: '补充亏电排查步骤与实测数据' }, 'owner');
    assert.equal(created.status, 201);
    assert.equal(created.body.request.owner, 'owner');
    assert.equal(created.body.request.delegated, false);
    assert.ok(['requested', 'notified', 'uploaded'].includes(created.body.request.status));
    assert.ok(created.body.request.due_at);

    // 发起权与归属：business 只能为自己发起；system 代发起留痕；business 不能上传他人名下请求
    const businessOtherOwner = await postJson('/api/material-requests', { title: '越权代发起', owner: 'maintainer' }, 'owner');
    assert.equal(businessOtherOwner.status, 403);
    assert.equal(businessOtherOwner.body.code, 'FORBIDDEN_OWNER');
    const delegatedCreate = await postJson('/api/material-requests', { title: '系统代发起', owner: 'owner' }, 'maintainer');
    assert.equal(delegatedCreate.status, 201);
    assert.equal(delegatedCreate.body.request.owner, 'owner');
    assert.equal(delegatedCreate.body.request.delegated, true);
    const foreign = await postJson('/api/material-requests', { title: '他人名下请求', owner: 'someone-else' }, 'maintainer');
    assert.equal(foreign.status, 201);
    assert.equal(foreign.body.request.delegated, true);
    const foreignUpload = await postJson(`/api/material-requests/${foreign.body.request.request_id}/upload`, {
      filename: 'foreign.md',
      content_base64: base64('# 不属于 owner 的请求\n'),
    }, 'owner');
    assert.equal(foreignUpload.status, 403);
    assert.equal(foreignUpload.body.code, 'FORBIDDEN_OWNER');

    const badType = await postJson(`/api/material-requests/${created.body.request.request_id}/upload`, {
      filename: 'battery-drain.txt',
      content_base64: base64('这不是允许的类型'),
    }, 'owner');
    assert.equal(badType.status, 400);
    assert.equal(badType.body.code, 'UNSUPPORTED_TYPE');

    const ownerUpload = await postJson(`/api/material-requests/${created.body.request.request_id}/upload`, {
      filename: 'battery-drain-notes.md',
      content_base64: base64('# 12V 蓄电池亏电排查\n\n先测静态电压，再测寄生电流。\n'),
    }, 'owner');
    assert.equal(ownerUpload.status, 200);
    assert.equal(ownerUpload.body.ok, true);
    assert.equal(ownerUpload.body.request.status, 'validating');
    assert.equal(ownerUpload.body.validation.valid, true);

    const systemUploadNoDelegated = await postJson(`/api/material-requests/${created.body.request.request_id}/upload`, {
      filename: 'another.md',
      content_base64: base64('# 代传\n'),
    }, 'maintainer');
    assert.equal(systemUploadNoDelegated.status, 403);
    assert.equal(systemUploadNoDelegated.body.code, 'FORBIDDEN_ROLE');

    const businessList = await callJson(`/api/material-requests?view=business&actor=owner`);
    assert.equal(businessList.status, 200);
    assert.ok(businessList.body.requests.every((request) => request.owner === 'owner'));

    // 系统用户把资料接入知识库，资料请求状态在决策窗口可见
    // 6.4：不传预置结果，服务端按真实 sync → ingest → scan 链路接入上传资料。
    const linked = await postJson(`/api/material-requests/${created.body.request.request_id}/link`, {}, 'maintainer');
    assert.equal(linked.status, 200);
    assert.equal(linked.body.request.status, 'linked');
    assert.ok(Array.isArray(linked.body.steps));
    assert.equal(linked.body.steps[0]?.name, 'sync');
    assert.ok(linked.body.steps.some((step) => step.name === 'ingest'));

    // 决策窗口：三类状态、动作权限、驳回原因、资料补充联动
    const window = await callJson('/api/decision-window');
    assert.equal(window.status, 200);
    assert.equal(typeof window.body.counts.auto_updated, 'number');
    assert.ok(window.body.items.length > 0);
    const states = new Set(window.body.items.map((item) => item.state));
    assert.ok(states.has('auto_updated'));
    for (const state of states) assert.ok(['auto_updated', 'manual_decision_required', 'still_missing'].includes(state));
    assert.equal(window.body.can_act, true);

    const firstItem = window.body.items[0];
    const ownerAct = await postJson(`/api/decision-window/items/${encodeURIComponent(firstItem.id)}/action`, { action: 'approve' }, 'owner');
    assert.equal(ownerAct.status, 403);
    assert.equal(ownerAct.body.code, 'FORBIDDEN_ROLE');

    const rejectable = window.body.items.find((item) => item.state === 'manual_decision_required' && item.actions.includes('reject'));
    assert.ok(rejectable, '应有可驳回的待决策项');
    const rejectNoReason = await postJson(`/api/decision-window/items/${encodeURIComponent(rejectable.id)}/action`, { action: 'reject' }, 'maintainer');
    assert.equal(rejectNoReason.status, 400);
    assert.equal(rejectNoReason.body.code, 'REASON_REQUIRED');

    const stillMissing = window.body.items.find((item) => item.state === 'still_missing');
    assert.ok(stillMissing);
    const requestMaterial = await postJson(`/api/decision-window/items/${encodeURIComponent(stillMissing.id)}/action`, { action: 'request-material' }, 'maintainer');
    assert.equal(requestMaterial.status, 200);
    assert.ok(requestMaterial.body.effect.material_request_id);
    const linkedWindow = await callJson('/api/decision-window');
    const linkedItem = linkedWindow.body.items.find((item) => item.id === stillMissing.id);
    assert.equal(linkedItem.material_request_id, requestMaterial.body.effect.material_request_id);

    // 自动更新只告知：幂等、留痕、非系统用户不可触发
    const notifyOwner = await postJson('/api/decision-window/notify-auto-updates', {}, 'owner');
    assert.equal(notifyOwner.status, 403);
    const notified = await postJson('/api/decision-window/notify-auto-updates', {}, 'maintainer');
    assert.equal(notified.status, 200);
    assert.ok(Array.isArray(notified.body.notified));
    const notifiedAgain = await postJson('/api/decision-window/notify-auto-updates', {}, 'maintainer');
    assert.equal(notifiedAgain.body.notified.length, 0, '同一批自动更新不重复告知');

    // 通知与 SLA
    const notifications = await callJson('/api/notifications');
    assert.equal(notifications.status, 200);
    assert.ok(notifications.body.notifications.length >= 1);
    assert.ok(notifications.body.notifications.every((entry) => entry.subject && entry.body && entry.channel));
    const escalate = await postJson('/api/notifications/escalate', {}, 'maintainer');
    assert.equal(escalate.status, 200);
    assert.ok(Array.isArray(escalate.body.reminded));
    assert.ok(Array.isArray(escalate.body.escalated));

    // 缺口报告投影带上全量扫描差异字段（本工作区未跑全量扫描时为 null）
    const gapReport = await callJson('/api/gap-report');
    assert.equal(gapReport.status, 200);
    assert.ok(Array.isArray(gapReport.body.gaps));
    assert.ok('gap_diff' in gapReport.body);

    // 联合检索：远程不可用时降级，本地引用保留
    const joint = await callJson(`/api/query/joint?q=${encodeURIComponent('颠簸路面底盘异响怎么排查？')}&llm=0`);
    assert.equal(joint.status, 200);
    assert.ok(Array.isArray(joint.body.citations));
    assert.ok(joint.body.citations.length >= 1);
    assert.ok(joint.body.citations.every((citation) => citation.source === 'local' || citation.source === 'remote'));
    if (joint.body.degraded) assert.ok(joint.body.fallback_reason);
    assert.ok(joint.body.counts);
    const agentJoint = await callJson(`/api/query/agent?q=${encodeURIComponent('颠簸路面底盘异响怎么排查？')}&llm=0&joint=1`);
    assert.equal(agentJoint.status, 200);
    assert.ok(agentJoint.body.sources.local >= 0);
    assert.ok(agentJoint.body.sources.remote >= 0);

    // 远程内容替换：manual 兜底走 sync/ingest/scan，且系统用户独占
    const ragOwner = await postJson('/api/rag/replace', { content_class: 'policy' }, 'owner');
    assert.equal(ragOwner.status, 403);
    assert.equal(ragOwner.body.code, 'FORBIDDEN_ROLE');
    const ragReplace = await postJson('/api/rag/replace', {
      content_class: 'policy',
      filename: 'travel-policy-supplement.md',
      content: '# 差旅政策补充\n\n住宿上限 500 元。\n',
    }, 'maintainer');
    assert.equal(ragReplace.status, 200);
    assert.equal(ragReplace.body.ok, true);
    assert.ok(['api', 'manual'].includes(ragReplace.body.mode));
    assert.ok(Array.isArray(ragReplace.body.steps) && ragReplace.body.steps.length >= 1);

    // 7.4 远程来源废止：业务角色不可触发，系统角色留痕并给出重编译建议
    const deprecateOwner = await postJson('/api/rag/deprecate', { doc_id: 'LOCAL-x' }, 'owner');
    assert.equal(deprecateOwner.status, 403);
    const deprecate = await postJson('/api/rag/deprecate', {
      doc_id: 'LOCAL-travel-policy-supplement',
      reason: '远程政策已由新版替代',
    }, 'maintainer');
    assert.equal(deprecate.status, 200);
    assert.equal(deprecate.body.ok, true);
    assert.ok(Array.isArray(deprecate.body.deprecation.suggestion.actions));
    assert.equal(deprecate.body.deprecation.suggestion.actions[0].name, 'scan');
    const deprecations = await callJson('/api/rag/deprecations');
    assert.equal(deprecations.status, 200);
    assert.ok(deprecations.body.deprecations.length >= 1);
    const windowWithDeprecation = await callJson('/api/decision-window');
    assert.ok(Array.isArray(windowWithDeprecation.body.rag_deprecations));
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('v0.9 全量扫描：串行分片、检查点续扫、锁互斥与缺口差异投影', () => {
  const dir = makeWorkDir('wiki-rsi-fullscan-');
  try {
    const first = runFullScan(dir, { shardSize: 4, now: new Date('2026-12-20T04:10:00+08:00') });
    assert.equal(first.status, 'success');
    assert.ok(first.shards_total >= 4);
    assert.equal(first.shards_done, first.shards_total);
    assert.equal(first.pages_scanned, first.pages_total);
    assert.equal(first.stop_reason, 'completed');
    assert.equal(typeof first.elapsed_ms, 'number');
    assert.ok(first.resource.rss_mb > 0);

    const checkpoint = readFullScanCheckpoint(dir);
    assert.equal(checkpoint.shards.length, first.shards_total);

    const resumed = runFullScan(dir, { shardSize: 4, resume: true, now: new Date('2026-12-20T04:20:00+08:00') });
    assert.equal(resumed.status, 'success');
    assert.equal(resumed.pages_scanned, 0);
    assert.equal(resumed.pages_skipped, first.pages_total);
    assert.equal(resumed.gap_diff.new, 0);
    assert.equal(resumed.gap_diff.persistent, first.gaps_detected);
    assert.equal(resumed.gap_diff.resolved, 0);

    // 有效锁：后来的运行被跳过并留痕
    const lockFile = path.join(dir, 'state', 'scan.lock');
    const future = new Date(Date.now() + 30 * 60_000).toISOString();
    fs.writeFileSync(lockFile, JSON.stringify({ run_id: 'run-held', tier: 'full', acquired_at: new Date().toISOString(), expires_at: future }), 'utf8');
    const locked = runFullScan(dir, { shardSize: 4 });
    assert.equal(locked.status, 'skipped');
    assert.equal(locked.reason, 'locked');

    // 过期锁：接管并记录原因
    const expired = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(lockFile, JSON.stringify({ run_id: 'run-stale', tier: 'full', acquired_at: new Date(Date.now() - 3_600_000).toISOString(), expires_at: expired }), 'utf8');
    const takeover = runFullScan(dir, { shardSize: 4 });
    assert.equal(takeover.status, 'success');
    assert.equal(takeover.lock_takeover?.reason, 'expired');
    assert.equal(takeover.lock_takeover?.run_id, 'run-stale');

    // 页面预算触发提前收尾
    const truncated = runFullScan(dir, { shardSize: 4, maxPages: 4 });
    assert.equal(truncated.stop_reason, 'page_budget');
    assert.equal(truncated.truncated, true);

    // 结果分发：差异进入决策窗口投影
    const window = buildDecisionWindow(dir);
    assert.ok(window.gap_diff);
    assert.equal(typeof window.gap_diff.new, 'number');
    assert.equal(typeof window.gap_diff.persistent, 'number');
    assert.equal(typeof window.gap_diff.resolved, 'number');
    const countsTotal = window.counts.auto_updated + window.counts.manual_decision_required + window.counts.still_missing;
    assert.equal(countsTotal, window.items.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
