import path from 'node:path';
import { DEFAULT_WORK, ensureWork } from '../lib/state.mjs';
import { runScan } from '../lib/scanner.mjs';
import { printTable } from '../lib/cli.mjs';

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const workDir = path.resolve(argValue('--work') ?? DEFAULT_WORK);
const tier = argValue('--tier') ?? 'nightly';
const trigger = argValue('--trigger') ?? 'manual';
const asJson = process.argv.includes('--json');

try {
  ensureWork(workDir, { reset: false });
  const record = runScan(workDir, { tier, trigger, now: new Date() });
  if (asJson) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    printTable([record], [
      { label: '运行', get: (item) => item.run_id },
      { label: '层级', get: (item) => item.tier },
      { label: '状态', get: (item) => item.status },
      { label: '扫描页数', get: (item) => item.pages_scanned },
      { label: '新候选', get: (item) => item.candidates_created },
      { label: '截断', get: (item) => (item.truncated ? '是' : '否') },
    ]);
  }
  if (record.status === 'failed') process.exit(1);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
