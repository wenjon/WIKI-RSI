import path from 'node:path';
import { DEFAULT_WORK, ensureWork } from '../lib/state.mjs';
import { readFullScanCheckpoint, runFullScan, runScan } from '../lib/scanner.mjs';
import { printTable } from '../lib/cli.mjs';

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const workDir = path.resolve(argValue('--work') ?? DEFAULT_WORK);
// v0.9：`npm run scan -- full`（或 `--tier full`）触发全量扫描，`--resume` 从检查点续扫。
function positionalArg(argv) {
  const takesValue = new Set(['--work', '--tier', '--trigger']);
  for (let i = 0; i < argv.length; i++) {
    if (takesValue.has(argv[i])) {
      i += 1;
      continue;
    }
    if (!argv[i].startsWith('--')) return argv[i];
  }
  return null;
}
const positional = positionalArg(process.argv.slice(2));
const resume = process.argv.includes('--resume');
const tier = argValue('--tier') ?? (positional === 'full' ? 'full' : 'nightly');
const trigger = argValue('--trigger') ?? 'manual';
const asJson = process.argv.includes('--json');

try {
  ensureWork(workDir, { reset: false });
  const record = tier === 'full'
    ? runFullScan(workDir, { trigger, now: new Date(), resume })
    : runScan(workDir, { tier, trigger, now: new Date() });
  if (asJson) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    if (tier === 'full') {
      printTable([record], [
        { label: '运行', get: (item) => item.run_id },
        { label: '状态', get: (item) => item.status },
        { label: '分片', get: (item) => `${item.shards_done}/${item.shards_total}` },
        { label: '扫描页数', get: (item) => item.pages_scanned },
        { label: '续扫跳过', get: (item) => item.pages_skipped },
        { label: '新候选', get: (item) => item.candidates_created },
        { label: '停止原因', get: (item) => item.stop_reason },
      ]);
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
  }
  if (record.status === 'failed' && tier === 'full' && !asJson) {
    const checkpoint = readFullScanCheckpoint(workDir);
    if (checkpoint) console.error(`可从检查点续扫：npm run scan -- full --resume（已完成分片 ${checkpoint.shards?.length ?? 0}）`);
  }
  if (record.status === 'failed') process.exit(1);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
