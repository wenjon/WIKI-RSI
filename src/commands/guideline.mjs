import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork } from '../lib/state.mjs';
import { parseArgs } from '../lib/cli.mjs';
import { applyOnlineGuideline, loadEffectiveEnterprisePolicy } from '../lib/guideline-policy.mjs';

function usage() {
  return [
    '用法: npm run guideline -- <子命令> [参数]',
    '  status [--json] [--work <dir>]                       查看当前生效企业策略与突破规则清单',
    '  apply --url <url> [--llm] [--dry-run] [--json]       从在线 URL 拉取指引并更新策略',
    '  apply --file <path> [--llm] [--dry-run] [--json]     从本地指引文档更新策略',
  ].join('\n');
}

async function main() {
  const { positional, flags } = parseArgs();
  const cmd = positional[0] ?? 'status';
  if (flags.help === true) {
    console.log(usage());
    return;
  }
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  ensureWork(workDir, { reset: false });

  if (cmd === 'status') {
    const policy = loadEffectiveEnterprisePolicy(workDir);
    if (flags.json === true) {
      console.log(JSON.stringify(policy, null, 2));
      return;
    }
    console.log(`治理模式: ${policy.governance_mode}（指引 ID: ${policy.guideline_id ?? '默认 v0.7 严格模式'}）`);
    console.log(`已打破的 v0.7 规则: ${policy.broken_rules.length ? policy.broken_rules.join(', ') : '无'}`);
    console.log(`不可变安全核 TCB: ${JSON.stringify(policy.tcb)}`);
    console.log(`生效核心参数: coverage_threshold=${policy.config.query.coverage_threshold}, auto_threshold=${policy.config.review.auto_threshold}, max_batch=${policy.config.gates.max_batch}`);
    return;
  }

  if (cmd === 'apply') {
    const result = await applyOnlineGuideline(workDir, {
      url: typeof flags.url === 'string' ? flags.url : null,
      file: typeof flags.file === 'string' ? flags.file : null,
      useLlm: flags.llm === true,
      dryRun: flags['dry-run'] === true,
      author: typeof flags.author === 'string' ? flags.author : 'guideline-cli',
    });
    if (flags.json === true) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`外接指引处理状态: ${result.status}（guideline_id=${result.guideline_id}）`);
    if (result.compiled) {
      console.log(`解析器: ${result.compiled.parser}`);
      console.log(`打破的原规则: ${result.compiled.broken_rules.join(', ') || '无'}`);
    }
    if (result.commit) console.log(`Git 提交: ${result.commit}（批次 ${result.batch.batch_id}）`);
    return;
  }

  process.stderr.write(`未知子命令: ${cmd}\n${usage()}\n`);
  process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`外接指引命令失败：${error.message}\n`);
  process.exitCode = 1;
});
