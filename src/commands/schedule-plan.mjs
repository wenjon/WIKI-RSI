import path from 'node:path';
import { DEFAULT_WORK, ensureWork } from '../lib/state.mjs';
import { loadSchedule, planSchedule } from '../lib/schedule.mjs';
import { printTable } from '../lib/cli.mjs';

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const workDir = path.resolve(argValue('--work') ?? DEFAULT_WORK);
const count = Number(argValue('--count') ?? 3);
const asJson = process.argv.includes('--json');

try {
  ensureWork(workDir, { reset: false });
  const schedule = loadSchedule(workDir);
  const plan = planSchedule(schedule, new Date(), count);
  if (asJson) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(`模式：${plan.mode}  时区：${plan.timezone}`);
    printTable(plan.jobs, [
      { label: '任务', get: (job) => job.id },
      { label: '层级', get: (job) => job.tier },
      { label: '触发', get: (job) => job.trigger },
      { label: '下一次', get: (job) => job.next_run ?? '按变更触发' },
      { label: '页数预算', get: (job) => job.budget.max_pages },
      { label: '需要 LLM', get: (job) => (job.requires_llm ? '是' : '否') },
    ]);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
