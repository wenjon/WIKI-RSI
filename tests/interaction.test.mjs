import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureWork, workPaths } from '../src/lib/state.mjs';
import { recordQueryInteraction, captureNote, readInteractions, readLiveGaps, buildGapReport } from '../src/lib/interactions.mjs';
import { readCandidates } from '../src/lib/candidates.mjs';
import { recordReview } from '../src/lib/review.mjs';
import { applyApprovedBatch } from '../src/lib/pageops.mjs';

function makeWorkDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-interaction-'));
  fs.rmSync(dir, { recursive: true, force: true });
  ensureWork(dir);
  return dir;
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('高置信提问写入交互日志，不制造缺口', () => {
  const workDir = makeWorkDir();
  try {
    const result = recordQueryInteraction(workDir, {
      text: '颠簸路面底盘异响怎么排查？',
      actor: '张工',
    });
    assert.equal(result.result.coverage_gap, false);
    assert.equal(result.interaction.type, 'query');
    assert.equal(result.interaction.actor, '张工');
    assert.equal(result.interaction.query, '颠簸路面底盘异响怎么排查？');
    assert.equal(result.gap, null);

    const interactions = readInteractions(workDir);
    assert.equal(interactions.length, 1);
    assert.equal(interactions[0].result.coverage_gap, false);
    assert.equal(readLiveGaps(workDir).length, 0);
  } finally {
    cleanup(workDir);
  }
});

test('低置信提问自动进入缺口报告，并对重复提问去重', () => {
  const workDir = makeWorkDir();
  try {
    const first = recordQueryInteraction(workDir, { text: '12V 蓄电池亏电怎么排查', actor: '王工' });
    assert.equal(first.result.coverage_gap, true);
    assert.ok(first.gap);
    assert.equal(first.gap.gap_type, 'coverage_gap');
    assert.equal(first.gap.source, 'interaction');
    assert.equal(first.gap.interaction_id, first.interaction.interaction_id);

    const report = buildGapReport(workDir).find((gap) => gap.gap_id === first.gap.gap_id);
    assert.ok(report);
    assert.ok(report.what);
    assert.ok(report.why);
    assert.ok(report.suggestion);
    assert.equal(report.status, 'open');

    const second = recordQueryInteraction(workDir, { text: '12V 蓄电池亏电怎么排查', actor: '王工' });
    assert.equal(second.gap.gap_id, first.gap.gap_id);
    assert.equal(second.gap.occurrences, 2);
    assert.equal(readLiveGaps(workDir).length, 1);
    assert.equal(readInteractions(workDir).length, 2);
  } finally {
    cleanup(workDir);
  }
});

test('追问继承父交互并与父问题一起检索', () => {
  const workDir = makeWorkDir();
  try {
    const parent = recordQueryInteraction(workDir, { text: 'SOC 估算偏低时如何排查', actor: '李工' });
    const followup = recordQueryInteraction(workDir, {
      type: 'followup',
      parent_id: parent.interaction.interaction_id,
      text: '那低温环境下应该先看什么？',
      actor: '李工',
    });
    assert.equal(followup.interaction.parent_id, parent.interaction.interaction_id);
    assert.equal(followup.interaction.query, 'SOC 估算偏低时如何排查\n追问：那低温环境下应该先看什么？');
    assert.equal(followup.result.query, followup.interaction.query);
  } finally {
    cleanup(workDir);
  }
});

test('工程师备注生成暂存候选，不直接写入 wiki', () => {
  const workDir = makeWorkDir();
  try {
    const captured = captureNote(workDir, {
      text: '低温充电时先触发电池预热，预热完成后再请求充电；如果 15 分钟内未达到阈值，应提示用户使用交流慢充。',
      title: '低温充电预热策略',
      actor: '赵工',
    });
    assert.equal(captured.candidate.operation, 'CREATE_PAGE');
    assert.equal(captured.candidate.status, 'pending');
    assert.equal(captured.candidate.gate.passed, true);
    assert.equal(captured.candidate.proposed_value.page.status, 'draft');
    assert.equal(captured.candidate.evidence[0].kind, 'interaction');
    assert.equal(captured.candidate.evidence[0].interaction_id, captured.interaction.interaction_id);
    assert.equal(captured.candidate.risk, 'high');
    assert.equal(readCandidates(workDir).length, 1);
    assert.equal(fs.existsSync(path.join(workPaths(workDir).wiki, `${captured.candidate.proposed_value.page.id}.md`)), false);

    const gap = readLiveGaps(workDir).find((item) => item.gap_id === captured.gap.gap_id);
    assert.equal(gap.gap_type, 'engineer_note');
    assert.ok(gap.context.candidate_id);
    assert.equal(interactionsText(workDir).includes('低温充电预热策略'), true);
  } finally {
    cleanup(workDir);
  }
});

test('工程师备注可追加到已有页面，并生成 APPEND_SECTION 候选', () => {
  const workDir = makeWorkDir();
  try {
    const captured = captureNote(workDir, {
      page_id: 'can-bus-timeout',
      text: '补充：如果 0x7E0 持续无响应，先检查终端电阻与总线休眠状态，再复现 30 分钟压力测试。',
      actor: '周工',
    });
    assert.equal(captured.candidate.operation, 'APPEND_SECTION');
    assert.equal(captured.candidate.page_id, 'can-bus-timeout');
    assert.equal(captured.candidate.gate.passed, true);
    assert.equal(captured.candidate.proposed_value.section, '工程师备注');
    assert.equal(captured.candidate.proposed_value.body.includes('0x7E0'), true);
    assert.equal(fs.readFileSync(path.join(workPaths(workDir).wiki, 'can-bus-timeout.md'), 'utf8').includes('0x7E0'), false);
  } finally {
    cleanup(workDir);
  }
});

test('捕获候选经审核后写入 Markdown 并提交 Git', () => {
  const workDir = makeWorkDir();
  try {
    const captured = captureNote(workDir, {
      text: '热失控报警后应先降功率并请求电池冷却，随后在 5 分钟内完成高压下电确认。',
      title: '热失控后降功率策略',
      actor: '审核前工程师',
    });
    recordReview(workDir, captured.candidate.candidate_id, {
      verdict: 'approve',
      reviewer: '测试审核人',
    });
    const batch = applyApprovedBatch(workDir, { reviewer: '测试审核人' });
    assert.equal(batch.changed_pages.length, 1);
    assert.ok(batch.commit);
    const file = path.join(workPaths(workDir).wiki, `${captured.candidate.proposed_value.page.id}.md`);
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.readFileSync(file, 'utf8').includes('热失控报警后应先降功率'), true);
    assert.equal(readCandidates(workDir)[0].status, 'applied');
  } finally {
    cleanup(workDir);
  }
});

test('APPEND_SECTION 审核后追加工程师备注，变更记录仍完整', () => {
  const workDir = makeWorkDir();
  try {
    const captured = captureNote(workDir, {
      page_id: 'can-bus-timeout',
      text: '补充：如果 0x7E0 持续无响应，先检查终端电阻与总线休眠状态，再复现 30 分钟压力测试。',
      actor: '追加测试工程师',
    });
    assert.equal(captured.candidate.operation, 'APPEND_SECTION');
    recordReview(workDir, captured.candidate.candidate_id, {
      verdict: 'approve',
      reviewer: '测试审核人',
    });
    const batch = applyApprovedBatch(workDir, { reviewer: '测试审核人' });
    assert.deepEqual(batch.changed_pages, ['can-bus-timeout']);
    const body = fs.readFileSync(path.join(workPaths(workDir).wiki, 'can-bus-timeout.md'), 'utf8');
    assert.equal(body.includes('## 工程师备注'), true);
    assert.equal(body.includes('0x7E0'), true);
    assert.equal(body.split('## 变更记录').length - 1, 1);
    assert.ok(body.indexOf('## 工程师备注') < body.indexOf('## 变更记录'));
    assert.equal(body.includes(`候选 ${captured.candidate.candidate_id}`), true);
    assert.equal(readCandidates(workDir).find((item) => item.candidate_id === captured.candidate.candidate_id).status, 'applied');
  } finally {
    cleanup(workDir);
  }
});

test('交互 API：提问日志、实时缺口与备注捕获闭环', async () => {
  const workDir = makeWorkDir();
  const port = 8901;
  const child = spawn(process.execPath, ['src/commands/serve.mjs', '--port', String(port), '--work', workDir], {
    cwd: path.resolve('.'),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    await waitForServer(child, port);
    const base = `http://127.0.0.1:${port}`;
    const queryResponse = await fetch(`${base}/api/interactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'query', text: '12V 蓄电池亏电怎么排查', actor: 'HTTP 工程师' }),
    });
    assert.equal(queryResponse.status, 200);
    const queryData = await queryResponse.json();
    assert.equal(queryData.result.coverage_gap, true);
    assert.ok(queryData.gap.gap_id);

    const captureResponse = await fetch(`${base}/api/interactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'note',
        title: '充电口盖应急开启',
        text: '充电口盖无法电动开启时，使用前舱右侧的应急拉线，拉动后保持 2 秒再松手。',
      }),
    });
    assert.equal(captureResponse.status, 200);
    const captureData = await captureResponse.json();
    assert.equal(captureData.candidate.operation, 'CREATE_PAGE');

    const interactionsResponse = await fetch(`${base}/api/interactions`).then((response) => response.json());
    assert.equal(interactionsResponse.interactions.length, 2);
    assert.equal(interactionsResponse.live_gaps.length, 2);

    const state = await fetch(`${base}/api/state`).then((response) => response.json());
    assert.equal(state.counts.interactions, 2);
    assert.equal(state.counts.live_gaps, 2);
    assert.ok(state.gap_report.some((gap) => gap.gap_type === 'coverage_gap'));
    assert.ok(state.gap_report.some((gap) => gap.gap_type === 'engineer_note'));

    const badResponse = await fetch(`${base}/api/interactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'bogus', text: 'x' }),
    });
    assert.equal(badResponse.status, 400);
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    cleanup(workDir);
  }
});

function interactionsText(workDir) {
  return readInteractions(workDir).map((item) => `${item.title ?? ''}\n${item.text}`).join('\n');
}

function waitForServer(child, port) {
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
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务器提前退出 (${code}): ${output}`));
    });
  });
}
