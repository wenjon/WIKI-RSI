import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, writeJson } from '../src/lib/state.mjs';
import { loadStore } from '../src/lib/store.mjs';
import { loadGlossary } from '../src/lib/glossary.mjs';
import { buildSearchIndex, query } from '../src/lib/query.mjs';
import { SPACES_BEGIN, SPACES_END, SPACES_HEADING } from '../src/lib/store.mjs';
import {
  buildRootProjection,
  deterministicSpaceSummary,
  queryWithSpaces,
  scanAllSpaces,
} from '../src/lib/spaces-directory.mjs';
import { spacesConfigFile, spacesRootDir, spacesScanLockFile } from '../src/lib/spaces-config.mjs';

const REPO_ROOT = path.resolve('.');

async function withDir(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-spaces-directory-'));
  try {
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-spaces-scan-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function page(id, title, conclusion, tags = []) {
  return [
    '---',
    `id: ${id}`,
    `title: ${title}`,
    'type: concept',
    'aliases: []',
    `tags: [${tags.join(', ')}]`,
    'status: active',
    'confidence: high',
    'doc_version: 1',
    'valid_from: 2026-12-01',
    'valid_to:',
    'updated_at: 2026-12-10',
    'protected: false',
    'sources: []',
    'attributes: []',
    'conflicts: []',
    '---',
    '# 核心结论',
    '',
    conclusion,
    '',
  ].join('\n');
}

function indexPage(blockLines = null) {
  const lines = [
    '---',
    'id: index',
    'title: 知识库索引',
    'type: index',
    'aliases: []',
    'tags: []',
    'status: active',
    'confidence: high',
    'doc_version: 1',
    'valid_from: 2026-12-01',
    'valid_to:',
    'updated_at: 2026-12-10',
    'protected: true',
    'sources: []',
    'attributes: []',
    'conflicts: []',
    '---',
    '# 知识库索引',
    '',
  ];
  if (blockLines !== null) {
    lines.push(SPACES_BEGIN, SPACES_HEADING, '', ...(blockLines.length ? blockLines : ['（暂无子库）']), SPACES_END, '');
  }
  return lines.join('\n');
}

function makeSpace(dir, spaceId, { pages = [], blockLines = [] } = {}) {
  const wikiDir = path.join(spacesRootDir(dir), spaceId, 'wiki');
  fs.mkdirSync(wikiDir, { recursive: true });
  fs.writeFileSync(path.join(wikiDir, 'index.md'), indexPage(blockLines), 'utf8');
  for (const item of pages) fs.writeFileSync(path.join(wikiDir, `${item.id}.md`), page(item.id, item.title, item.conclusion, item.tags), 'utf8');
  return wikiDir;
}

function writeConfig(dir, { mode = 'directory', spaces = {}, external_roots = [] } = {}) {
  writeJson(spacesConfigFile(dir), { version: 1, mode, spaces, external_roots });
}

function owned(pathValue, extra = {}) {
  return { path: pathValue, kind: 'owned', priority: 500, sync_policy: 'manual', enabled: true, ...extra };
}

function external(pathValue, extra = {}) {
  return { path: pathValue, kind: 'external', priority: 300, sync_policy: 'manual', enabled: true, commit: 'abc123', source_digest: 'sha256:deadbeef', ...extra };
}

function noDerivedViews(dir) {
  return !fs.existsSync(path.join(dir, 'views')) && !fs.existsSync(path.join(dir, 'state', 'spaces'));
}

test('single 模式：queryWithSpaces 与既有 query() 结果逐字段一致，且不落盘视图', async () => {
  await withDir(async (dir) => {
    const root = [{ id: 'pump', title: 'Pump Seal Basics', conclusion: 'Pump seal basics.', tags: ['维护'] }];
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    for (const item of root) fs.writeFileSync(path.join(dir, 'wiki', `${item.id}.md`), page(item.id, item.title, item.conclusion, item.tags), 'utf8');
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-pump', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal replacement torque.' }] });

    const store = loadStore(dir);
    const glossary = loadGlossary(dir);
    const searchIndex = buildSearchIndex(store);
    const question = 'hydraulic pump seal';
    const base = query(store, glossary, searchIndex, question);
    const wrapped = queryWithSpaces(dir, question);
    assert.deepEqual(wrapped, base);
    assert.equal(wrapped.spaces, undefined);
    assert.equal(fs.existsSync(spacesConfigFile(dir)), false);
    assert.ok(noDerivedViews(dir));
  });
});

test('显式 mode=single 同样不加目录字段', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-pump', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal replacement torque.' }] });
    writeConfig(dir, { mode: 'single', spaces: { thermal: owned('spaces/thermal') } });

    const store = loadStore(dir);
    const glossary = loadGlossary(dir);
    const searchIndex = buildSearchIndex(store);
    const base = query(store, glossary, searchIndex, 'hydraulic pump seal');
    const wrapped = queryWithSpaces(dir, 'hydraulic pump seal');
    assert.deepEqual(wrapped, base);
    assert.equal(wrapped.spaces, undefined);
    assert.ok(noDerivedViews(dir));
  });
});

test('directory 模式：根证据不足时下钻命中子空间，带 space_id/trace/stop_reason', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage(['- [thermal/](spaces/thermal/wiki/index.md) — 子空间 thermal']), 'utf8');
    fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-pump', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal replacement torque specification.' }] });
    writeConfig(dir, { mode: 'directory', spaces: { thermal: owned('spaces/thermal') } });

    const result = queryWithSpaces(dir, 'hydraulic pump seal');
    assert.equal(result.spaces.mode, 'directory');
    assert.equal(result.spaces.stop_reason, 'completed');
    assert.equal(result.spaces.visited_nodes, 2);
    assert.equal(result.spaces.truncated, false);
    assert.equal(result.spaces.writes_nothing, true);
    assert.equal(result.spaces.summary_digest_only, true);
    assert.equal(result.answer_from, 'thermal');
    assert.equal(result.space_id, 'thermal');
    assert.ok(result.evidence_score > 0);
    assert.ok(result.pages.some((item) => item.space_id === 'thermal' && String(item.id).includes('thermal-pump')));
    assert.ok(result.pages.every((item) => item.space_id));
    const route = result.spaces.route;
    assert.equal(route.length, 2);
    assert.equal(route[0].space_id, 'root');
    assert.equal(route[0].used, true);
    assert.equal(route[1].space_id, 'thermal');
    assert.equal(route[1].used, true);
    assert.ok(route[1].route_score > 0);
    assert.equal(result.citations.every((item) => item.space_id === 'thermal'), true);
    assert.ok(noDerivedViews(dir));
  });
});

test('directory 模式：根本地证据充足时 local_sufficient，不再枚举子空间', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    const rootPages = [
      { id: 'pump-seal', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal replacement torque.' },
      { id: 'pump-seal-2', title: 'Hydraulic Pump Seal Inspection', conclusion: 'Hydraulic pump seal inspection interval.' },
    ];
    for (const item of rootPages) fs.writeFileSync(path.join(dir, 'wiki', `${item.id}.md`), page(item.id, item.title, item.conclusion), 'utf8');
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-pump', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal replacement torque.' }] });
    writeConfig(dir, { mode: 'directory', spaces: { thermal: owned('spaces/thermal') } });

    const result = queryWithSpaces(dir, 'hydraulic pump seal');
    assert.equal(result.spaces.stop_reason, 'local_sufficient');
    assert.equal(result.spaces.visited_nodes, 1);
    assert.equal(result.spaces.route.length, 1);
    assert.equal(result.answer_from, 'root');
    assert.ok(result.pages.every((item) => item.space_id === 'root'));
  });
});

test('directory 模式：节点预算耗尽→budget_exhausted 且不再返回子空间证据', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
    const childPage = [{ id: 'thermal-pump', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal replacement torque.' }];
    makeSpace(dir, 'thermal', { pages: childPage });
    makeSpace(dir, 'hydraulic', { pages: [childPage[0]] });
    writeConfig(dir, {
      mode: 'directory',
      spaces: { thermal: owned('spaces/thermal'), hydraulic: owned('spaces/hydraulic', { priority: 400 }) },
    });

    const result = queryWithSpaces(dir, 'hydraulic pump seal', { maxNodes: 1 });
    assert.equal(result.spaces.truncated, true);
    assert.equal(result.spaces.stop_reason, 'budget_exhausted');
    assert.equal(result.spaces.visited_nodes, 1);
    assert.equal(result.answer_from, 'root');
    assert.equal(result.pages.length, 0);
  });
});

test('外部空间默认不进入查询；allow_external 显式进入并标 degraded', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-spaces-ext-'));
    try {
      fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
      fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
      const batteryWiki = path.join(externalRoot, 'battery', 'wiki');
      fs.mkdirSync(batteryWiki, { recursive: true });
      fs.writeFileSync(path.join(batteryWiki, 'index.md'), indexPage([]), 'utf8');
      fs.writeFileSync(path.join(batteryWiki, 'external-pump.md'), page('external-pump', 'Hydraulic Pump Seal Replacement', 'Hydraulic pump seal external reference.'), 'utf8');
      const relRoot = path.relative(dir, externalRoot).split(path.sep).join('/');
      writeConfig(dir, {
        mode: 'directory',
        spaces: { battery: external(`${relRoot}/battery`, { degraded: true }) },
        external_roots: [relRoot],
      });

      const skipped = queryWithSpaces(dir, 'hydraulic pump seal');
      assert.deepEqual(skipped.spaces.external_skipped, ['battery']);
      assert.deepEqual(skipped.spaces.external_used, []);
      assert.equal(skipped.spaces.stop_reason, 'external_skipped');
      assert.ok(!skipped.pages.some((item) => item.space_id === 'battery'));
      assert.ok(skipped.spaces.route.some((item) => item.space_id === 'battery' && item.reason === 'external_skipped'));

      const used = queryWithSpaces(dir, 'hydraulic pump seal', { allowExternal: true });
      assert.deepEqual(used.spaces.external_used, ['battery']);
      assert.deepEqual(used.spaces.external_degraded, ['battery']);
      assert.equal(used.answer_from, 'battery');
      assert.ok(used.pages.some((item) => item.space_id === 'battery' && item.space_kind === 'external' && item.external_degraded === true));
    } finally {
      fs.rmSync(externalRoot, { recursive: true, force: true });
    }
  });
});

test('摘要确定性：同输入 digest 稳定，且不落 views/spaces', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    makeSpace(dir, 'thermal', {
      pages: [
        { id: 'thermal-a', title: '热管理基线', conclusion: '电池热管理基线。', tags: ['热管理'] },
        { id: 'thermal-b', title: '冷却液规格', conclusion: '冷却液规格。', tags: ['冷却'] },
      ],
    });
    const first = deterministicSpaceSummary(path.join(spacesRootDir(dir), 'thermal'), { space_id: 'thermal', workDir: dir });
    const second = deterministicSpaceSummary(path.join(spacesRootDir(dir), 'thermal'), { space_id: 'thermal', workDir: dir });
    assert.equal(first.digest, second.digest);
    assert.equal(first.generated_at, null);
    assert.equal(first.summary_digest_only, true);
    assert.equal(first.pages, 2);
    assert.equal(first.key_items.length, 2);
    assert.ok(noDerivedViews(dir));
    assert.equal(fs.existsSync(path.join(spacesRootDir(dir), 'thermal', 'views')), false);
  });
});

test('根投影：只读聚合 root + 子空间 decision items，前缀去重且不写 decision-window.json', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage(['- [thermal/](spaces/thermal/wiki/index.md) — 子空间 thermal']), 'utf8');
    fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-pump', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal torque.' }] });
    writeConfig(dir, { mode: 'directory', spaces: { thermal: owned('spaces/thermal') } });
    writeJson(path.join(dir, 'staging', 'cand-root.json'), {
      candidate_id: 'cand-root',
      page_id: 'weather',
      operation: 'replace',
      status: 'pending',
      created_at: '2026-12-20T00:00:00.000Z',
      evidence: [],
    });
    writeJson(path.join(spacesRootDir(dir), 'thermal', 'staging', 'cand-thermal.json'), {
      candidate_id: 'cand-thermal',
      page_id: 'thermal-pump',
      operation: 'replace',
      status: 'pending',
      created_at: '2026-12-21T00:00:00.000Z',
      evidence: [],
    });

    const projection = buildRootProjection(dir, { now: '2026-12-21T12:00:00.000Z' });
    assert.equal(projection.mode, 'directory');
    assert.equal(projection.writes_nothing, true);
    assert.equal(projection.truncated, false);
    assert.equal(projection.aggregated_spaces, 2);
    assert.equal(projection.spaces.length, 2);
    const ids = projection.items.map((item) => item.id);
    assert.ok(ids.includes('c:root:cand-root'));
    assert.ok(ids.includes('c:thermal:cand-thermal'));
    assert.ok(projection.items.some((item) => item.space_id === 'root' && item.source_id === 'cand-root'));
    assert.ok(projection.items.some((item) => item.space_id === 'thermal' && item.source_id === 'cand-thermal'));
    assert.equal(fs.existsSync(path.join(dir, 'state', 'decision-window.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'views', 'spaces')), false);
  });
});

test('根投影：空间数超过 projection_max_spaces 时截断并如实标记', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-pump', title: 'Hydraulic Pump Seal Replacement', conclusion: 'Hydraulic pump seal torque.' }] });
    makeSpace(dir, 'battery', { pages: [{ id: 'battery-a', title: 'Battery Cooling', conclusion: 'Battery cooling.' }] });
    makeSpace(dir, 'motor', { pages: [{ id: 'motor-a', title: 'Motor Control', conclusion: 'Motor control.' }] });
    writeConfig(dir, {
      mode: 'directory',
      spaces: { thermal: owned('spaces/thermal'), battery: owned('spaces/battery'), motor: owned('spaces/motor') },
    });
    const projection = buildRootProjection(dir, { maxSpaces: 2, now: '2026-12-21T12:00:00.000Z' });
    assert.equal(projection.truncated, true);
    assert.equal(projection.total_spaces, 4);
    assert.equal(projection.aggregated_spaces, 2);
    assert.equal(projection.spaces.length, 2);
  });
});

test('目录模式关闭（single）时根投影只回空壳，不聚合', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
    const projection = buildRootProjection(dir, { now: '2026-12-21T12:00:00.000Z' });
    assert.equal(projection.mode, 'single');
    assert.deepEqual(projection.items, []);
    assert.equal(projection.writes_nothing, true);
  });
});

test('scan：单模式直接跳过；根锁占用时不并发扫描', async () => {
  await withWork(async (dir) => {
    const singleRun = scanAllSpaces(dir, { tier: 'nightly', now: '2026-12-23T00:00:00.000Z' });
    assert.equal(singleRun.status, 'skipped');
    assert.equal(singleRun.reason, 'single_mode');

    writeConfig(dir, { mode: 'directory', spaces: { thermal: owned('spaces/thermal') } });
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-a', title: '热管理基线', conclusion: '电池热管理基线参数。', tags: ['热管理'] }] });
    writeJson(spacesScanLockFile(dir), {
      run_id: 'other-run',
      scope: 'all_spaces',
      pid: 1,
      started_at: '2026-12-22T23:50:00.000Z',
      expires_at: '2026-12-23T00:30:00.000Z',
    });
    const lockedRun = scanAllSpaces(dir, { tier: 'nightly', now: '2026-12-23T00:00:00.000Z' });
    assert.equal(lockedRun.status, 'skipped');
    assert.equal(lockedRun.reason, 'locked');
    assert.equal(lockedRun.lock_holder.run_id, 'other-run');
    assert.deepEqual(lockedRun.results, []);
    assert.equal(fs.existsSync(spacesScanLockFile(dir)), true); // 不是自己持有的锁，不得删除
  });
});

test('scan：逐空间串行，单空间锁被占记 skipped 不中断其它空间，根锁释放', async () => {
  await withWork(async (dir) => {
    writeConfig(dir, {
      mode: 'directory',
      spaces: {
        thermal: owned('spaces/thermal'),
        battery: owned('spaces/battery'),
        motor: owned('spaces/motor'),
      },
    });
    for (const spaceId of ['thermal', 'battery', 'motor']) {
      makeSpace(dir, spaceId, { pages: [{ id: `${spaceId}-a`, title: `${spaceId} 基线`, conclusion: `${spaceId} 基线结论。`, tags: ['热管理'] }] });
    }
    writeJson(path.join(spacesRootDir(dir), 'battery', 'state', 'scan.lock'), {
      run_id: 'other-space-run',
      tier: 'quick',
      pid: 1,
      started_at: '2026-12-22T23:50:00.000Z',
      expires_at: '2026-12-23T00:30:00.000Z',
    });

    const run = scanAllSpaces(dir, { tier: 'quick', trigger: 'manual', now: '2026-12-23T00:00:00.000Z' });
    assert.equal(run.status, 'partial');
    assert.equal(run.mode, 'directory');
    assert.ok(run.results.length >= 2);
    const thermal = run.results.find((item) => item.space_id === 'thermal');
    assert.ok(thermal);
    assert.notEqual(thermal.status, 'skipped');
    assert.ok(run.skipped_locked.some((item) => item.space_id === 'battery'));
    assert.equal(fs.existsSync(spacesScanLockFile(dir)), false);
    assert.equal(run.results.find((item) => item.space_id === 'motor')?.status !== 'failed', true);
  });
});

test('scan：--space 过滤只扫目标空间', async () => {
  await withWork(async (dir) => {
    writeConfig(dir, {
      mode: 'directory',
      spaces: { thermal: owned('spaces/thermal'), battery: owned('spaces/battery') },
    });
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-a', title: '热管理基线', conclusion: '电池热管理基线参数。', tags: ['热管理'] }] });
    makeSpace(dir, 'battery', { pages: [{ id: 'battery-a', title: '电池冷却', conclusion: '电池冷却参数。', tags: ['热管理'] }] });
    const run = scanAllSpaces(dir, { tier: 'quick', spaceId: 'thermal', now: '2026-12-23T00:00:00.000Z' });
    assert.equal(run.space_filter, 'thermal');
    assert.deepEqual(run.results.map((item) => item.space_id), ['thermal']);
    assert.deepEqual(run.skipped_external, []);
    assert.equal(fs.existsSync(spacesScanLockFile(dir)), false);
  });
});

test('scan：工作区缺 schedule.json 时返回 failed 而不是抛错', async () => {
  await withDir(async (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wiki', 'index.md'), indexPage([]), 'utf8');
    fs.writeFileSync(path.join(dir, 'wiki', 'weather.md'), page('weather', 'Weather Archive Log', 'Weather archive only.'), 'utf8');
    makeSpace(dir, 'thermal', { pages: [{ id: 'thermal-a', title: '热管理基线', conclusion: '电池热管理基线参数。', tags: ['热管理'] }] });
    writeConfig(dir, { mode: 'directory', spaces: { thermal: owned('spaces/thermal') } });
    const run = scanAllSpaces(dir, { tier: 'quick', now: '2026-12-23T00:00:00.000Z' });
    assert.equal(run.status, 'failed');
    assert.ok(run.reason);
    assert.deepEqual(run.results, []);
    assert.equal(fs.existsSync(spacesScanLockFile(dir)), false);
  });
});
