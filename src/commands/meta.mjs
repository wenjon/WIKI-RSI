/**
 * v1.0 阶段 A1：`npm run meta -- <子命令>`（元层规则查看与挖掘入口）。
 *
 * 本命令是 `src/lib/evolution.mjs` 的薄封装，不复制任何规则逻辑：
 * - status：查看当前元层规则版本、最近元层批次与账本计数（只读，不写文件）。
 * - mine：在 evolution.mode != off 时运行链 1 挖掘 + 冻结留出集回放，只产出提案；
 *   是否应用必须由人工 `npm run evolution -- decide --action accept` 决定。
 */
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork, readJson, workPaths } from '../lib/state.mjs';
import { parseArgs, printJson } from '../lib/cli.mjs';
import { readBatches } from '../lib/pageops.mjs';

function usage() {
  return [
    '用法: npm run meta -- <子命令> [参数]',
    '  status [--json] [--work <dir>]     查看元层规则与批次（只读）',
    '  mine   [--json] [--chain feedback] 挖掘 L1 候选并回放冻结留出集（不应用）',
  ].join('\n');
}

const { positional, flags } = parseArgs();
const command = positional[0] ?? 'status';
const workDir = flags.work ? path.resolve(String(flags.work)) : DEFAULT_WORK;
const asJson = flags.json === true;

if (flags.help === true || command === 'help') {
  console.log(usage());
  process.exit(0);
}

function fail(message) {
  console.error(`错误：${message}`);
  process.exit(1);
}

try {
  if (command === 'status') {
    ensureWork(workDir, { reset: false });
    const rulesFile = workPaths(workDir).metaRules;
    const rules = readJson(rulesFile, { version: 0, rules: [] });
    const metaBatches = readBatches(workDir)
      .filter((batch) => batch?.kind === 'meta')
      .slice(-5)
      .map((batch) => ({
        batch_id: batch.batch_id,
        rule_id: batch.rule_id ?? null,
        rule_version: batch.rule_version ?? null,
        commit: batch.commit ?? null,
        applied_at: batch.applied_at ?? null,
        rolled_back: batch.rolled_back ? true : false,
      }));
    const payload = {
      rules_file: path.relative(workDir, rulesFile).split(path.sep).join('/'),
      meta_rules_version: rules.version ?? 0,
      active_rules: (rules.rules ?? []).filter((rule) => rule.status === 'active'),
      recent_batches: metaBatches,
    };
    if (asJson) {
      printJson(payload);
      process.exit(0);
    }
    console.log(`元层规则文件：${payload.rules_file}（version ${payload.meta_rules_version}）`);
    if (payload.active_rules.length === 0) console.log('当前没有生效的元层规则（A1 默认值不变）。');
    for (const rule of payload.active_rules) {
      console.log(`- ${rule.rule_id} v${rule.version}：${rule.type} = ${rule.value}（接受人 ${rule.accepted_by ?? '未知'}，evolution ${rule.evidence?.evolution_id ?? '未知'}）`);
    }
    console.log(`最近元层批次：${metaBatches.length} 个`);
    for (const batch of metaBatches) {
      console.log(`- ${batch.batch_id} ${batch.rule_id ?? ''} v${batch.rule_version ?? ''} 提交 ${batch.commit ?? '未知'}${batch.rolled_back ? '（已回滚）' : ''}`);
    }
    process.exit(0);
  }

  if (command === 'mine') {
    ensureWork(workDir, { reset: false });
    const engine = await import('../lib/evolution.mjs');
    const chain = typeof flags.chain === 'string' ? flags.chain : 'feedback';
    const result = await engine.runEvolutionTick(workDir, { chain, now: new Date(), trigger: 'meta-cli' });
    if (asJson) {
      printJson(result);
      process.exit(result.status === 'disabled' || result.status === 'paused' ? 1 : 0);
    }
    if (result.status === 'disabled' || result.status === 'paused') {
      fail(`evolution.mode=${result.mode}，挖掘不执行（先运行 npm run evolution -- status 查看并显式启用）`);
    }
    if (result.status === 'no_proposal') {
      console.log(`本轮未产出提案：${result.reason ?? '证据不足或没有待决缺口'}`);
      process.exit(0);
    }
    console.log(`提案 ${result.evolution_id}（${result.status}）`);
    if (result.candidate) {
      console.log(`规则 ${result.candidate.rule_id}：${result.candidate.from_value} → ${result.candidate.value}（v${result.candidate.from_version} → v${result.candidate.version}）`);
    }
    for (const metric of result.validation?.metrics ?? []) {
      console.log(`- ${metric.name}：${metric.baseline} → ${metric.candidate}（${metric.passed ? '通过' : '未通过'}）`);
    }
    console.log('应用需人工裁决：npm run evolution -- decide --id <evolution_id> --action accept --actor <system 角色>');
    process.exit(0);
  }

  console.error(usage());
  fail(`未知子命令：${command}`);
} catch (error) {
  console.error(`元层命令执行失败：${error?.message ?? error}`);
  process.exit(1);
}
