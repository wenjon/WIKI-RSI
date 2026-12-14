import { ensureWork, DEFAULT_WORK } from '../lib/state.mjs';
import { applyWithRegressionGate } from '../lib/regression.mjs';
import { readCandidates } from '../lib/candidates.mjs';
import { recomputeFinalReport } from '../lib/evaluate.mjs';
import { parseArgs } from '../lib/cli.mjs';
import path from 'node:path';

const workDir = DEFAULT_WORK;
const { flags } = parseArgs();
const targetWork = flags.work ? path.resolve(flags.work) : workDir;
ensureWork(targetWork, { reset: false });
const approved = readCandidates(targetWork).filter((c) => c.status === 'approved');
if (!approved.length) {
  console.log('没有已通过审核的候选；请先在控制台或 CLI 审核。');
  process.exit(0);
}
try {
  const batch = applyWithRegressionGate(targetWork, { reviewer: flags.reviewer ?? 'cli' });
  try {
    recomputeFinalReport(targetWork);
  } catch (error) {
    console.warn(`报告刷新失败（页面已应用）：${error.message}`);
  }
  const regression = batch.regression?.checked
    ? `回归预检通过（${batch.regression.metrics.map((m) => `${m.name} ${m.before}→${m.after}`).join('，')}）`
    : '回归预检未启用';
  console.log(`已应用批次 ${batch.batch_id}（${batch.candidate_ids.length} 条候选），提交 ${batch.commit}`);
  console.log(regression);
  console.log(`变更页面: ${batch.changed_pages.join(', ')}`);
} catch (error) {
  if (error.code === 'REGRESSION_BLOCKED') {
    const items = error.regression.regressions
      .map((metric) => `${metric.name} ${metric.before}→${metric.after}`)
      .join('，');
    console.error(`回归预检未通过：${items || '指标下降'}`);
    console.error('补丁未写入正式工作区，候选仍为“已通过”，可调整策略后重试。');
    process.exit(1);
  }
  console.error(`应用失败：${error.message}`);
  process.exit(1);
}
