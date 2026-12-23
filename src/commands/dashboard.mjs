/**
 * B1 D8 运营大盘 CLI：显式构建 `.work/views/ops/`。
 *
 * 用法: node src/commands/dashboard.mjs [--period 7d|30d|all] [--space <space>]
 *        [--role system|business|space_admin] [--actor <actor>] [--min-cohort 5]
 *        [--json] [--work <dir>]
 *
 * - 默认窗口 7d；`--period all` 为全量快照（决策采纳率直接复用 G9 口径）。
 * - 只有显式运行本命令才写 views/ops；`GET /api/dashboard` 只读该视图，
 *   带空间/角色过滤时由服务端调用 readOpsDashboard（范围不一致时只读重算，不写盘）。
 * - 8 个指标各自披露分子/分母；小样本 <5 显示 `<5`；无数据显示「样本不足」，绝不用 0 冒充。
 */
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK } from '../lib/state.mjs';
import { parseArgs, printJson } from '../lib/cli.mjs';
import {
  buildOpsDashboard,
  OPS_ADOPTION_METRIC_KEYS,
  OPS_QUALITY_METRIC_KEYS,
} from '../lib/ops-metrics.mjs';

function usage() {
  return '用法: node src/commands/dashboard.mjs [--period 7d|30d|all] [--space <space>] [--role system|business|space_admin] [--actor <actor>] [--min-cohort 5] [--json] [--work <dir>]';
}

function writeLine(text = '') {
  process.stdout.write(`${text}\n`);
}

const REASON_LABELS = {
  no_samples: '分母为 0（本期没有样本）',
  'source_missing:users.json': '缺少 state/users.json',
  'source_missing:agent-registry': '缺少 Agent 注册表',
  'source_missing:usage-events': '缺少 state/usage-events.jsonl',
  actor_key_unmapped: 'actor_key 无法归因到已授权业务用户',
  no_authorized_business_users: '没有已授权业务用户',
  citation_event_denominator_zero: '没有 citation_event，分母为 0',
  no_enabled_agents: '已启用 Agent 数为 0',
};

function reasonText(reason) {
  if (!reason) return '无';
  return REASON_LABELS[reason] ?? reason;
}

function metricLine(metric) {
  const counts = metric.numerator !== null || metric.denominator !== null
    ? `（分子 ${metric.numerator ?? '-'} / 分母 ${metric.denominator ?? '-'}）`
    : '';
  const status = metric.insufficient_data
    ? `样本不足：${reasonText(metric.reason)}`
    : metric.suppressed
      ? '小样本抑制（<5）'
      : '';
  return `${metric.display}${counts}${status ? `；${status}` : ''}`;
}

function printSummary(result) {
  const aclSpaces = result.acl.allowed_spaces === null
    ? '全局'
    : result.acl.allowed_spaces.length
      ? result.acl.allowed_spaces.join('、')
      : '无授权空间';
  writeLine(`=== 运营大盘（${result.period}）===`);
  writeLine(`窗口：${result.window.start ? `${result.window.start} → ${result.window.end}` : '无时间边界'}；数据截止：${result.data_cutoff ?? '无可用时间戳'}`);
  writeLine(`范围：${result.acl.role}${result.acl.actor ? `（actor ${result.acl.actor}）` : ''}；可见空间：${aclSpaces}`);
  writeLine(`最小聚合组：${result.min_cohort}；聚合维度：period × space × role × channel`);
  writeLine('指标（采纳与使用）：');
  for (const key of OPS_ADOPTION_METRIC_KEYS) {
    const metric = result.metrics[key];
    writeLine(`- ${metric.label ?? key}：${metricLine(metric)}`);
  }
  writeLine('指标（质量与缺口准确率，与采纳率并排解读，不合成总分）：');
  for (const key of OPS_QUALITY_METRIC_KEYS) {
    const metric = result.metrics[key];
    writeLine(`- ${metric.label ?? key}：${metricLine(metric)}`);
  }
  const suppressed = result.cohorts.filter((cohort) => cohort.suppressed).length;
  writeLine(`聚合组：${result.cohorts.length} 组（其中 ${suppressed} 组小样本抑制，只显示 \`<5\`）`);
  if (result.stale_metrics.length) writeLine(`提示：${result.stale_metrics.length} 个指标源较上一次构建有变化（${result.stale_metrics.join('、')}）。`);
  writeLine('');
  writeLine('已写入 views/ops：');
  writeLine(`- ${result.paths.manifest}`);
  writeLine(`- ${result.paths.adoption}`);
  writeLine(`- ${result.paths.quality}`);
  writeLine(`- ${result.paths.summary}`);
  writeLine('');
  writeLine('提示：GET /api/dashboard 只读读取该视图；带空间/角色过滤时由服务端调用 readOpsDashboard(workDir, { role, actor, space })，范围不一致时只读重算、不写盘。');
}

async function main() {
  const { positional, flags } = parseArgs();
  if (positional.length) {
    process.stderr.write(`错误：本命令不接受位置参数「${positional.join(' ')}」\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  const asJson = flags.json === true;
  const opts = {
    period: typeof flags.period === 'string' ? flags.period : '7d',
    space: typeof flags.space === 'string' ? flags.space : null,
    role: typeof flags.role === 'string' ? flags.role : 'system',
    actor: typeof flags.actor === 'string' ? flags.actor : null,
  };
  if (flags['min-cohort'] !== undefined) {
    if (typeof flags['min-cohort'] !== 'string') {
      process.stderr.write(`错误：--min-cohort 需要 >=1 的整数\n${usage()}\n`);
      process.exitCode = 1;
      return;
    }
    opts.min_cohort = Number(flags['min-cohort']);
  }
  const result = buildOpsDashboard(workDir, opts);
  if (asJson) {
    printJson({
      built: result.built,
      period: result.period,
      window: result.window,
      data_cutoff: result.data_cutoff,
      min_cohort: result.min_cohort,
      acl: result.acl,
      metrics: result.metrics,
      cohorts: result.cohorts,
      paths: result.paths,
      checksums: result.checksums,
      stale_metrics: result.stale_metrics,
      manifest: result.manifest,
    });
    return;
  }
  printSummary(result);
}

main().catch((error) => {
  const code = error?.code ? `（${error.code}）` : '';
  process.stderr.write(`运营大盘构建失败${code}：${error.message}\n`);
  process.exitCode = 1;
});
