import { ensureWork, DEFAULT_WORK, writeJson, workPaths } from '../lib/state.mjs';
import { loadStore } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../lib/query.mjs';
import { loadQueries } from '../lib/metrics.mjs';
import { printTable } from '../lib/cli.mjs';
import path from 'node:path';

const workDir = DEFAULT_WORK;
ensureWork(workDir, { reset: false });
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
