import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork, workPaths } from '../lib/state.mjs';
import { parseArgs, printTable } from '../lib/cli.mjs';
import {
  getPolicyStatus, proposePolicy, proposeAutoPolicy, validatePolicyCandidate, acceptPolicy,
  listPolicyVersions, readPolicyCandidates,
} from '../lib/policy.mjs';

function usage() {
  return [
    '用法: npm run policy -- <子命令> [参数]',
    '  status [--json] [--work <dir>]',
    '  list [--json] [--work <dir>]',
    '  propose --changes \'{"query":{"coverage_threshold":0.12}}\' [--rationale <说明>] [--author <作者>]',
    '  propose --auto [--work <dir>]',
    '  validate --candidate <policy_id> [--work <dir>]',
    '  accept --candidate <policy_id> [--reviewer <审核人>] [--work <dir>]',
  ].join('\n');
}

function printSummary(status) {
  const active = status.active;
  console.log(`生效策略: ${active.policy_id}（修订 ${active.revision}，父版本 ${active.parent_id ?? '无'}，激活于 ${active.activated_at ?? '未知'}）`);
  console.log('配置:');
  printTable([
    { key: 'query.coverage_threshold', value: active.config.query.coverage_threshold },
    { key: 'review.auto_threshold', value: active.config.review.auto_threshold },
    { key: 'review.auto_risks', value: active.config.review.auto_risks.join(',') },
    { key: 'review.reject_gate_failed', value: active.config.review.reject_gate_failed },
    { key: 'confidence.weights', value: JSON.stringify(active.config.confidence.weights) },
    { key: 'candidates.limits', value: `${active.config.candidates.max_candidates}/${active.config.candidates.per_type_limit}` },
    { key: 'gates.limits', value: `${active.config.gates.max_per_page}/${active.config.gates.max_batch}/${active.config.gates.note_min_length}` },
  ], [
    { label: '参数', get: (row) => row.key },
    { label: '值', get: (row) => row.value },
  ]);
  console.log(`宪法层: ${status.constitution.constitution_id}（${status.constitution.checksum}）`);
  console.log(`冻结验证集: ${status.validation_set.queries} 条查询 + ${status.validation_set.review_cases} 条审核用例（${status.validation_set.checksum}）`);
  if (status.candidates.length) {
    console.log('候选策略:');
    printTable(status.candidates, [
      { label: '候选', get: (row) => row.policy_id },
      { label: '修订', get: (row) => row.revision },
      { label: '状态', get: (row) => row.status },
      { label: '验证', get: (row) => (row.validation ? `${row.validation.accepted ? '通过' : '拒绝'} ${row.validation.score_before}→${row.validation.score_after}` : '未验证') },
      { label: '说明', get: (row) => row.rationale },
    ]);
  } else {
    console.log('候选策略: 无');
  }
}

async function main() {
  const { positional, flags } = parseArgs();
  const command = positional[0] ?? 'status';
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  const asJson = flags.json === true;
  ensureWork(workDir, { reset: false });
  const p = workPaths(workDir);

  if (command === 'status') {
    const status = getPolicyStatus(workDir);
    if (asJson) console.log(JSON.stringify(status, null, 2));
    else printSummary(status);
    return;
  }

  if (command === 'list') {
    const versions = listPolicyVersions(workDir).map((pack) => ({
      policy_id: pack.policy_id,
      parent_id: pack.parent_id,
      revision: pack.revision,
      status: pack.status,
      activated_at: pack.activated_at,
      rationale: pack.rationale,
    }));
    const candidates = readPolicyCandidates(workDir).map((candidate) => ({
      policy_id: candidate.policy_id,
      parent_id: candidate.parent_id,
      revision: candidate.revision,
      status: candidate.status,
      created_at: candidate.created_at,
      rationale: candidate.rationale,
    }));
    if (asJson) {
      console.log(JSON.stringify({ versions, candidates }, null, 2));
    } else {
      console.log('策略版本:');
      printTable(versions, [
        { label: '版本', get: (row) => row.policy_id },
        { label: '修订', get: (row) => row.revision },
        { label: '状态', get: (row) => row.status },
        { label: '说明', get: (row) => row.rationale ?? '' },
      ]);
      console.log('候选:');
      if (candidates.length) {
        printTable(candidates, [
          { label: '候选', get: (row) => row.policy_id },
          { label: '修订', get: (row) => row.revision },
          { label: '状态', get: (row) => row.status },
          { label: '说明', get: (row) => row.rationale ?? '' },
        ]);
      } else {
        console.log('无');
      }
    }
    return;
  }

  if (command === 'propose') {
    if (flags.auto === true) {
      const result = proposeAutoPolicy(workDir, {
        author: typeof flags.author === 'string' ? flags.author : 'policy:auto',
      });
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (!result.proposed) {
        console.log(`未生成候选：${result.reason}（已评估 ${result.evaluated.length} 个参数变体）`);
        return;
      }
      const candidate = result.proposed;
      console.log(`已生成候选 ${candidate.policy_id}：${candidate.rationale}`);
      console.log(`候选文件: ${path.join(p.policyCandidatesDir, `${candidate.policy_id}.json`)}`);
      return;
    }
    if (typeof flags.changes !== 'string') {
      process.stderr.write(`错误：propose 需要 --changes <JSON> 或 --auto\n${usage()}\n`);
      process.exitCode = 1;
      return;
    }
    let changes;
    try {
      changes = JSON.parse(flags.changes);
    } catch {
      process.stderr.write('错误：--changes 必须是合法 JSON 对象\n');
      process.exitCode = 1;
      return;
    }
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      process.stderr.write('错误：--changes 必须是 JSON 对象\n');
      process.exitCode = 1;
      return;
    }
    const candidate = proposePolicy(workDir, {
      changes,
      rationale: typeof flags.rationale === 'string' ? flags.rationale : '',
      author: typeof flags.author === 'string' ? flags.author : 'engineer',
    });
    if (asJson) {
      console.log(JSON.stringify(candidate, null, 2));
      return;
    }
    console.log(`已生成策略候选 ${candidate.policy_id}（父版本 ${candidate.parent_id}，修订 ${candidate.revision}）`);
    console.log(`候选文件: ${path.join(p.policyCandidatesDir, `${candidate.policy_id}.json`)}`);
    return;
  }

  if (command === 'validate' || command === 'accept') {
    const candidateId = typeof flags.candidate === 'string' ? flags.candidate.trim() : '';
    if (!candidateId) {
      process.stderr.write(`错误：${command} 需要 --candidate <policy_id>\n${usage()}\n`);
      process.exitCode = 1;
      return;
    }
    if (command === 'validate') {
      const result = validatePolicyCandidate(workDir, candidateId);
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const compare = result.validation?.compare;
      console.log(`策略候选 ${candidateId}: ${result.status}${compare ? `（验证得分 ${compare.score_before} → ${compare.score_after}）` : ''}`);
      if (compare?.reasons?.length) {
        for (const reason of compare.reasons) console.log(`- ${reason}`);
      }
      if (result.validation?.reasons?.length) {
        for (const reason of result.validation.reasons) console.log(`- ${reason}`);
      }
      if (result.status === 'rejected') process.exitCode = 1;
      return;
    }
    const result = acceptPolicy(workDir, candidateId, {
      reviewer: typeof flags.reviewer === 'string' ? flags.reviewer : 'policy-cli',
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`已接受策略 ${result.policy.policy_id}（父版本 ${result.previous.policy_id}）`);
    console.log(`验证得分 ${result.validation.compare.score_before} → ${result.validation.compare.score_after}；批次 ${result.batch.batch_id}；Git 提交 ${result.commit}`);
    return;
  }

  process.stderr.write(`错误：未知子命令 ${command}\n${usage()}\n`);
  process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`策略命令失败：${error.message}\n`);
  process.exitCode = 1;
});
