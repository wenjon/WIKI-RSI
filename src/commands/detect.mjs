import { ensureWork, DEFAULT_WORK, writeJson, workPaths, appendEvent } from '../lib/state.mjs';
import { loadStore } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../lib/query.mjs';
import { detectAll, gapTypeCounts } from '../lib/detectors.mjs';
import { saveGaps } from '../lib/candidates.mjs';
import { loadQueries } from '../lib/metrics.mjs';
import { printTable } from '../lib/cli.mjs';
import path from 'node:path';

const workDir = DEFAULT_WORK;
ensureWork(workDir, { reset: false });
const store = loadStore(workDir);
const glossary = loadGlossary(workDir);
const index = buildSearchIndex(store);
const queries = loadQueries(workDir);
const evalResult = evaluateQueries(store, glossary, index, queries);
const gaps = detectAll(store, glossary, evalResult);
saveGaps(workDir, gaps);
appendEvent(workDir, { type: 'detect', gap_count: gaps.length, counts: gapTypeCounts(gaps) });
printTable(
  gaps.map((g) => ({
    id: g.gap_id, type: g.gap_type, page: g.page_id ?? '(查询)', target: g.target,
  })),
  [
    { label: '缺口类型', get: (r) => r.type },
    { label: '页面/实体', get: (r) => r.page },
    { label: '目标', get: (r) => r.target },
  ],
);
console.log(JSON.stringify(gapTypeCounts(gaps), null, 2));
