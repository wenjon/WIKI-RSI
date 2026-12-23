import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, writeJson } from '../src/lib/state.mjs';
import {
  SPACES_BUDGET_DEFAULTS,
  SPACES_MODES,
  adviseSpacesMode,
  defaultSpacesConfig,
  inspectSpacesStructure,
  readSpacesConfig,
  resolveSpacesMode,
  spacesConfigFile,
  spacesRootDir,
  validateSpacesConfig,
} from '../src/lib/spaces-config.mjs';

const REPO_ROOT = path.resolve('.');

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-spaces-config-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function listFiles(dir, prefix = '') {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(full, rel));
    else if (entry.isFile()) {
      const stat = fs.statSync(full);
      out.push(`${rel}:${stat.size}:${Math.round(stat.mtimeMs)}`);
    }
  }
  return out;
}

function runCli(dir, args) {
  return spawnSync(process.execPath, ['src/commands/spaces.mjs', ...args, '--work', dir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function writeSpaceSkeleton(dir, spaceId, pages = []) {
  const wikiDir = path.join(spacesRootDir(dir), spaceId, 'wiki');
  fs.mkdirSync(wikiDir, { recursive: true });
  for (const page of pages) fs.writeFileSync(path.join(wikiDir, `${page.id}.md`), page.content, 'utf8');
  if (!fs.existsSync(path.join(wikiDir, 'index.md'))) {
    fs.writeFileSync(path.join(wikiDir, 'index.md'), miniIndex(), 'utf8');
  }
}

function miniIndex() {
  return [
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
    '<!-- spaces:begin -->',
    '## 子知识库',
    '',
    '（暂无子库）',
    '<!-- spaces:end -->',
    '',
  ].join('\n');
}

test('默认工作区没有 spaces.json，resolveSpacesMode 回落 single 且 source=default', async () => {
  await withWork(async (dir) => {
    assert.equal(fs.existsSync(spacesConfigFile(dir)), false);
    const loaded = readSpacesConfig(dir);
    assert.equal(loaded.exists, false);
    assert.equal(loaded.config.mode, null);
    const mode = resolveSpacesMode(dir);
    assert.equal(mode.mode, 'single');
    assert.equal(mode.requested, null);
    assert.equal(mode.source, 'default');
    assert.equal(mode.auto_fallback, false);
    assert.equal(defaultSpacesConfig().version, 1);
  });
});

test('read-only status CLI 不创建任何文件（默认零落盘）', async () => {
  await withWork(async (dir) => {
    const before = listFiles(dir);
    const run = runCli(dir, ['status', '--json']);
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.command, 'status');
    assert.equal(payload.ok, true);
    assert.equal(payload.mode, 'single');
    assert.equal(payload.mode_source, 'default');
    assert.equal(payload.config_exists, false);
    assert.deepEqual(payload.budgets, { ...SPACES_BUDGET_DEFAULTS });
    assert.equal(payload.writes_nothing, true);
    const after = listFiles(dir);
    assert.deepEqual(after, before);
    assert.equal(fs.existsSync(spacesConfigFile(dir)), false);
    assert.equal(fs.existsSync(path.join(dir, 'views', 'spaces')), false);
  });
});

test('显式 mode=directory / single 与策略包回落、auto 降级、未实现模式', async () => {
  await withWork(async (dir) => {
    writeJson(spacesConfigFile(dir), { version: 1, mode: 'directory', external_roots: [], spaces: {} });
    const directory = resolveSpacesMode(dir);
    assert.equal(directory.mode, 'directory');
    assert.equal(directory.requested, 'directory');
    assert.equal(directory.source, 'spaces.json');
    assert.equal(directory.unsupported, false);

    writeJson(spacesConfigFile(dir), { version: 1, mode: 'single', external_roots: [], spaces: {} });
    assert.equal(resolveSpacesMode(dir).mode, 'single');

    fs.rmSync(spacesConfigFile(dir));
    fs.mkdirSync(path.join(dir, 'policy'), { recursive: true });
    writeJson(path.join(dir, 'policy', 'active.json'), { config: { spaces: { mode: 'directory' } } });
    const fromPolicy = resolveSpacesMode(dir);
    assert.equal(fromPolicy.mode, 'directory');
    assert.equal(fromPolicy.source, 'policy');

    fs.rmSync(path.join(dir, 'policy', 'active.json'));
    writeJson(spacesConfigFile(dir), { version: 1, mode: 'auto', external_roots: [], spaces: {} });
    const auto = resolveSpacesMode(dir);
    assert.equal(auto.mode, 'single');
    assert.equal(auto.auto_fallback, true);
    assert.ok(String(auto.source).includes('auto'));

    for (const mode of ['aggregated', 'full', 'nonsense']) {
      writeJson(spacesConfigFile(dir), { version: 1, mode, external_roots: [], spaces: {} });
      assert.throws(() => resolveSpacesMode(dir), (error) => error.code === 'SPACE_MODE_UNSUPPORTED');
    }
    assert.deepEqual(SPACES_MODES, ['single', 'directory', 'aggregated', 'full']);
  });
});

test('schema 校验：kind/path 不一致、sync_policy、外部健康、越界、realpath 别名', async () => {
  await withWork(async (dir) => {
    const spacesRoot = spacesRootDir(dir);
    fs.mkdirSync(path.join(spacesRoot, 'thermal', 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(spacesRoot, 'thermal', 'wiki', 'index.md'), miniIndex(), 'utf8');

    const caseChecks = [];
    caseChecks.push([
      'owned 越界',
      { version: 1, spaces: { thermal: { path: '../outside', kind: 'owned' } }, external_roots: [] },
      'SPACE_PATH_ESCAPE',
    ]);
    caseChecks.push([
      'kind external 落在工作区内',
      { version: 1, spaces: { thermal: { path: 'spaces/thermal', kind: 'external' } }, external_roots: ['../ext'] },
      'SPACE_ATTRIBUTE_INVALID',
    ]);
    caseChecks.push([
      'external 缺 commit/source_digest',
      { version: 1, spaces: { ext: { path: '../ext', kind: 'external' } }, external_roots: ['../ext'] },
      'SPACE_EXTERNAL_UNHEALTHY',
    ]);
    caseChecks.push([
      '未知 sync_policy',
      { version: 1, spaces: { thermal: { path: 'spaces/thermal', kind: 'owned', sync_policy: 'hourly' } }, external_roots: [] },
      'SPACE_ATTRIBUTE_INVALID',
    ]);
    for (const [name, config, code] of caseChecks) {
      const result = validateSpacesConfig(dir, config);
      assert.equal(result.ok, false, name);
      assert.ok(result.errors.some((item) => item.code === code), `${name} 应报告 ${code}，实际 ${result.errors.map((item) => item.code).join(',')}`);
    }

    const aliasConfig = {
      version: 1,
      spaces: {
        thermal: { path: 'spaces/thermal', kind: 'owned' },
        thermal2: { path: 'spaces/thermal', kind: 'owned' },
      },
      external_roots: [],
    };
    const alias = validateSpacesConfig(dir, aliasConfig);
    assert.ok(alias.errors.some((item) => item.code === 'SPACE_CYCLE_OR_ALIAS'));

    const healthy = validateSpacesConfig(dir, {
      version: 1,
      spaces: { thermal: { path: 'spaces/thermal', kind: 'owned', priority: 500, sync_policy: 'manual', enabled: true } },
      external_roots: [],
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.spaces.length, 1);
    assert.equal(healthy.spaces[0].space_id, 'thermal');
  });
});

test('readSpacesConfig 对坏 JSON 与不支持版本抛明确错误码', async () => {
  await withWork(async (dir) => {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(spacesConfigFile(dir), '{ not json', 'utf8');
    assert.throws(() => readSpacesConfig(dir), (error) => error.code === 'SPACE_CONFIG_UNREADABLE');
    writeJson(spacesConfigFile(dir), { version: 2, spaces: {} });
    assert.throws(() => readSpacesConfig(dir), (error) => error.code === 'SPACE_CONFIG_INVALID');
  });
});

test('advise 只给推荐：无子空间→single，有子空间→directory，且绝不写配置', async () => {
  await withWork(async (dir) => {
    const single = adviseSpacesMode(dir);
    assert.equal(single.recommended, 'single');
    assert.equal(single.writes_nothing, true);
    assert.equal(fs.existsSync(spacesConfigFile(dir)), false);

    writeSpaceSkeleton(dir, 'thermal', [
      { id: 'thermal-a', content: miniPage('thermal-a', '热管理基线', '电池热管理基线参数。') },
      { id: 'thermal-b', content: miniPage('thermal-b', '冷却液规格', '冷却液规格与更换周期。') },
      { id: 'thermal-c', content: miniPage('thermal-c', '热失控告警', '热失控提前告警阈值。') },
    ]);
    const structure = inspectSpacesStructure(dir);
    assert.equal(structure.child_space_count, 1);
    assert.equal(structure.total_pages, 14 + 3);

    const advised = adviseSpacesMode(dir);
    assert.equal(advised.recommended, 'directory');
    assert.ok(advised.reasons.length >= 1);
    assert.equal(advised.inputs.child_space_count, 1);
    assert.equal(fs.existsSync(spacesConfigFile(dir)), false);
  });
});

test('CLI init/status/register/advise 的 JSON 字段与退出码', async () => {
  await withWork(async (dir) => {
    const initRun = runCli(dir, ['init', '--json']);
    assert.equal(initRun.status, 0, initRun.stderr);
    const initPayload = JSON.parse(initRun.stdout);
    assert.equal(initPayload.command, 'init');
    assert.equal(initPayload.status, 'created');
    assert.equal(initPayload.config.mode, 'directory');
    const written = JSON.parse(fs.readFileSync(spacesConfigFile(dir), 'utf8'));
    assert.equal(written.version, 1);
    assert.equal(written.mode, 'directory');

    const secondInit = runCli(dir, ['init', '--json']);
    assert.equal(secondInit.status, 0);
    assert.equal(JSON.parse(secondInit.stdout).status, 'exists');

    const statusRun = runCli(dir, ['status', '--json']);
    assert.equal(statusRun.status, 0, statusRun.stderr);
    const statusPayload = JSON.parse(statusRun.stdout);
    assert.equal(statusPayload.mode, 'directory');
    assert.equal(statusPayload.config_exists, true);
    assert.equal(statusPayload.command, 'status');
    // directory 模式下根 wiki/index.md 还没有受管区块：审计如实报 SPACE_BARE_INDEX，status 不掩盖。
    assert.equal(statusPayload.audit.ok, false);
    assert.ok(statusPayload.audit.counts.SPACE_BARE_INDEX >= 1);

    const registerRun = runCli(dir, ['register', '--id', 'thermal', '--json']);
    assert.equal(registerRun.status, 0, registerRun.stderr);
    const registerPayload = JSON.parse(registerRun.stdout);
    assert.equal(registerPayload.ok, true);
    assert.equal(registerPayload.space_id, 'thermal');
    assert.ok(registerPayload.created.includes(path.join('spaces', 'thermal', 'wiki', 'index.md').replaceAll('\\', '/')));
    assert.ok(fs.existsSync(path.join(spacesRootDir(dir), 'thermal', 'wiki', 'index.md')));
    const configAfter = JSON.parse(fs.readFileSync(spacesConfigFile(dir), 'utf8'));
    assert.equal(configAfter.spaces.thermal.path, 'spaces/thermal');
    assert.equal(configAfter.spaces.thermal.kind, 'owned');

    const secondRegister = runCli(dir, ['register', '--id', 'thermal', '--json']);
    assert.equal(secondRegister.status, 0);
    assert.deepEqual(JSON.parse(secondRegister.stdout).created, []);

    const adviseRun = runCli(dir, ['advise', '--json']);
    assert.equal(adviseRun.status, 0, adviseRun.stderr);
    const advisePayload = JSON.parse(adviseRun.stdout);
    assert.equal(advisePayload.command, 'advise');
    assert.equal(advisePayload.recommended, 'directory');
    assert.equal(advisePayload.writes_nothing, true);

    const unknown = runCli(dir, ['frobnicate']);
    assert.equal(unknown.status, 1);
    assert.ok(unknown.stderr.includes('未知子命令'));

    const badMode = runCli(dir, ['init', '--mode', 'aggregated']);
    assert.equal(badMode.status, 1);
    assert.ok(fs.existsSync(spacesConfigFile(dir))); // init 失败不应删除既有配置
  });
});

function miniPage(id, title, conclusion) {
  return [
    '---',
    `id: ${id}`,
    `title: ${title}`,
    'type: concept',
    'aliases: []',
    'tags: [热管理]',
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
