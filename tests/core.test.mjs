import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter, serializeFrontmatter, splitSections, getSection } from '../src/lib/frontmatter.mjs';
import { normalizeKey, tokenize } from '../src/lib/tokenize.mjs';
import { Bm25Index } from '../src/lib/bm25.mjs';
import { loadStore } from '../src/lib/store.mjs';
import { loadGlossary } from '../src/lib/glossary.mjs';
import { buildSearchIndex, evaluateQueries } from '../src/lib/query.mjs';
import { loadQueries, loadTruth, compareMetrics, buildSummaryMarkdown } from '../src/lib/metrics.mjs';

const FIXTURES = path.resolve('fixtures', 'sandbox');

test('frontmatter 最小 YAML 子集可往返序列化', () => {
  const page = {
    id: 'demo-page',
    title: '演示页面',
    type: 'concept',
    aliases: ['别名一', '别名二'],
    tags: ['底盘'],
    status: 'active',
    confidence: 'medium',
    doc_version: 2,
    valid_from: '2026-01-01',
    valid_to: '2026-12-31',
    updated_at: '2026-06-01',
    protected: false,
    sources: [{ doc_id: 'doc-1', version: 'v1.0', status: 'active', locator: '第 3 段', effective: '2026-05-01' }],
    attributes: [{ key: '间隙', value: '0.5 mm', scope: '前悬架', state: 'active', sources: ['doc-1'] }],
    conflicts: [],
  };
  const text = serializeFrontmatter(page, '# 演示页面\n\n正文内容。\n');
  const parsed = parseFrontmatter(text);
  assert.equal(parsed.data.id, 'demo-page');
  assert.deepEqual(parsed.data.aliases, ['别名一', '别名二']);
  assert.equal(parsed.data.doc_version, 2);
  assert.equal(parsed.data.sources[0].doc_id, 'doc-1');
  assert.equal(parsed.data.attributes[0].value, '0.5 mm');
  assert.match(parsed.body, /正文内容/);
});

test('分节工具能保留标题层级', () => {
  const body = '# 页面\n\n## 核心结论\n\n结论一。\n\n## 证据与适用条件\n\n证据二。\n';
  const sections = splitSections(body);
  assert.equal(getSection(body, '核心结论').trim(), '结论一。');
  assert.equal(getSection(body, '证据与适用条件').trim(), '证据二。');
});

test('归一化与中文 bigram 分词稳定', () => {
  assert.equal(normalizeKey('  电池  SOC  '), '电池soc');
  const tokens = tokenize('电池热失控预警');
  assert.ok(tokens.includes('电池'));
  assert.ok(tokens.includes('热失'));
  assert.ok(tokens.includes('失控'));
  assert.ok(tokens.length >= 4);
});

test('BM25 对稀有词给更高分', () => {
  const index = new Bm25Index();
  index.addDoc('a', { title: '热管理', body: '电池热管理冷却液' });
  index.addDoc('b', { title: '冷却液温度', body: '电池冷却液温度' });
  index.addDoc('c', { title: '天窗', body: '天窗开启' });
  index.finalize();
  assert.ok(index.score(tokenize('热管理'), 'a') > 0);
  assert.equal(index.score(tokenize('热管理'), 'c'), 0);
});

test('沙箱页面可加载且只有两条断链', () => {
  const store = loadStore(FIXTURES);
  assert.equal(store.contentPages.length, 14);
  assert.equal(store.unresolved.length, 2);
  assert.equal(store.warnings.length, 0);
  assert.ok(store.get('suspension-ride-comfort'));
  assert.ok(store.backlinks.get('shock-absorber-mount'));
});

test('基线查询命中 20/24，四条缺页查询保持证据不足', () => {
  const store = loadStore(FIXTURES);
  const glossary = loadGlossary(FIXTURES);
  const index = buildSearchIndex(store);
  const queries = loadQueries(FIXTURES);
  const result = evaluateQueries(store, glossary, index, queries);
  assert.equal(result.totals.queries, 24);
  assert.equal(result.totals.hits, 20);
  assert.equal(result.totals.coverage_gaps, 5);
  const missed = result.results.filter((r) => !r.hit).map((r) => r.query_id);
  assert.deepEqual(missed, ['Q19', 'Q20', 'Q21', 'Q22']);
  for (const id of ['Q19', 'Q20', 'Q21', 'Q22']) {
    const row = result.results.find((r) => r.query_id === id);
    assert.equal(row.coverage_gap, true, `${id} 应判为证据不足`);
  }
});

test('冻结真值校验和可验证', () => {
  const truth = loadTruth(FIXTURES);
  assert.equal(truth.defects.length, 14);
  assert.match(truth.checksum, /^sha256:[0-9a-f]{64}$/);
});

test('报告计数类指标不按百分比渲染', () => {
  const baseline = {
    gap_recall: 1, gap_precision: 0.933, candidate_adoption_rate: 0, stale_marked: 0, stale_detected: 2,
    repair_rate: 0, query_hit_rate: 0.833, citation_coverage: 1, coverage_gaps: 5, pending_count: 15, false_positives: 1,
  };
  const final = {
    gap_recall: 1, gap_precision: 0.933, candidate_adoption_rate: 0.8, stale_marked: 2, stale_detected: 2,
    repair_rate: 0.714, query_hit_rate: 0.917, citation_coverage: 1, coverage_gaps: 2, pending_count: 2, false_positives: 1,
  };
  const markdown = buildSummaryMarkdown({
    baseline: { ...baseline, query_total: 24, truth_total: 14 },
    final,
    compare: compareMetrics(baseline, final),
    truthMeta: { truth_total: 14, checksum: 'sha256:test' },
  });
  assert.match(markdown, /| 过期页面已标记数 | 0 | 2 | \+2 |/);
  assert.match(markdown, /| 未覆盖查询数 | 5 | 2 | -3 |/);
  assert.match(markdown, /| 缺口召回率 | 100.0% | 100.0% | 0.0pp |/);
  assert.match(markdown, /| 候选采纳率 | 0.0% | 80.0% | \+80.0pp |/);
  assert.doesNotMatch(markdown, /200\.0%|500\.0%/);
});
