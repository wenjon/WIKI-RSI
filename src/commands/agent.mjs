import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork, readJson } from '../lib/state.mjs';
import { parseArgs } from '../lib/cli.mjs';
import { runEnterpriseAgentLoop, readAgentRuns } from '../lib/agent-loop.mjs';
import { agentQuery } from '../lib/agent-query.mjs';
import { loadEffectiveEnterprisePolicy } from '../lib/guideline-policy.mjs';

function usage() {
  return [
    '用法: npm run agent -- <子命令> [参数]',
    '  run [--cycles <n>] [--llm] [--extractor rule|llm] [--sync-config <file>] [--guideline-url <url>] [--guideline-file <path>] [--dry-run] [--json]',
    '  query "<问题>" [--no-llm] [--json]                   使用企业级混合问答引擎提问',
    '  status [--json]                                      查看智能体运行历史与当前生效策略',
  ].join('\n');
}

async function main() {
  const { positional, flags } = parseArgs();
  const cmd = positional[0] ?? 'run';
  if (flags.help === true) {
    console.log(usage());
    return;
  }
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  ensureWork(workDir, { reset: false });

  if (cmd === 'status') {
    const policy = loadEffectiveEnterprisePolicy(workDir);
    const runs = readAgentRuns(workDir).slice(-10).reverse();
    if (flags.json === true) {
      console.log(JSON.stringify({ policy, runs }, null, 2));
      return;
    }
    console.log(`当前治理模式: ${policy.governance_mode}（打破规则: ${policy.broken_rules.join(', ') || '无'}）`);
    console.log(`历史运行记录: ${runs.length} 条`);
    for (const r of runs.slice(0, 5)) {
      console.log(`- ${r.run_id} | 轮次 ${r.cycles_executed}/${r.max_cycles} | 停止原因 ${r.stop_reason} | LLM 调用 ${r.llm_calls}`);
    }
    return;
  }

  if (cmd === 'query') {
    const q = positional.slice(1).join(' ').trim();
    if (!q) throw new Error('query 子命令需要提供问题文本');
    const result = await agentQuery(workDir, q, { useLlm: flags['no-llm'] !== true });
    if (flags.json === true) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`问答模式: ${result.mode} | 置信度: ${result.confidence} | 治理模式: ${result.governance_mode}`);
    console.log(`回答: ${result.answer}`);
    if (result.citations?.length) {
      console.log(`引用页面: ${result.citations.map((c) => c.page_id).join(', ')}`);
    }
    return;
  }

  if (cmd === 'run') {
    let sources = null;
    if (typeof flags['sync-config'] === 'string') {
      const abs = path.resolve(flags['sync-config']);
      if (!fs.existsSync(abs)) throw new Error(`同步配置不存在: ${abs}`);
      const cfg = readJson(abs, null);
      sources = Array.isArray(cfg?.sources) ? cfg.sources : [];
    }
    const guideline = (typeof flags['guideline-url'] === 'string' || typeof flags['guideline-file'] === 'string')
      ? {
        url: typeof flags['guideline-url'] === 'string' ? flags['guideline-url'] : null,
        file: typeof flags['guideline-file'] === 'string' ? flags['guideline-file'] : null,
      }
      : null;

    const result = await runEnterpriseAgentLoop(workDir, {
      cycles: flags.cycles ? Number(flags.cycles) : null,
      sources,
      guideline,
      extractor: typeof flags.extractor === 'string' ? flags.extractor : 'rule',
      useLlm: flags.llm === true,
      dryRun: flags['dry-run'] === true,
    });
    if (flags.json === true) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`自递归智能体运行完成: ${result.run_id}`);
    console.log(`治理模式: ${result.governance_mode} | 执行轮次: ${result.cycles_executed}/${result.max_cycles} | 停止原因: ${result.stop_reason} | LLM 调用: ${result.llm_calls}`);
    for (const c of result.cycles) {
      console.log(`- 第 ${c.cycle} 轮: 命中率 ${c.metrics.query_hit_rate}, 覆盖缺口 ${c.metrics.coverage_gaps}, 应用状态 ${c.apply?.status ?? 'none'}`);
    }
    return;
  }

  process.stderr.write(`未知子命令: ${cmd}\n${usage()}\n`);
  process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`智能体命令失败：${error.message}\n`);
  process.exitCode = 1;
});
