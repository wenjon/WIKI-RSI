import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork, workPaths } from '../lib/state.mjs';
import { parseArgs, printTable } from '../lib/cli.mjs';
import { buildStructureViews, getStructureStatus, verifyStructureViews } from '../lib/structure.mjs';

function usage() {
  return [
    '用法: npm run structure -- <子命令> [参数]',
    '  build [--work <dir>] [--reviewer <审核人>] [--json]',
    '  status [--work <dir>] [--json]',
    '  verify [--work <dir>] [--json]',
  ].join('\n');
}

function printStatus(status) {
  if (!status.exists) {
    console.log('尚未构建结构视图（运行 npm run structure -- build 生成派生结构）');
    return;
  }
  console.log(`结构视图: ${status.view_id}（结构版本 ${status.structure_version}，生成于 ${status.generated_at ?? '未知'}）`);
  console.log(`源摘要: ${status.source_digest}${status.fresh ? '（与当前输入一致）' : `（当前输入摘要 ${status.current_source_digest}，已过期）`}`);
  console.log(`输入: ${status.inputs.pages} 页 / ${status.inputs.claims} 条 Claim（active ${status.inputs.claim_states.active}，disputed ${status.inputs.claim_states.disputed}，invalidated ${status.inputs.claim_states.invalidated}）/ ${status.inputs.domains} 个领域 / ${status.inputs.communities} 个社区`);
  console.log(`生效策略: ${status.policy_id ?? '无'}`);
  printTable(status.files, [
    { label: '文件', get: (row) => row.path },
    { label: '类型', get: (row) => row.kind },
    { label: '校验和', get: (row) => row.sha256 },
  ]);
  console.log(`完整性: ${status.verify.ok ? '通过' : '失败'}`);
  for (const problem of status.verify.problems) {
    console.log(`- ${problem.path}: ${problem.reason}`);
  }
}

async function main() {
  const { positional, flags } = parseArgs();
  const command = positional[0] ?? 'build';
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  const asJson = flags.json === true;
  ensureWork(workDir, { reset: false });
  const p = workPaths(workDir);

  if (command === 'build') {
    const result = buildStructureViews(workDir, {
      reviewer: typeof flags.reviewer === 'string' ? flags.reviewer : 'structure-cli',
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (!result.changed) {
      console.log(`结构视图未变化: ${result.view_id}（源摘要 ${result.source_digest}）`);
      return;
    }
    console.log(`已生成结构视图 ${result.view_id}: ${result.manifest.files.length + 1} 个文件，${result.manifest.inputs.pages} 页 / ${result.manifest.inputs.claims} 条 Claim / ${result.manifest.inputs.domains} 个领域 / ${result.manifest.inputs.communities} 个社区`);
    console.log(`视图目录: ${p.viewsDir}`);
    console.log(`批次 ${result.batch.batch_id}；Git 提交 ${result.commit}`);
    return;
  }

  if (command === 'status') {
    const status = getStructureStatus(workDir);
    if (asJson) console.log(JSON.stringify(status, null, 2));
    else printStatus(status);
    return;
  }

  if (command === 'verify') {
    const result = verifyStructureViews(workDir);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`结构视图校验: ${result.ok ? '通过' : '失败'}（${result.ok ? '文件与清单校验和一致' : `${result.problems.length} 个问题`}）`);
      if (result.exists && result.fresh) console.log('源摘要与当前输入一致');
      if (result.exists && !result.fresh) console.log('提示: 源数据已变化，建议重新运行 npm run structure -- build');
      for (const problem of result.problems) console.log(`- ${problem.path}: ${problem.reason}`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }

  process.stderr.write(`错误：未知子命令 ${command}\n${usage()}\n`);
  process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`结构命令失败：${error.message}\n`);
  process.exitCode = 1;
});
