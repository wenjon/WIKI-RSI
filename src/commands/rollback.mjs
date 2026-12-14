import { ensureWork, DEFAULT_WORK } from '../lib/state.mjs';
import { rollbackBatch, readBatches } from '../lib/pageops.mjs';
import { recomputeFinalReport } from '../lib/evaluate.mjs';
import { parseArgs } from '../lib/cli.mjs';
import path from 'node:path';

const workDir = DEFAULT_WORK;
const { flags } = parseArgs();
const targetWork = flags.work ? path.resolve(flags.work) : workDir;
ensureWork(targetWork, { reset: false });
let batchId = flags.batch;
if (!batchId) {
  const batches = readBatches(targetWork).filter((b) => !b.rolled_back);
  batchId = batches.sort((a, b) => String(a.applied_at).localeCompare(String(b.applied_at))).at(-1)?.batch_id;
}
if (!batchId) {
  console.error('没有可回滚的批次');
  process.exit(1);
}
try {
  const record = rollbackBatch(targetWork, batchId, {
    reviewer: flags.reviewer ?? 'cli',
    reason: flags.reason ?? '手动回滚',
  });
  try {
    recomputeFinalReport(targetWork);
  } catch (error) {
    console.warn(`报告刷新失败（页面已回滚）：${error.message}`);
  }
  console.log(`已回滚批次 ${batchId}，回滚提交 ${record.rolled_back.commit}`);
} catch (error) {
  console.error(`回滚失败：${error.message}`);
  process.exit(1);
}
