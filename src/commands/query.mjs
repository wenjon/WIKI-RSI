import { ensureWork, DEFAULT_WORK } from '../lib/state.mjs';
import { loadStore } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, query } from '../lib/query.mjs';
import { parseArgs, printJson } from '../lib/cli.mjs';

const { positional } = parseArgs();
const question = positional.join(' ').trim();
if (!question) {
  console.error('用法: npm run query -- "问题文本"');
  process.exit(1);
}
const workDir = DEFAULT_WORK;
ensureWork(workDir, { reset: false });
const store = loadStore(workDir);
const glossary = loadGlossary(workDir);
const index = buildSearchIndex(store);
const result = query(store, glossary, index, question);
printJson(result);
