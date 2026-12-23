import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { ensureWork, DEFAULT_WORK, writeJson, workPaths } from '../lib/state.mjs';
import { loadStore } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../lib/query.mjs';
import { loadQueries } from '../lib/metrics.mjs';
import { parseArgs, printTable } from '../lib/cli.mjs';
import { evaluateWorkspace, resolveEvalWorkspace, writeEvalReport } from '../lib/eval-workspace.mjs';
import { freezeGapLabels } from '../lib/gap-labels.mjs';

function usage() {
  return [
    '用法: npm run eval [--work <dir>]',
    '  （无参数）              沙箱评测，写 state/eval-latest.json 并打印表格与 totals',
    '  --workspace sandbox|real|<path>  双轨评测，写 eval/reports/<track>/latest.json',
    '  --report               等价于 --workspace sandbox（生成双轨评测报告）',
    '  --json                 以 JSON 打印评测报告',
    '  --freeze-labels --workspace <path> --labels <file>  冻结盲标缺口集并打印 checksum',
  ].join('\n');
}

/** D1 默认行为：沙箱评测，输出保持 A1 及以前逐字节不变。 */
function runSandboxEval(workDir) {
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const index = buildSearchIndex(store);
  const queries = loadQueries(workDir);
  const result = evaluateQueries(store, glossary, index, queries);
  const p = workPaths(workDir);
  writeJson(path.join(p.state, 'eval-latest.json'), result);

  printTable(result.results, [
    { label: '查询', get: (r) => r.query_id },
    { label: '命中', get: (r) => (r.hit ? '是' : '否') },
    { label: '证据', get: (r) => r.evidence_score.toFixed(2) },
    { label: '覆盖', get: (r) => (r.coverage_gap ? '不足' : '正常') },
    { label: 'Top-3', get: (r) => r.top3.join(', ') },
  ]);
  console.log(JSON.stringify(result.totals, null, 2));
}

function printReportSummary(report, paths) {
  console.log(`轨道：${report.track}`);
  console.log(`降级等级：${report.degradation_level}`);
  console.log(`状态：${report.status}`);
  console.log(`工作区：${report.workspace_path}`);
  console.log(
    `样本：页面 ${report.sample_size.pages} / Claim ${report.sample_size.claims} / 查询 ${report.sample_size.queries} / 盲标 ${report.sample_size.gap_labels} / 选型任务 ${report.sample_size.selection_tasks}`,
  );
  console.log(`指标来源：${report.metrics_source}`);
  console.log(`报告：${paths.json_path}`);
  if (report.limitations.length) {
    console.log('限制：');
    for (const limitation of report.limitations) console.log(`- ${limitation}`);
  }
}

function runReport(workDir, flags) {
  const workspace = flags.workspace === undefined ? undefined : flags.workspace;
  const report = evaluateWorkspace(workDir, { workspace, cwd: process.cwd() });
  const paths = writeEvalReport(workDir, report);
  if (flags.json !== undefined) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReportSummary(report, paths);
  }
  if (report.status === 'pending_validation') {
    process.stderr.write('提示：真实语料未接入，报告标记为 pending_validation（未计算质量指标）\n');
  }
}

function runFreezeLabels(workDir, flags) {
  if (typeof flags.labels !== 'string') {
    throw new Error('--freeze-labels 需要提供 --labels <文件>');
  }
  if (flags.workspace === true || typeof flags.workspace === 'string' && !flags.workspace.trim()) {
    throw new Error('--workspace 取值必须是 sandbox、real 或目录路径');
  }
  const workspace = flags.workspace === undefined ? 'real' : flags.workspace;
  const labelsFile = path.resolve(flags.labels);
  let rawLabels;
  try {
    rawLabels = JSON.parse(fs.readFileSync(labelsFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`无法读取 labels 文件 ${labelsFile}：${error.message}`);
  }
  const { target_work_dir: target } = resolveEvalWorkspace(workDir, { workspace });
  const result = freezeGapLabels(target, {
    labels: rawLabels,
    actor: typeof flags.actor === 'string' ? flags.actor : 'blind-labeler',
  });
  console.log(`已冻结盲标缺口集：${result.path}`);
  console.log(`checksum: ${result.checksum}`);
  console.log(`样本：正 ${result.counts.positives} / 负 ${result.counts.negatives} / 训练 ${result.counts.train} / 保留 ${result.counts.holdout}`);
}

async function main() {
  const { flags } = parseArgs();
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);

  // 冻结盲标是独立入口：直接写目标工作区，不需要初始化沙箱工作区。
  if (flags['freeze-labels'] === true) {
    runFreezeLabels(workDir, flags);
    return;
  }

  ensureWork(workDir, { reset: false });

  const reportMode = flags.workspace !== undefined || flags.report !== undefined || flags.json !== undefined;
  if (reportMode) {
    runReport(workDir, flags);
    return;
  }
  runSandboxEval(workDir);
}

main().catch((error) => {
  process.stderr.write(`评测命令失败：${error.message}\n`);
  if (error?.code === 'EVAL_WORKSPACE_INVALID') process.stderr.write(`${usage()}\n`);
  process.exitCode = 1;
});
