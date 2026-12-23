import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, writeJson } from '../src/lib/state.mjs';
import { SPACES_BEGIN, SPACES_END, SPACES_HEADING } from '../src/lib/store.mjs';
import { spacesConfigFile, spacesRootDir, spacesRepairDir } from '../src/lib/spaces-config.mjs';
import { buildSpacesAudit, verifySpacesStructure, generateSpacesRepair } from '../src/lib/spaces-audit.mjs';

const REPO_ROOT = path.resolve('.');

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-spaces-audit-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function miniPage(id, title, conclusion, tags = ['热管理']) {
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

function spaceIndex(extraLines = null) {
  const body = extraLines ?? ['（暂无子库）'];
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
    SPACES_BEGIN,
    SPACES_HEADING,
    '',
    ...body,
    SPACES_END,
    '',
  ].join('\n');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function setRootBlock(dir, lines) {
  const indexPath = path.join(dir, 'wiki', 'index.md');
  const existing = fs.readFileSync(indexPath, 'utf8');
  const pattern = new RegExp(`${escapeRegExp(SPACES_BEGIN)}[\\s\\S]*?${escapeRegExp(SPACES_END)}\\n?`, 'g');
  const stripped = existing.replace(pattern, '').replace(/\s+$/, '');
  const block = lines === null
    ? ''
    : [SPACES_BEGIN, SPACES_HEADING, '', ...(lines.length ? lines : ['（暂无子库）']), SPACES_END].join('\n');
  fs.writeFileSync(indexPath, block ? `${stripped}\n\n${block}\n` : `${stripped}\n`, 'utf8');
}

function thermalLink() {
  return '- [thermal/](spaces/thermal/wiki/index.md) — 子空间 thermal';
}

function writeSpace(dir, spaceId, { pages = [], childSpaces = [], indexExtra = null } = {}) {
  const wikiDir = path.join(spacesRootDir(dir), spaceId, 'wiki');
  fs.mkdirSync(wikiDir, { recursive: true });
  fs.writeFileSync(path.join(wikiDir, 'index.md'), spaceIndex(indexExtra), 'utf8');
  for (const page of pages) fs.writeFileSync(path.join(wikiDir, `${page.id}.md`), page.content ?? miniPage(page.id, page.title ?? page.id, page.conclusion ?? '结论。'), 'utf8');
  for (const child of childSpaces) writeSpace(dir, path.join(spaceId, child), { pages: [] });
}

function writeConfig(dir, { mode = 'directory', spaces = {}, external_roots = [] } = {}) {
  writeJson(spacesConfigFile(dir), { version: 1, mode, spaces, external_roots });
}

function ownedSpace(pathValue, extra = {}) {
  return { path: pathValue, kind: 'owned', priority: 500, sync_policy: 'manual', enabled: true, ...extra };
}

function externalSpace(pathValue, extra = {}) {
  return { path: pathValue, kind: 'external', priority: 300, sync_policy: 'manual', enabled: true, ...extra };
}

const THERMAL_PAGES = [
  { id: 'thermal-a', title: '热管理基线', conclusion: '电池热管理基线参数。' },
  { id: 'thermal-b', title: '冷却液规格', conclusion: '冷却液规格与更换周期。' },
  { id: 'thermal-c', title: '热失控告警', conclusion: '热失控提前告警阈值。' },
];

function healthyWorkspace(dir, { pages = THERMAL_PAGES, childSpaces = [], mode = 'directory', spaces = null } = {}) {
  writeSpace(dir, 'thermal', { pages, childSpaces });
  writeConfig(dir, {
    mode,
    spaces: spaces ?? { thermal: ownedSpace('spaces/thermal') },
  });
  setRootBlock(dir, [thermalLink()]);
}

function problemCodes(audit) {
  return audit.problems.map((item) => item.code);
}

function snapshotFiles(dir, prefix = '') {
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
    if (entry.isDirectory()) out.push(...snapshotFiles(full, rel));
    else if (entry.isFile()) {
      const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      out.push(`${rel}:${digest}`);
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

test('健康目录空间：双向契约一致、零写入', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    const before = snapshotFiles(dir);
    const audit = buildSpacesAudit(dir);
    const after = snapshotFiles(dir);
    assert.equal(audit.ok, true);
    assert.equal(audit.mode, 'directory');
    assert.equal(audit.problems.length, 0);
    assert.equal(audit.zero_write, true);
    assert.deepEqual(after, before);
    assert.equal(fs.existsSync(path.join(dir, 'views', 'spaces')), false);
    assert.equal(audit.spaces.length, 2);
    const root = audit.spaces.find((space) => space.space_id === 'root');
    assert.deepEqual(root.entries, ['thermal']);
    assert.deepEqual(root.expected_children, ['thermal']);
    const thermal = audit.spaces.find((space) => space.space_id === 'thermal');
    assert.equal(thermal.entries.length, 0);
    assert.equal(thermal.expected_children.length, 0);
  });
});

test('缺受管区块：SPACE_BARE_INDEX + SPACE_MISSING_ENTRY', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    setRootBlock(dir, null);
    const audit = buildSpacesAudit(dir);
    const codes = problemCodes(audit);
    assert.equal(audit.ok, false);
    assert.ok(codes.includes('SPACE_BARE_INDEX'));
    assert.ok(codes.includes('SPACE_MISSING_ENTRY'));
    const missing = audit.problems.find((item) => item.code === 'SPACE_MISSING_ENTRY');
    assert.ok(missing.fix.includes('spaces/thermal/wiki/index.md'));
  });
});

test('重复条目与过期条目', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    setRootBlock(dir, [thermalLink(), thermalLink()]);
    const duplicate = buildSpacesAudit(dir);
    assert.ok(problemCodes(duplicate).includes('SPACE_DUPLICATE_ENTRY'));
    assert.equal(duplicate.counts.SPACE_DUPLICATE_ENTRY, 1);

    setRootBlock(dir, [thermalLink(), '- [ghost/](spaces/ghost/wiki/index.md) — 子空间 ghost']);
    const stale = buildSpacesAudit(dir);
    assert.ok(problemCodes(stale).includes('SPACE_STALE_ENTRY'));
    assert.equal(stale.ok, false);
  });
});

test('非法条目：非条目行、原始 #、坏标记', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    setRootBlock(dir, [thermalLink(), '随便写一行']);
    const stray = buildSpacesAudit(dir);
    assert.ok(problemCodes(stray).includes('SPACE_INVALID_ENTRY'));

    setRootBlock(dir, ['- [thermal/](spaces/thermal/wiki/index.md#frag) — 子空间 thermal']);
    const hashTarget = buildSpacesAudit(dir);
    assert.ok(problemCodes(hashTarget).includes('SPACE_INVALID_ENTRY'));

    const indexPath = path.join(dir, 'wiki', 'index.md');
    const text = fs.readFileSync(indexPath, 'utf8');
    fs.writeFileSync(indexPath, text.replace(SPACES_END, ''), 'utf8');
    const brokenMarker = buildSpacesAudit(dir);
    assert.ok(problemCodes(brokenMarker).includes('SPACE_INVALID_ENTRY'));
    assert.equal(brokenMarker.ok, false);
  });
});

test('PATH_ESCAPE：相对链接越出工作区且未声明 external_roots', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    setRootBlock(dir, [thermalLink(), '- [outside/](../outside/wiki/index.md) — 外部空间']);
    const audit = buildSpacesAudit(dir);
    assert.ok(problemCodes(audit).includes('SPACE_PATH_ESCAPE'));
    assert.equal(audit.ok, false);
  });
});

test('CROSS_BOUNDARY：指向另一个空间的内部页面（非直接子空间）', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    const notesDir = path.join(spacesRootDir(dir), 'thermal', 'notes', 'wiki');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'index.md'), spaceIndex(), 'utf8');
    setRootBlock(dir, [thermalLink(), '- [notes/](spaces/thermal/notes/wiki/index.md) — 错误层级']);
    const audit = buildSpacesAudit(dir);
    assert.ok(problemCodes(audit).includes('SPACE_CROSS_BOUNDARY'));
    assert.equal(audit.ok, false);
  });
});

test('UNREGISTERED_MOUNT：external_roots 已声明但未登记 external 空间', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-ext-'));
    try {
      const externalWiki = path.join(externalRoot, 'battery', 'wiki');
      fs.mkdirSync(externalWiki, { recursive: true });
      fs.writeFileSync(path.join(externalWiki, 'index.md'), spaceIndex(), 'utf8');
      const rel = path.relative(dir, path.join(externalRoot, 'battery'));
      writeConfig(dir, { mode: 'directory', spaces: { thermal: ownedSpace('spaces/thermal') }, external_roots: [path.relative(dir, externalRoot)] });
      setRootBlock(dir, [thermalLink(), `- [battery/](${rel.split(path.sep).join('/').split('/').map((part) => encodeURIComponent(part)).join('/')}/wiki/index.md) — 只读外部挂载`]);
      const audit = buildSpacesAudit(dir);
      assert.ok(problemCodes(audit).includes('SPACE_UNREGISTERED_MOUNT'));
      assert.equal(audit.ok, false);
    } finally {
      fs.rmSync(externalRoot, { recursive: true, force: true });
    }
  });
});

test('EXTERNAL_UNHEALTHY：已登记 external 目标目录不存在', async () => {
  await withWork(async (dir) => {
    writeSpace(dir, 'thermal', { pages: THERMAL_PAGES });
    const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-ext-'));
    try {
      const relRoot = path.relative(dir, externalRoot);
      writeConfig(dir, {
        mode: 'directory',
        spaces: {
          thermal: ownedSpace('spaces/thermal'),
          battery: externalSpace(`${relRoot}/battery`, { commit: 'abc123', source_digest: 'sha256:deadbeef' }),
        },
        external_roots: [relRoot],
      });
      setRootBlock(dir, [thermalLink()]);
      const audit = buildSpacesAudit(dir);
      assert.ok(problemCodes(audit).includes('SPACE_EXTERNAL_UNHEALTHY'));
      assert.equal(audit.ok, false);
    } finally {
      fs.rmSync(externalRoot, { recursive: true, force: true });
    }
  });
});

test('TOO_SMALL 只是警告，不阻断', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir, { pages: [] });
    const audit = buildSpacesAudit(dir);
    assert.equal(audit.ok, true);
    const warning = audit.problems.find((item) => item.code === 'SPACE_TOO_SMALL');
    assert.ok(warning);
    assert.equal(warning.severity, 'warning');
    const verify = verifySpacesStructure(dir);
    assert.equal(verify.ok, true);
    assert.equal(verify.problems.length, 0);
    assert.equal(verify.warnings.length, audit.warnings);
  });
});

test('UNREADABLE：非 UTF-8 空间入口阻断审计', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    const indexPath = path.join(spacesRootDir(dir), 'thermal', 'wiki', 'index.md');
    fs.writeFileSync(indexPath, Buffer.from([0xff, 0xfe, 0x00, 0x01, 0xd8, 0x00]), 'binary');
    const audit = buildSpacesAudit(dir);
    assert.ok(problemCodes(audit).includes('SPACE_UNREADABLE'));
    assert.equal(audit.ok, false);
  });
});

test('SPACE_MODE_UNSUPPORTED：aggregated/full 显式报错不假装支持', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir, { mode: 'aggregated' });
    const audit = buildSpacesAudit(dir);
    assert.ok(problemCodes(audit).includes('SPACE_MODE_UNSUPPORTED'));
    assert.equal(audit.ok, false);
    assert.equal(audit.mode, 'single');
  });
});

test('CLI audit/verify：退出码与 JSON 输出', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    const healthy = runCli(dir, ['audit', '--json']);
    assert.equal(healthy.status, 0, healthy.stderr);
    const healthyPayload = JSON.parse(healthy.stdout);
    assert.equal(healthyPayload.command, 'audit');
    assert.equal(healthyPayload.ok, true);

    setRootBlock(dir, null);
    const failing = runCli(dir, ['audit', '--json']);
    assert.equal(failing.status, 1);
    const failingPayload = JSON.parse(failing.stdout);
    assert.equal(failingPayload.ok, false);
    assert.ok(failingPayload.problems.some((item) => item.code === 'SPACE_MISSING_ENTRY'));

    const verify = runCli(dir, ['verify', '--json']);
    assert.equal(verify.status, 1);
    const verifyPayload = JSON.parse(verify.stdout);
    assert.equal(verifyPayload.command, 'verify');
    assert.equal(verifyPayload.ok, false);
    assert.equal(verifyPayload.zero_write, true);
  });
});

test('repair 生成受管区块候选但不改 index.md；dry-run 不写盘；候选 ID 确定性', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    setRootBlock(dir, null);
    const indexPath = path.join(dir, 'wiki', 'index.md');
    const before = crypto.createHash('sha256').update(fs.readFileSync(indexPath)).digest('hex');

    const dry = generateSpacesRepair(dir, { dryRun: true });
    assert.equal(dry.dry_run, true);
    assert.equal(dry.candidate_count, 1);
    assert.equal(dry.wrote.length, 0);
    assert.equal(dry.applied, false);
    assert.equal(fs.existsSync(spacesRepairDir(dir)), false);
    const dryCandidate = dry.candidates[0];
    assert.equal(dryCandidate.operation, 'APPEND_MANAGED_BLOCK');
    assert.equal(dryCandidate.old_block, null);
    assert.ok(dryCandidate.new_block.includes(SPACES_BEGIN));
    assert.ok(dryCandidate.patched_index_text.includes('spaces/thermal/wiki/index.md'));
    assert.match(dry.note, /未接入|降级/);

    const written = generateSpacesRepair(dir);
    assert.equal(written.wrote.length, 1);
    assert.ok(fs.existsSync(path.join(spacesRepairDir(dir), `${written.candidates[0].candidate_id}.json`)));
    const after = crypto.createHash('sha256').update(fs.readFileSync(indexPath)).digest('hex');
    assert.equal(after, before);
    const saved = JSON.parse(fs.readFileSync(path.join(spacesRepairDir(dir), `${written.candidates[0].candidate_id}.json`), 'utf8'));
    assert.equal(saved.old_block, null);
    assert.equal(saved.applied, false);
    assert.equal(saved.integration, 'pending_gate_and_batch');

    const again = generateSpacesRepair(dir);
    assert.equal(again.candidates[0].candidate_id, dryCandidate.candidate_id);
    assert.equal(again.candidate_count, 1);
  });
});

test('repair 对已一致契约不产生候选', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    const repair = generateSpacesRepair(dir, { dryRun: true });
    assert.equal(repair.candidate_count, 0);
    assert.match(repair.note, /一致/);
  });
});

test('审计问题排序确定性：同输入多次运行结果稳定', async () => {
  await withWork(async (dir) => {
    healthyWorkspace(dir);
    setRootBlock(dir, null);
    const first = buildSpacesAudit(dir, { now: '2026-12-23T00:00:00.000Z' });
    const second = buildSpacesAudit(dir, { now: '2026-12-23T00:00:00.000Z' });
    assert.deepEqual(first.problems, second.problems);
    assert.equal(first.generated_at, second.generated_at);

    const repoSorted = [...first.problems].sort((a, b) => (
      a.severity.localeCompare(b.severity)
      || a.path.localeCompare(b.path)
      || a.code.localeCompare(b.code)
    ));
    assert.deepEqual(first.problems.map((item) => `${item.code}|${item.path}`), repoSorted.map((item) => `${item.code}|${item.path}`));
  });
});
