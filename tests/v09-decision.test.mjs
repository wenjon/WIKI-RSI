/**
 * v0.9 决策窗口 / 通知 / 资料请求 的集成测试（工作流核心部分）。
 * 测试统一在临时工作区里跑：ensureWork 建立沙箱与 Git 基线，结束后清理。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWork, readEvents, readJson, writeJson } from '../src/lib/state.mjs';
import { readCandidates } from '../src/lib/candidates.mjs';
import { runScan } from '../src/lib/scanner.mjs';
import { applyApprovedBatch } from '../src/lib/pageops.mjs';
import {
  AUTO_UPDATE_THRESHOLD,
  DECISION_ACTIONS,
  DECISION_STATES,
  applyDecisionAction,
  autoUpdateBoundary,
  buildDecisionWindow,
  readDecisionWindowState,
} from '../src/lib/decision-window.mjs';
import {
  CHANNELS,
  buildNotificationContent,
  escalateDueNotifications,
  notifyAutoUpdated,
  notificationConfig,
  readNotifications,
  saveNotificationConfig,
  sendNotification,
} from '../src/lib/notify.mjs';
import {
  ALLOWED_EXTENSIONS,
  MAX_UPLOAD_BYTES,
  REQUEST_STATES,
  cancelMaterialRequest,
  createMaterialRequest,
  getMaterialRequest,
  linkMaterial,
  listMaterialRequests,
  readMaterialRequests,
  uploadMaterial,
} from '../src/lib/material-request.mjs';

const HOUR = 3_600_000;

function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-decision-'));
  try {
    ensureWork(dir, { reset: true });
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeCandidate(dir, candidate) {
  writeJson(path.join(dir, 'staging', `${candidate.candidate_id}.json`), candidate);
}

function writeGaps(dir, gaps) {
  writeJson(path.join(dir, 'state', 'gaps.json'), { generated_at: '2026-12-19T00:00:00.000Z', gaps });
}

function writeBatchRecord(dir, record) {
  writeJson(path.join(dir, 'state', 'batches', `${record.batch_id}.json`), record);
}

function auditEvents(dir) {
  return readEvents(dir).filter((event) => event?.type === 'audit');
}

function assertErrorCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

function autoCandidate(overrides = {}) {
  return {
    candidate_id: 'cand-auto',
    gap_id: 'gap:auto',
    page_id: 'coolant-spec',
    gap_type: 'alias_missing',
    operation: 'ADD_ALIAS',
    proposed_value: { alias: '演示别名' },
    summary: '为「coolant-spec」新增别名「演示别名」',
    confidence: 0.95,
    status: 'applied',
    applied_batch: 'batch-demo',
    gate: { passed: true, failed_rules: [] },
    created_at: '2026-12-19T00:00:00.000Z',
    evidence: [],
    ...overrides,
  };
}

function manualCandidate(overrides = {}) {
  return {
    candidate_id: 'cand-manual',
    gap_id: 'gap:manual',
    page_id: 'coolant-spec',
    gap_type: 'alias_missing',
    operation: 'ADD_ALIAS',
    proposed_value: { alias: '手动别名' },
    summary: '为「coolant-spec」新增别名「手动别名」',
    confidence: 0.4,
    status: 'pending',
    gate: { passed: false, failed_rules: ['alias'] },
    created_at: '2026-12-19T00:00:00.000Z',
    evidence: [],
    ...overrides,
  };
}

test('决策窗口按三类状态投影，计数与候选/缺口一致', () => withWork((dir) => {
  writeCandidate(dir, autoCandidate());
  writeCandidate(dir, manualCandidate());
  writeCandidate(dir, {
    candidate_id: 'cand-rejected',
    gap_id: 'gap:rejected',
    page_id: 'coolant-spec',
    operation: 'ADD_ALIAS',
    proposed_value: { alias: '被驳回别名' },
    summary: '被驳回的候选',
    confidence: 0.5,
    status: 'rejected',
    gate: null,
    created_at: '2026-12-19T00:00:00.000Z',
    evidence: [],
  });
  writeBatchRecord(dir, {
    batch_id: 'batch-demo',
    applied_at: '2026-12-19T01:00:00.000Z',
    reviewer: 'system',
    candidate_ids: ['cand-auto'],
    changed_pages: ['coolant-spec'],
    commit: 'abc1234',
    gate: { total: 1, passed: 1, failed: 0 },
    regression: { checked: true, passed: true, regressions: [] },
    rolled_back: null,
  });
  writeGaps(dir, [
    { gap_id: 'gap:auto', gap_type: 'alias_missing', page_id: 'coolant-spec', target: '演示别名', created_at: '2026-12-19T00:00:00.000Z' },
    { gap_id: 'gap:manual', gap_type: 'alias_missing', page_id: 'coolant-spec', target: '手动别名', created_at: '2026-12-19T00:00:00.000Z' },
    { gap_id: 'gap:rejected', gap_type: 'alias_missing', page_id: 'coolant-spec', target: '被驳回别名', created_at: '2026-12-19T00:00:00.000Z' },
    { gap_id: 'gap:free', gap_type: 'coverage_gap', query: '这个页面没有覆盖的问题', created_at: '2026-12-19T00:00:00.000Z' },
  ]);

  const window = buildDecisionWindow(dir, { now: new Date('2026-12-19T01:00:00.000Z') });
  assert.deepEqual(Object.keys(window.counts).sort(), [...DECISION_STATES].sort());
  assert.equal(window.counts.auto_updated, 1);
  assert.equal(window.counts.manual_decision_required, 1);
  assert.equal(window.counts.still_missing, 2);
  assert.equal(window.items.length, 4);
  assert.equal(Object.values(window.counts).reduce((sum, value) => sum + value, 0), window.items.length);
  assert.equal(new Set(window.items.map((item) => item.id)).size, window.items.length);
  assert.equal(window.generated_at, '2026-12-19T01:00:00.000Z');

  const auto = window.items.find((item) => item.id === 'cand-auto');
  assert.equal(auto.state, 'auto_updated');
  assert.equal(auto.can_auto_update, true);
  assert.equal(auto.batch_id, 'batch-demo');
  assert.equal(auto.commit, 'abc1234');
  assert.equal(auto.rollback_available, true);
  assert.deepEqual(auto.actions, ['approve', 'reject', 'ignore']);
  assert.equal(auto.sla.due_at, '2026-12-20T00:00:00.000Z');
  assert.equal(auto.sla.overdue, false);

  const manual = window.items.find((item) => item.id === 'cand-manual');
  assert.equal(manual.state, 'manual_decision_required');
  assert.equal(manual.can_auto_update, false);
  assert.deepEqual(manual.actions, ['approve', 'reject', 'modify', 'request-material', 'ignore']);
  assert.equal(manual.gap_id, 'gap:manual');
  assert.equal(manual.operation, 'ADD_ALIAS');
  assert.equal(manual.evidence_count, 0);

  const rejectedGap = window.items.find((item) => item.id === 'gap:rejected');
  assert.equal(rejectedGap.state, 'still_missing');
  assert.equal(rejectedGap.kind, 'gap');
  // v1.0 A1（G3）：still_missing 允许 approve —— 批准后生成候选进入审核队列。
  assert.deepEqual(rejectedGap.actions, ['approve', 'request-material', 'ignore']);
  assert.equal(rejectedGap.can_auto_update, false);
  assert.equal(rejectedGap.material_request_id, null);
  assert.equal(rejectedGap.title.includes('缺少别名'), true);
}), );

test('真实扫描数据的三类计数与候选队列保持一致', () => withWork((dir) => {
  const record = runScan(dir, { tier: 'nightly', trigger: 'manual', now: new Date('2026-12-20T02:00:00+08:00') });
  assert.equal(record.status, 'success');
  const candidates = readCandidates(dir);
  const gaps = readJson(path.join(dir, 'state', 'gaps.json'), { gaps: [] }).gaps ?? [];
  assert.equal(candidates.length > 0, true, '沙箱扫描应产生候选');
  assert.equal(gaps.length > 0, true, '沙箱扫描应产生缺口');

  const window = buildDecisionWindow(dir, { now: new Date('2026-12-20T02:00:00+08:00') });
  assert.equal(window.counts.auto_updated, 0);
  assert.equal(window.counts.manual_decision_required, candidates.length);
  assert.equal(window.items.filter((item) => item.kind === 'candidate').length, candidates.length);
  const candidateGapIds = new Set(candidates.map((candidate) => candidate.gap_id).filter(Boolean));
  const expectedStillMissing = gaps.filter((gap) => !candidateGapIds.has(gap.gap_id)).length;
  assert.equal(window.counts.still_missing, expectedStillMissing);
  assert.equal(window.items.length, candidates.length + expectedStillMissing);
  for (const item of window.items) {
    assert.equal(DECISION_STATES.includes(item.state), true);
    assert.equal(typeof item.title, 'string');
    assert.equal(item.title.length > 0, true);
  }
  for (const candidate of candidates) {
    const item = window.items.find((entry) => entry.id === candidate.candidate_id);
    assert.notEqual(item, undefined);
    assert.equal(item.state, 'manual_decision_required');
    assert.equal(item.gap_id, candidate.gap_id);
    assert.equal(item.actions.includes('request-material'), true);
  }
}), );

test('已处理项不再进入窗口：忽略不留尾巴，驳回回到仍有缺失', () => withWork((dir) => {
  writeCandidate(dir, manualCandidate({ candidate_id: 'cand-ignore', gap_id: 'gap:ignore' }));
  writeCandidate(dir, manualCandidate({ candidate_id: 'cand-reject', gap_id: 'gap:reject' }));
  writeGaps(dir, [
    { gap_id: 'gap:ignore', gap_type: 'alias_missing', page_id: 'coolant-spec', created_at: '2026-12-19T00:00:00.000Z' },
    { gap_id: 'gap:reject', gap_type: 'alias_missing', page_id: 'coolant-spec', created_at: '2026-12-19T00:00:00.000Z' },
  ]);
  const first = buildDecisionWindow(dir);
  assert.equal(first.counts.manual_decision_required, 2);
  assert.equal(first.counts.still_missing, 0);

  applyDecisionAction(dir, { itemId: 'cand-ignore', action: 'ignore' });
  applyDecisionAction(dir, { itemId: 'cand-reject', action: 'reject', reason: '内容依据不足' });
  const stored = readDecisionWindowState(dir);
  assert.equal(stored.items['cand-ignore'].decision.status, 'ignore');
  assert.equal(stored.items['cand-reject'].decision.status, 'reject');
  assert.equal(stored.items['cand-reject'].decision.reason, '内容依据不足');

  const second = buildDecisionWindow(dir);
  assert.equal(second.items.some((item) => item.id === 'cand-ignore'), false);
  assert.equal(second.items.some((item) => item.id === 'gap:ignore'), false, '被忽略的缺口不应再提示');
  assert.equal(second.items.some((item) => item.id === 'cand-reject'), false);
  assert.equal(second.counts.still_missing, 1, '被驳回的候选对应缺口应回到仍有缺失');
  assert.equal(second.items.find((item) => item.id === 'gap:reject').state, 'still_missing');

  const ignoreAudit = auditEvents(dir).find((event) => event.action === 'decision.ignore');
  assert.notEqual(ignoreAudit, undefined);
  assert.equal(ignoreAudit.object, 'cand-ignore');
  assert.equal(ignoreAudit.result, 'ok');
}), );

test('G3：still_missing 缺口批准后生成候选并进入审核队列（幂等）', () => withWork((dir) => {
  writeGaps(dir, [
    { gap_id: 'gap:g3', gap_type: 'alias_missing', page_id: 'coolant-spec', target: '冷却液', created_at: '2026-12-19T00:00:00.000Z' },
  ]);
  const first = buildDecisionWindow(dir);
  const item = first.items.find((entry) => entry.id === 'gap:g3');
  assert.equal(item.state, 'still_missing');
  assert.deepEqual(item.actions, ['approve', 'request-material', 'ignore']);

  const approved = applyDecisionAction(dir, { itemId: 'gap:g3', action: 'approve', actor: 'owner' });
  assert.equal(approved.effect.candidate_created, true);
  assert.ok(approved.effect.candidate_id);
  const candidates = readCandidates(dir);
  const created = candidates.find((candidate) => candidate.candidate_id === approved.effect.candidate_id);
  assert.ok(created, '批准后候选必须落库到 staging');
  assert.equal(created.gap_id, 'gap:g3');
  assert.equal(created.operation, 'ADD_ALIAS');
  assert.equal(created.proposed_value.alias, '冷却液');
  assert.equal(created.status, 'pending');
  assert.equal(created.created_by, 'decision_approved');
  assert.equal(created.decision_ref, 'gap:g3');

  const second = buildDecisionWindow(dir);
  assert.equal(second.items.some((entry) => entry.id === 'gap:g3'), false, '缺口已转为候选，不再以 still_missing 出现');
  assert.equal(second.items.find((entry) => entry.id === approved.effect.candidate_id).state, 'manual_decision_required');

  // 批准该候选 → approved，供 apply 消费。
  const candidateApproved = applyDecisionAction(dir, { itemId: approved.effect.candidate_id, action: 'approve', actor: 'owner' });
  assert.equal(candidateApproved.effect.candidate_status, 'approved');
  assert.equal(readCandidates(dir).find((candidate) => candidate.candidate_id === approved.effect.candidate_id).status, 'approved');

  // 幂等：缺口转候选后不会再生成第二个候选；候选已 approved 时再批准也只确认不改状态。
  assert.equal(readCandidates(dir).filter((candidate) => candidate.gap_id === 'gap:g3').length, 1);
  const third = buildDecisionWindow(dir);
  assert.equal(third.items.some((entry) => entry.id === 'gap:g3'), false);
}), );

test('自动更新边界由门禁、回归与置信度三者共同决定', () => withWork((dir) => {
  assert.equal(AUTO_UPDATE_THRESHOLD, 0.9);
  assert.deepEqual(autoUpdateBoundary(dir, {
    candidate: { confidence: 0.95 },
    gate: { passed: true },
    regression: { checked: true, passed: true },
  }), { auto: true, reasons: [] });

  const lowConfidence = autoUpdateBoundary(dir, {
    candidate: { confidence: 0.7 },
    gate: { passed: true },
    regression: { checked: true, passed: true },
  });
  assert.equal(lowConfidence.auto, false);
  assert.equal(lowConfidence.reasons.some((reason) => reason.includes('置信度')), true);

  const gateFailure = autoUpdateBoundary(dir, {
    candidate: { confidence: 0.95 },
    gate: { passed: false, failed_rules: ['alias'] },
    regression: { checked: true, passed: true },
  });
  assert.equal(gateFailure.auto, false);
  assert.equal(gateFailure.reasons.some((reason) => reason.includes('自动检查没有通过')), true);
  assert.equal(gateFailure.reasons.some((reason) => reason.includes('alias')), true);

  const missingRegression = autoUpdateBoundary(dir, {
    candidate: { confidence: 0.95 },
    gate: { passed: true },
    regression: null,
  });
  assert.equal(missingRegression.auto, false);
  assert.deepEqual(missingRegression.reasons, ['缺少回归检查结果']);

  const regressionBroken = autoUpdateBoundary(dir, {
    candidate: { confidence: 0.95 },
    gate: { passed: true },
    regression: { checked: true, passed: false, regressions: [{ name: '页面数量减少' }] },
  });
  assert.equal(regressionBroken.auto, false);
  assert.equal(regressionBroken.reasons.some((reason) => reason.includes('回归检查未通过')), true);

  assert.deepEqual(autoUpdateBoundary(dir, {
    candidate: { confidence: 0.85 },
    gate: { decision: 'pass' },
    regression: { passed: true, regressions: [] },
    threshold: 0.8,
  }), { auto: true, reasons: [] });

  const noGate = autoUpdateBoundary(dir, { candidate: { confidence: 0.99 }, regression: { passed: true } });
  assert.equal(noGate.auto, false);
  assert.equal(noGate.reasons.includes('还没有自动检查结果'), true);
}), );

test('决策动作校验：不存在项、未知动作、不支持动作、驳回原因必填', () => withWork((dir) => {
  writeCandidate(dir, autoCandidate());
  writeCandidate(dir, manualCandidate());
  writeBatchRecord(dir, {
    batch_id: 'batch-demo',
    applied_at: '2026-12-19T01:00:00.000Z',
    reviewer: 'system',
    candidate_ids: ['cand-auto'],
    changed_pages: ['coolant-spec'],
    commit: 'abc1234',
    gate: { total: 1, passed: 1, failed: 0 },
    regression: { checked: true, passed: true, regressions: [] },
    rolled_back: null,
  });
  assert.deepEqual(DECISION_ACTIONS, ['approve', 'reject', 'modify', 'request-material', 'ignore']);
  assertErrorCode(() => applyDecisionAction(dir, { itemId: 'cand-not-exist', action: 'approve' }), 'NOT_FOUND');
  assertErrorCode(() => applyDecisionAction(dir, { itemId: 'cand-manual', action: 'teleport' }), 'INVALID_ACTION');
  assertErrorCode(() => applyDecisionAction(dir, { itemId: 'cand-auto', action: 'request-material' }), 'INVALID_ACTION');
  assertErrorCode(() => applyDecisionAction(dir, { itemId: 'cand-auto', action: 'modify' }), 'INVALID_ACTION');
  assertErrorCode(() => applyDecisionAction(dir, { itemId: 'cand-manual', action: 'reject' }), 'REASON_REQUIRED');
  assertErrorCode(() => applyDecisionAction(dir, { itemId: 'cand-manual', action: 'reject', reason: '   ' }), 'REASON_REQUIRED');
  assert.throws(() => applyDecisionAction(dir, { itemId: 'cand-manual', action: 'reject' }), /驳回必须填写原因/);
}), );

test('驳回已自动写入的项会回滚批次并返回 batch_id', () => withWork((dir) => {
  writeCandidate(dir, {
    candidate_id: 'cand-rollback',
    gap_id: 'gap:alias:rollback',
    page_id: 'coolant-spec',
    gap_type: 'alias_missing',
    operation: 'ADD_ALIAS',
    proposed_value: { alias: '集成测试专用别名' },
    summary: '新增别名用于验证回滚',
    confidence: 0.95,
    status: 'approved',
    created_at: '2026-12-19T00:00:00.000Z',
    evidence: [],
  });
  const batch = applyApprovedBatch(dir, {
    reviewer: '系统用户',
    regression: { checked: true, passed: true, regressions: [], metrics: [] },
  });
  assert.equal(batch.candidate_ids.includes('cand-rollback'), true);

  const window = buildDecisionWindow(dir);
  const item = window.items.find((entry) => entry.id === 'cand-rollback');
  assert.equal(item.state, 'auto_updated');
  assert.equal(item.batch_id, batch.batch_id);
  assert.equal(item.can_auto_update, true);

  const result = applyDecisionAction(dir, {
    itemId: 'cand-rollback',
    action: 'reject',
    reason: '演示驳回，验证回滚',
    actor: 'maintainer',
  });
  assert.equal(result.ok, true);
  assert.equal(result.effect.batch_id, batch.batch_id);
  assert.equal(result.item.decision.status, 'reject');
  assert.equal(result.item.decision.reason, '演示驳回，验证回滚');

  const batchRecord = readJson(path.join(dir, 'state', 'batches', `${batch.batch_id}.json`));
  assert.notEqual(batchRecord.rolled_back, null);
  assert.equal(batchRecord.rolled_back.reviewer, 'maintainer');
  assert.equal(batchRecord.rolled_back.reason, '演示驳回，验证回滚');
  const candidate = readCandidates(dir).find((entry) => entry.candidate_id === 'cand-rollback');
  assert.equal(candidate.status, 'approved');
  assert.equal(candidate.applied_batch, null);

  const events = readEvents(dir);
  assert.equal(events.some((event) => event.type === 'rollback' && event.batch_id === batch.batch_id), true);
  assert.equal(auditEvents(dir).some((event) => event.action === 'decision.reject'), true);
}), );

test('发起资料补充会创建请求并关联回决策窗口', () => withWork((dir) => {
  writeGaps(dir, [{ gap_id: 'gap:material', gap_type: 'coverage_gap', query: '这个页面没有覆盖的问题', created_at: '2026-12-19T00:00:00.000Z' }]);
  const window = buildDecisionWindow(dir, { now: new Date('2026-12-19T01:00:00.000Z') });
  assert.equal(window.counts.still_missing, 1);

  const result = applyDecisionAction(dir, {
    itemId: 'gap:material',
    action: 'request-material',
    actor: 'maintainer',
    now: new Date('2026-12-19T01:00:00.000Z'),
  });
  assert.equal(result.effect.material_request_id, 'mr-0001');

  const requests = readMaterialRequests(dir).requests;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].request_id, 'mr-0001');
  assert.equal(requests[0].status, 'notified');
  assert.equal(requests[0].gap_id, 'gap:material');
  assert.equal(requests[0].decision_item_id, 'gap:material');
  assert.equal(requests[0].history.map((entry) => entry.status).join(','), 'requested,notified');
  assert.equal(requests[0].due_at, '2026-12-20T01:00:00.000Z');

  const stored = readDecisionWindowState(dir);
  assert.equal(stored.items['gap:material'].material_request_id, 'mr-0001');
  assert.equal(stored.items['gap:material'].decision.status, 'request-material');

  const rebuilt = buildDecisionWindow(dir, { now: new Date('2026-12-19T01:00:00.000Z') });
  const item = rebuilt.items.find((entry) => entry.id === 'gap:material');
  assert.equal(item.state, 'still_missing');
  assert.equal(item.material_request_id, 'mr-0001');
  assert.equal(item.material_request_status, 'notified');

  const notifications = readNotifications(dir);
  assert.equal(notifications.some((entry) => entry.kind === 'material_request' && entry.object === 'mr-0001'), true);
  const audits = auditEvents(dir);
  assert.equal(audits.some((event) => event.action === 'decision.request-material' && event.object === 'gap:material'), true);
  assert.equal(audits.some((event) => event.action === 'material-request.create' && event.object === 'mr-0001'), true);
}), );

test('通知配置：邮件必选，IM 默认关闭且可配置', () => withWork((dir) => {
  assert.deepEqual(CHANNELS, ['email', 'im']);
  const initial = notificationConfig(dir);
  assert.equal(initial.channels.email.enabled, true);
  assert.equal(initial.channels.im.enabled, false);
  assert.equal(initial.sla_hours, 24);
  assert.equal(initial.escalate_after_hours, 48);
  assert.notEqual(initial.channels.email.to, null);

  const saved = saveNotificationConfig(dir, {
    channels: { email: { enabled: false, to: 'owner@wiki-rsi.local' }, im: { enabled: true, to: '维护群' } },
    sla_hours: 12,
    escalate_after_hours: 36,
    escalate_to: 'leader@wiki-rsi.local',
  });
  assert.equal(saved.channels.email.enabled, true, '邮件是必选通道，不允许关闭');
  assert.equal(saved.channels.email.to, 'owner@wiki-rsi.local');
  assert.equal(saved.channels.im.enabled, true);
  assert.equal(saved.channels.im.to, '维护群');
  assert.equal(saved.escalate_after_hours >= saved.sla_hours, true);
  assert.equal(saved.escalate_to, 'leader@wiki-rsi.local');
  assert.deepEqual(notificationConfig(dir), saved);

  const email = sendNotification(dir, { channel: 'email', subject: '测试邮件', body: '正文', kind: 'info', object: 'demo' });
  assert.equal(email.ok, true);
  assert.equal(email.notification.channel, 'email');
  assert.equal(email.notification.status, 'sent');
  assert.equal(email.notification.notification_id, 'ntf-0001');

  const im = sendNotification(dir, { channel: 'im', subject: '测试消息', body: '正文', kind: 'info', object: 'demo' });
  assert.equal(im.ok, true);
  assert.equal(im.notification.to, '维护群');

  saveNotificationConfig(dir, { channels: { im: { enabled: false } } });
  const imOff = sendNotification(dir, { channel: 'im', subject: '测试消息', body: '正文', kind: 'info', object: 'demo' });
  assert.equal(imOff.ok, false);
  assert.equal(imOff.notification.error.code, 'CHANNEL_DISABLED');
  assert.equal(imOff.notification.status, 'failed');

  const invalid = sendNotification(dir, { channel: 'fax', subject: '测试传真', body: '正文', kind: 'info', object: 'demo' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.notification.error.code, 'INVALID_CHANNEL');
}), );

test('通知发送失败不抛错，返回 ok:false 并记录原因', () => withWork((dir) => {
  const throwing = sendNotification(dir, {
    channel: 'email',
    subject: '测试邮件',
    body: '正文',
    kind: 'info',
    object: 'demo-1',
    transport: () => { throw new Error('邮件服务暂时不可用'); },
  });
  assert.equal(throwing.ok, false);
  assert.equal(throwing.notification.error.message, '邮件服务暂时不可用');
  assert.equal(throwing.notification.status, 'failed');

  const rejecting = sendNotification(dir, {
    channel: 'email',
    subject: '测试邮件',
    body: '正文',
    kind: 'info',
    object: 'demo-2',
    transport: () => ({ ok: false, error: '模拟发送失败' }),
  });
  assert.equal(rejecting.ok, false);
  assert.equal(rejecting.notification.error.message, '模拟发送失败');

  let captured = null;
  const capturing = sendNotification(dir, {
    channel: 'email',
    subject: '测试邮件',
    body: '正文',
    kind: 'info',
    object: 'demo-3',
    transport: (payload) => {
      captured = payload;
      return { ok: true, transport: 'mock' };
    },
  });
  assert.equal(capturing.ok, true);
  assert.equal(capturing.notification.transport, 'mock');
  assert.equal(captured.to, 'maintainer@wiki-rsi.local');

  const records = readNotifications(dir);
  assert.equal(records.length, 3);
  assert.equal(records.every((record) => typeof record.notification_id === 'string'), true);
  assert.equal(new Set(records.map((record) => record.notification_id)).size, 3);
}), );

test('平白话术模板覆盖六类通知且不含技术术语', () => withWork((dir) => {
  const banned = ['RAG', '向量', '嵌入', 'ETL', '向量化', 'embedding'];
  const kinds = ['decision_required', 'material_request', 'sla_reminder', 'escalation', 'claimed', 'auto_updated'];
  for (const kind of kinds) {
    const content = buildNotificationContent(kind, {
      title: '空调控制说明',
      due_at: '2026-12-21T00:00:00.000Z',
      hours_pending: 30,
      owner: 'owner',
      batch_id: 'batch-2026',
      actor: 'maintainer',
      changed_pages: ['coolant-spec'],
    });
    assert.equal(typeof content.subject, 'string');
    assert.equal(content.subject.startsWith('【'), true, `${kind} 的标题应带统一前缀`);
    assert.equal(content.subject.includes('空调控制说明'), true);
    assert.equal(typeof content.body, 'string');
    assert.equal(content.body.length > 20, true);
    for (const word of banned) {
      assert.equal(content.subject.includes(word), false, `${kind} 的标题不应出现技术术语 ${word}`);
      assert.equal(content.body.includes(word), false, `${kind} 的正文不应出现技术术语 ${word}`);
    }
  }
  const decision = buildNotificationContent('decision_required', { title: '示例', due_at: '2026-12-21T00:00:00.000Z' });
  assert.equal(decision.body.includes('截止时间'), true);
  assert.equal(decision.body.includes('不处理会怎样'), true);
  const auto = buildNotificationContent('auto_updated', { title: '示例', batch_id: 'batch-1' });
  assert.equal(auto.body.includes('不需要您逐条批准'), true);
  const material = buildNotificationContent('material_request', { title: '示例', description: '缺少说明' });
  assert.equal(material.body.includes('缺少的内容'), true);
  assert.equal(material.body.includes('不处理会怎样'), true);
}), );

test('超时提醒与升级通知：计数、去重与审计', () => withWork((dir) => {
  saveNotificationConfig(dir, { escalate_to: 'leader@wiki-rsi.local' });
  const now = new Date('2026-12-21T00:00:00.000Z');
  writeCandidate(dir, manualCandidate({
    candidate_id: 'cand-old',
    gap_id: 'gap:old',
    created_at: new Date(now.getTime() - 60 * HOUR).toISOString(),
  }));
  writeCandidate(dir, manualCandidate({
    candidate_id: 'cand-late',
    gap_id: 'gap:late',
    created_at: new Date(now.getTime() - 30 * HOUR).toISOString(),
  }));
  writeCandidate(dir, autoCandidate({
    candidate_id: 'cand-auto-old',
    gap_id: 'gap:auto-old',
    created_at: new Date(now.getTime() - 60 * HOUR).toISOString(),
  }));
  writeBatchRecord(dir, {
    batch_id: 'batch-demo',
    applied_at: '2026-12-19T01:00:00.000Z',
    reviewer: 'system',
    candidate_ids: ['cand-auto-old'],
    changed_pages: ['coolant-spec'],
    commit: 'abc1234',
    gate: { total: 1, passed: 1, failed: 0 },
    regression: { checked: true, passed: true, regressions: [] },
    rolled_back: null,
  });

  const escalatedRequest = createMaterialRequest(dir, {
    title: '很早就该给的资料',
    owner: 'owner',
    now: new Date(now.getTime() - 60 * HOUR),
  });
  const remindedRequest = createMaterialRequest(dir, {
    title: '刚超时的资料',
    owner: 'maintainer',
    now: new Date(now.getTime() - 30 * HOUR),
  });
  assert.equal(escalatedRequest.request.request_id, 'mr-0001');
  assert.equal(remindedRequest.request.request_id, 'mr-0002');

  const before = readNotifications(dir).length;
  const first = escalateDueNotifications(dir, { now, slaHours: 24, escalateAfterHours: 48 });
  assert.equal(first.escalated.length, 2, '60 小时未处理的决策项与资料请求各一条升级');
  assert.deepEqual(new Set(first.escalated.map((entry) => entry.object)), new Set(['decision:cand-old', 'material:mr-0001']));
  assert.equal(first.reminded.length, 2, '30 小时未处理的决策项与资料请求各一条提醒');
  assert.deepEqual(new Set(first.reminded.map((entry) => entry.object)), new Set(['decision:cand-late', 'material:mr-0002']));
  assert.equal(first.escalated.some((entry) => entry.object === 'decision:cand-auto-old'), false, '自动更新项只告知不催办');
  assert.equal(first.escalated[0].to, 'leader@wiki-rsi.local', '升级通知发给上级');
  assert.equal(first.reminded[0].to, 'maintainer@wiki-rsi.local');

  const afterFirst = readNotifications(dir);
  assert.equal(afterFirst.length, before + 4);
  assert.equal(afterFirst.filter((entry) => entry.kind === 'escalation').length >= 1, true);
  assert.equal(afterFirst.filter((entry) => entry.kind === 'sla_reminder').length >= 2, true);

  const second = escalateDueNotifications(dir, { now, slaHours: 24, escalateAfterHours: 48 });
  assert.equal(second.escalated.length, 0);
  assert.equal(second.reminded.length, 0);
  assert.equal(readNotifications(dir).length, afterFirst.length, '同一对象同类通知不重复发送');

  const audits = auditEvents(dir);
  assert.equal(audits.filter((event) => event.action === 'notify.escalation').length, 2);
  assert.equal(audits.filter((event) => event.action === 'notify.sla_reminder').length, 2);
  assert.equal(audits.every((event) => typeof event.object === 'string'), true);
}), );

test('自动更新只发告知：每条只告知一次，对象键与界面约定一致', () => withWork((dir) => {
  writeCandidate(dir, autoCandidate());
  writeCandidate(dir, manualCandidate());
  writeBatchRecord(dir, {
    batch_id: 'batch-demo',
    applied_at: '2026-12-19T01:00:00.000Z',
    reviewer: 'system',
    candidate_ids: ['cand-auto'],
    changed_pages: ['coolant-spec'],
    commit: 'abc1234',
    gate: { total: 1, passed: 1, failed: 0 },
    regression: { checked: true, passed: true, regressions: [] },
    rolled_back: null,
  });
  const now = new Date('2026-12-19T02:00:00.000Z');
  const first = notifyAutoUpdated(dir, { now });
  assert.equal(first.notified.length, 1, '只有已自动更新的项需要告知，待决策项不发告知');
  assert.equal(first.notified[0].id, 'cand-auto');
  assert.equal(first.notified[0].batch_id, 'batch-demo');
  assert.equal(first.notified[0].object, 'auto:cand-auto:batch-demo');
  assert.equal(first.notified[0].ok, true);
  const records = readNotifications(dir);
  assert.equal(records.some((entry) => entry.kind === 'auto_updated' && entry.object === 'auto:cand-auto:batch-demo'), true);

  const second = notifyAutoUpdated(dir, { now });
  assert.equal(second.notified.length, 0, '同一批次已告知过就不再重复');
  assert.equal(readNotifications(dir).length, records.length);
  assert.equal(auditEvents(dir).filter((event) => event.action === 'notify.auto_update').length, 1);
}), );

test('资料请求状态机：创建→通知→上传→校验→关联，取消路径', () => withWork((dir) => {
  const created = createMaterialRequest(dir, {
    title: '补充空调控制说明',
    description: '缺少控制逻辑说明',
    owner: 'owner',
    actor: 'maintainer',
    now: new Date('2026-12-19T00:00:00.000Z'),
  });
  assert.equal(created.request.request_id, 'mr-0001');
  assert.equal(created.request.status, 'notified');
  assert.equal(created.request.owner, 'owner');
  assert.equal(created.request.created_by, 'maintainer');
  assert.equal(REQUEST_STATES.includes(created.request.status), true);
  assert.deepEqual(created.request.history.map((entry) => entry.status), ['requested', 'notified']);

  const content = Buffer.from('# 空调控制说明\n\n压缩机在低温环境下自动降功率。', 'utf8');
  const uploaded = uploadMaterial(dir, { requestId: 'mr-0001', filename: '空调控制说明.md', content, actor: 'owner' });
  assert.equal(uploaded.request.status, 'validating');
  assert.equal(uploaded.validation.valid, true);
  const checkNames = uploaded.validation.checks.map((check) => check.name);
  assert.equal(checkNames.includes('文件类型'), true);
  assert.equal(checkNames.includes('文件大小'), true);
  assert.equal(checkNames.includes('文件内容'), true);
  assert.equal(uploaded.request.upload.sha256, crypto.createHash('sha256').update(content).digest('hex'));
  assert.equal(fs.existsSync(path.join(dir, uploaded.request.upload.stored_path)), true);
  assert.equal(uploaded.request.upload.stored_path.startsWith('uploads/mr-0001'), true);
  assert.equal(uploaded.request.upload.content_review.includes('后续由周期扫描或手动扫描发现'), true);

  const linked = linkMaterial(dir, {
    requestId: 'mr-0001',
    syncResult: { ok: true, pages: ['coolant-spec'] },
    ingestResult: { ok: true, docs: 1 },
    actor: 'system',
  });
  assert.equal(linked.request.status, 'linked');
  assert.equal(linked.request.link.sync_result.ok, true);
  assert.equal(linked.request.history.at(-1).status, 'linked');

  assertErrorCode(() => uploadMaterial(dir, { requestId: 'mr-0001', filename: '再来一份.md', content }), 'INVALID_STATE');
  assertErrorCode(() => linkMaterial(dir, { requestId: 'mr-0001' }), 'INVALID_STATE');

  const toCancel = createMaterialRequest(dir, { title: '不再需要的资料', owner: 'owner' });
  const cancelled = cancelMaterialRequest(dir, { requestId: toCancel.request.request_id, reason: '暂时不需要', actor: 'maintainer' });
  assert.equal(cancelled.request.status, 'cancelled');
  assert.equal(cancelled.request.cancel.reason, '暂时不需要');
  assertErrorCode(() => uploadMaterial(dir, { requestId: toCancel.request.request_id, filename: 'x.md', content }), 'INVALID_STATE');
  assertErrorCode(() => linkMaterial(dir, { requestId: toCancel.request.request_id }), 'INVALID_STATE');
  assertErrorCode(() => cancelMaterialRequest(dir, { requestId: toCancel.request.request_id }), 'INVALID_STATE');

  const audits = auditEvents(dir);
  for (const action of ['material-request.create', 'material.upload', 'material.validate', 'material.link', 'material-request.cancel']) {
    assert.equal(audits.some((event) => event.action === action), true, `应记录审计动作 ${action}`);
  }
  for (const event of audits) {
    assert.equal(typeof event.actor, 'string');
    assert.equal(typeof event.role, 'string');
    assert.equal(typeof event.object, 'string');
  }
}), );

test('上传校验：白名单、大小、空文件、内容嗅探与文件名净化', () => withWork((dir) => {
  const created = createMaterialRequest(dir, { title: '待补充资料', owner: 'owner' });
  const requestId = created.request.request_id;

  assertErrorCode(() => uploadMaterial(dir, { requestId, filename: '说明.txt', content: Buffer.from('文本') }), 'UNSUPPORTED_TYPE');
  assertErrorCode(() => uploadMaterial(dir, { requestId, filename: '空.md', content: Buffer.alloc(0) }), 'EMPTY_FILE');
  const tooLarge = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61);
  assertErrorCode(() => uploadMaterial(dir, { requestId, filename: '大文件.md', content: tooLarge }), 'TOO_LARGE');
  assert.throws(
    () => uploadMaterial(dir, { requestId, filename: '伪装的.docx', content: Buffer.from('这不是压缩包内容') }),
    (error) => {
      assert.equal(error.code, 'VALIDATION_FAILED');
      assert.equal(error.validation.valid, false);
      assert.equal(error.validation.checks.some((check) => check.name === '文件内容' && check.ok === false), true);
      return true;
    },
  );
  assert.equal(getMaterialRequest(dir, requestId).status, 'notified', '失败的上传不改变请求状态');

  const traversal = uploadMaterial(dir, { requestId, filename: '../../evil.md', content: Buffer.from('# 净化后的内容', 'utf8'), actor: 'owner' });
  assert.equal(traversal.request.status, 'validating');
  assert.equal(path.basename(traversal.request.upload.stored_path), 'evil.md');
  assert.equal(path.dirname(traversal.request.upload.stored_path).split(path.sep).join('/'), `uploads/${requestId}`);
  assert.equal(traversal.request.upload.stored_path.includes('..'), false);

  const pdf = createMaterialRequest(dir, { title: '待补充 PDF', owner: 'owner' });
  const pdfUpload = uploadMaterial(dir, {
    requestId: pdf.request.request_id,
    filename: '规格书.pdf',
    content: Buffer.from('%PDF-1.4\n% 测试用', 'utf8'),
  });
  assert.equal(pdfUpload.validation.valid, true);

  const base64Request = createMaterialRequest(dir, { title: '待补充 base64', owner: 'owner' });
  const raw = '# base64 上传\n\n内容';
  const base64Upload = uploadMaterial(dir, {
    requestId: base64Request.request.request_id,
    filename: 'base64说明.md',
    content: Buffer.from(raw, 'utf8').toString('base64'),
  });
  assert.equal(base64Upload.request.upload.sha256, crypto.createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex'));

  assert.equal(ALLOWED_EXTENSIONS.includes('md'), true);
  assert.equal(ALLOWED_EXTENSIONS.includes('exe'), false);
  const files = readMaterialRequests(dir).requests;
  assert.equal(files.every((request) => request.status !== 'uploaded'), true, '上传后应直接进入 validating 而不是停在 uploaded');
}), );

test('双视角隔离：system 看全部，business 只看自己的请求', () => withWork((dir) => {
  createMaterialRequest(dir, { title: '业务用户的资料 A', owner: 'owner' });
  createMaterialRequest(dir, { title: '维护者的资料 B', owner: 'maintainer' });
  createMaterialRequest(dir, { title: '业务用户的资料 C', owner: 'owner' });

  const systemView = listMaterialRequests(dir, { view: 'system' });
  assert.equal(systemView.length, 3);
  assert.equal(listMaterialRequests(dir).length, 3);
  const ownerView = listMaterialRequests(dir, { view: 'business', actor: 'owner' });
  assert.equal(ownerView.length, 2);
  assert.equal(ownerView.every((request) => request.owner === 'owner'), true);
  const maintainerView = listMaterialRequests(dir, { view: 'business', actor: 'maintainer' });
  assert.equal(maintainerView.length, 1);
  const defaultBusinessView = listMaterialRequests(dir, { view: 'business' });
  assert.equal(defaultBusinessView.length, 2, 'actor 为空时按缺省业务用户 owner 过滤');
}), );

test('决策窗口状态文件缺省为空，写入后字段形状符合契约', () => withWork((dir) => {
  assert.deepEqual(readDecisionWindowState(dir).items, {});
  assert.equal(typeof readDecisionWindowState(dir).version, 'number');

  writeGaps(dir, [{ gap_id: 'gap:state', gap_type: 'coverage_gap', query: '状态文件测试问题', created_at: '2026-12-19T00:00:00.000Z' }]);
  applyDecisionAction(dir, { itemId: 'gap:state', action: 'ignore' });

  const stored = readDecisionWindowState(dir);
  const item = stored.items['gap:state'];
  assert.deepEqual(Object.keys(item).sort(), ['decision', 'material_request_id', 'sla', 'state']);
  assert.equal(item.state, 'still_missing');
  assert.equal(item.decision.status, 'ignore');
  assert.equal(item.decision.reason, null);
  assert.equal(typeof item.decision.at, 'string');
  assert.equal(item.material_request_id, null);
  assert.equal(item.sla.due_at, '2026-12-20T00:00:00.000Z');
  assert.equal(typeof item.sla.hours_pending, 'number');
}), );
