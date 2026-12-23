import { ensureWork, DEFAULT_WORK } from '../lib/state.mjs';
import { loadStore } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, query } from '../lib/query.mjs';
import { queryWithSpaces } from '../lib/spaces-directory.mjs';
import { resolveSpacesModeSafe } from '../lib/spaces-config.mjs';
import { parseArgs, printJson } from '../lib/cli.mjs';
import { recordQueryUsage, usageEnabled } from '../lib/usage-events.mjs';

const { positional, flags } = parseArgs();
const question = positional.join(' ').trim();
if (!question) {
  console.error('用法: npm run query -- "问题文本" [--space <space_id>] [--work <dir>]');
  process.exit(1);
}
const workDir = flags.work ?? DEFAULT_WORK;
ensureWork(workDir, { reset: false });
const modeInfo = resolveSpacesModeSafe(workDir);
let result;
if (flags.space || modeInfo.mode === 'directory') {
  // v1.0 B1：directory 模式按需递归查询；single 仍走原路径，输出结构不变。
  result = queryWithSpaces(workDir, question, { space: flags.space ?? null });
} else {
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const index = buildSearchIndex(store);
  result = query(store, glossary, index, question);
}
// v1.0 B1：CLI 查询出口埋点（默认关闭；关闭时零文件、输出不变）。
try {
  if (usageEnabled(workDir)) {
    recordQueryUsage(workDir, {
      question,
      result,
      channel: 'cli',
      actor: 'cli',
      role: null,
    });
  }
} catch {
  // 埋点失败不影响查询输出。
}
printJson(result);
