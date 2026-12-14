import { ensureWork, DEFAULT_WORK, readJson, workPaths } from '../lib/state.mjs';
import { loadStore } from '../lib/store.mjs';
import { loadGlossary } from '../lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../lib/query.mjs';
import { detectAll } from '../lib/detectors.mjs';
import { buildCandidates, saveCandidates } from '../lib/candidates.mjs';
import { gateCandidates } from '../lib/gates.mjs';
import { loadQueries } from '../lib/metrics.mjs';
import { printTable } from '../lib/cli.mjs';
import path from 'node:path';

const workDir = DEFAULT_WORK;
ensureWork(workDir, { reset: false });
const store = loadStore(workDir);
const glossary = loadGlossary(workDir);
const index = buildSearchIndex(store);
const gapsFile = path.join(workPaths(workDir).state, 'gaps.json');
let gaps = readJson(gapsFile)?.gaps;
if (!gaps) {
  const queries = loadQueries(workDir);
  const evalResult = evaluateQueries(store, glossary, index, queries);
  gaps = detectAll(store, glossary, evalResult);
}
const candidates = buildCandidates(gaps, store, glossary);
const gates = gateCandidates(candidates, { store, glossary });
candidates.forEach((c, i) => { c.gate = gates[i]; });
saveCandidates(workDir, candidates);
printTable(candidates, [
  { label: '候选', get: (c) => c.candidate_id },
  { label: '类型', get: (c) => c.gap_type },
  { label: '操作', get: (c) => c.operation },
  { label: '风险', get: (c) => c.risk },
  { label: '置信度', get: (c) => c.confidence },
  { label: '门禁', get: (c) => (c.gate.passed ? '通过' : `拦截(${c.gate.failed_rules.join('/')})`) },
]);
console.log(`已写入 ${workDir}/staging，共 ${candidates.length} 条候选`);
