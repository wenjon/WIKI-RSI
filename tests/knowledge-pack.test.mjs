import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork, workPaths, readJson, writeJson } from '../src/lib/state.mjs';
import { loadStore } from '../src/lib/store.mjs';
import {
  buildKnowledgePack,
  exportKnowledgePack,
  verifyKnowledgePack,
  knowledgePackDir,
  KNOWLEDGE_PACK_SCHEMA,
} from '../src/lib/knowledge-pack.mjs';
import { loadClaims, saveClaims } from '../src/lib/claims.mjs';
import { ingestDoc } from '../src/lib/ingest.mjs';
import { buildStructureViews, verifyStructureViews } from '../src/lib/structure.mjs';

const REPO_ROOT = path.resolve('.');

const CLAIM_KEYS = [
  'claim_id', 'logical_key', 'entity', 'key', 'scope', 'value', 'status',
  'evidence_grade', 'qualifiers', 'validity', 'evidence_refs', 'stale', 'disputed', 'relations',
];
const PAGE_KEYS = [
  'page_id', 'title', 'type', 'version', 'updated_at', 'body_md', 'sources', 'links', 'stale', 'disputed',
];

const compareText = (a, b) => {
  const x = String(a ?? '');
  const y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
};

const sha256HexOfBuffer = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

async function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-kpack-'));
  try {
    ensureWork(dir, { reset: true });
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readJsonl(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}

function expectedPackChecksum(files) {
  const parts = [...files].sort((a, b) => compareText(a.path, b.path)).map((entry) => entry.sha256).join('');
  return `sha256:${crypto.createHash('sha256').update(parts, 'utf8').digest('hex')}`;
}

test('buildKnowledgePack：条目白名单、排序与链接完整', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const packDir = knowledgePackDir(dir);
    await ingestDoc(dir, 'dfmea-003', { today: '2026-12-17' });
    await ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17' });

    const store = loadStore(dir);
    const pack = buildKnowledgePack(dir, { now: '2026-12-18T00:00:00.000Z' });

    // 只读构建：不得创建 views/knowledge-pack。
    assert.equal(fs.existsSync(path.join(p.viewsDir, 'knowledge-pack')), false);

    assert.equal(pack.schema_version, KNOWLEDGE_PACK_SCHEMA);
    assert.equal(pack.space_id, 'root');
    assert.equal(pack.generated_at, '2026-12-18T00:00:00.000Z');
    assert.match(pack.pack_id, /^kp_[0-9a-z]+$/);
    assert.equal(pack.acl.space_id, 'root');
    assert.equal(pack.acl.filtered, false);
    assert.deepEqual(pack.acl.denied_spaces, []);
    assert.deepEqual(pack.limitations, []);
    assert.equal(typeof pack.source.claims_version, 'number');
    if (pack.source.commit) {
      assert.equal(pack.pack_id, `kp_${String(pack.source.commit).slice(0, 12)}`);
    }

    // 页面：等于内容页集合，按 page_id 字典序。
    const contentPageIds = [...store.contentPages].map((page) => page.id).sort(compareText);
    const pageIds = pack.items.pages.map((page) => page.page_id);
    assert.deepEqual(pageIds, contentPageIds);
    assert.ok(pageIds.length >= 10);
    for (const page of pack.items.pages) {
      assert.deepEqual(Object.keys(page).sort(), [...PAGE_KEYS].sort());
      assert.equal(page.stale, false);
      assert.equal(page.disputed, false);
      assert.equal(Array.isArray(page.sources), true);
      assert.equal(typeof page.body_md, 'string');
      assert.equal(Array.isArray(page.links), true);
      // 页面链接只含已解析的目标页 id，且排除自链接。
      for (const target of page.links) {
        assert.ok(store.get(target), `页面 ${page.page_id} 的链接目标 ${target} 应可解析`);
        assert.notEqual(target, page.page_id);
      }
    }
    const bushingPage = pack.items.pages.find((page) => page.page_id === 'stabilizer-bushing');
    assert.ok(bushingPage);
    assert.ok(bushingPage.body_md.includes('扭矩'));

    // Claim：只含白名单字段，不含原始引文/账本内部字段；按 claim_id 字典序。
    const ledger = loadClaims(dir).claims;
    assert.ok(ledger.length >= 3);
    const claimIds = pack.items.claims.map((claim) => claim.claim_id);
    assert.deepEqual(claimIds, [...claimIds].sort(compareText));
    assert.equal(pack.items.claims.length, ledger.length);
    for (const claim of pack.items.claims) {
      assert.deepEqual(Object.keys(claim).sort(), [...CLAIM_KEYS].sort());
      assert.equal(Object.hasOwn(claim, 'sources'), false);
      assert.equal(Object.hasOwn(claim, 'authority'), false);
      assert.equal(Object.hasOwn(claim, 'quote'), false);
      assert.equal(JSON.stringify(claim).includes('quote'), false);
      assert.equal(Array.isArray(claim.evidence_refs), true);
      assert.equal(typeof claim.evidence_grade, 'string');
      assert.deepEqual(claim.qualifiers, {});
      assert.deepEqual(claim.relations, []);
      assert.equal(claim.stale, ['superseded', 'invalidated'].includes(claim.status));
      assert.equal(claim.disputed, claim.status === 'disputed');
    }
    const torqueClaim = pack.items.claims.find((claim) => claim.key === 'torque_nm' && claim.entity === 'stabilizer-bushing');
    assert.ok(torqueClaim);
    assert.equal(torqueClaim.status, 'active');
    assert.deepEqual(torqueClaim.evidence_refs, ['dfmea-003']);
    assert.equal(torqueClaim.stale, false);
    assert.equal(torqueClaim.disputed, false);

    // 术语：按 id 字典序，字段完整，不含 glossary 内部元数据。
    assert.deepEqual(
      pack.items.glossary.map((entity) => entity.id),
      [...pack.items.glossary.map((entity) => entity.id)].sort(compareText),
    );
    assert.ok(pack.items.glossary.length >= 10);
    for (const entity of pack.items.glossary) {
      assert.deepEqual(
        Object.keys(entity).sort(),
        ['id', 'summary', 'surface_forms', 'title', 'type'],
      );
      assert.equal(Array.isArray(entity.surface_forms), true);
    }

    // 链接：按 from,to 字典序；同时含页面链与 Claim 归属链。
    assert.deepEqual(
      pack.items.links.map((link) => `${link.from}\u0000${link.to}\u0000${link.kind}`),
      [...pack.items.links.map((link) => `${link.from}\u0000${link.to}\u0000${link.kind}`)].sort(compareText),
    );
    for (const link of pack.items.links) {
      assert.deepEqual(Object.keys(link).sort(), ['from', 'kind', 'to']);
      assert.ok(['page', 'claim'].includes(link.kind));
    }
    const pageEdges = pack.items.links.filter((link) => link.kind === 'page');
    const claimEdges = pack.items.links.filter((link) => link.kind === 'claim');
    assert.ok(pageEdges.length > 0, '应存在页面间链接');
    assert.ok(claimEdges.length > 0, '应存在页面→Claim 归属链接');
    for (const edge of claimEdges) {
      assert.ok(pageIds.includes(edge.from), `Claim 链接的 from 应为导出的页面：${edge.from}`);
      assert.ok(claimIds.includes(edge.to), `Claim 链接的 to 应为导出的 Claim：${edge.to}`);
    }

    // 计数与条目一致。
    assert.deepEqual(pack.counts, {
      claims: pack.items.claims.length,
      pages: pack.items.pages.length,
      glossary: pack.items.glossary.length,
      links: pack.items.links.length,
    });
  });
});

test('exportKnowledgePack：manifest 校验和、幂等重建与 verify 通过', async () => {
  await withWork(async (dir) => {
    const packDir = knowledgePackDir(dir);
    const first = exportKnowledgePack(dir, { now: '2026-12-18T00:00:00.000Z' });
    assert.equal(first.pack_dir, packDir);
    const manifestPath = path.join(packDir, 'manifest.json');
    const manifest = readJson(manifestPath);
    assert.deepEqual(first.manifest, manifest);

    assert.equal(manifest.schema_version, KNOWLEDGE_PACK_SCHEMA);
    assert.equal(manifest.space_id, 'root');
    assert.equal(manifest.generated_at, '2026-12-18T00:00:00.000Z');
    assert.deepEqual(manifest.counts, first.pack.counts);
    assert.deepEqual(manifest.files.map((entry) => entry.path).sort(compareText), [
      'claims.jsonl', 'glossary.json', 'links.json', 'pages.jsonl',
    ]);
    for (const entry of manifest.files) {
      const full = path.join(packDir, entry.path);
      assert.equal(fs.existsSync(full), true, `${entry.path} 应存在`);
      const buffer = fs.readFileSync(full);
      assert.equal(entry.sha256, `sha256:${sha256HexOfBuffer(buffer)}`);
      assert.equal(entry.bytes, Buffer.byteLength(buffer));
    }
    assert.equal(manifest.checksum, expectedPackChecksum(manifest.files));
    assert.equal(manifest.stale_count, first.pack.items.claims.filter((claim) => claim.stale).length);
    assert.equal(manifest.disputed_count, first.pack.items.claims.filter((claim) => claim.disputed).length);

    // 数据文件内容与内存包一致。
    assert.deepEqual(readJsonl(path.join(packDir, 'claims.jsonl')), first.pack.items.claims);
    assert.deepEqual(readJsonl(path.join(packDir, 'pages.jsonl')), first.pack.items.pages);
    assert.deepEqual(readJson(path.join(packDir, 'glossary.json')), first.pack.items.glossary);
    assert.deepEqual(readJson(path.join(packDir, 'links.json')), first.pack.items.links);

    const verified = verifyKnowledgePack(dir);
    assert.deepEqual(Object.keys(verified).sort(), [
      'actual', 'checksum', 'disputed_count', 'issues', 'ok', 'stale_count',
    ]);
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.issues, []);
    assert.equal(verified.checksum, manifest.checksum);
    assert.equal(verified.actual, manifest.checksum);

    // 幂等：不同 generated_at 重建，数据文件逐字节一致、checksum 不变。
    const second = exportKnowledgePack(dir, { now: '2027-01-01T01:02:03.000Z' });
    assert.equal(second.manifest.checksum, manifest.checksum);
    for (const rel of ['claims.jsonl', 'pages.jsonl', 'glossary.json', 'links.json']) {
      const before = fs.readFileSync(path.join(packDir, rel));
      // 重新导出后仍是同一份内容（这里用 manifest 记录的 sha 直接比对）。
      assert.equal(`sha256:${sha256HexOfBuffer(before)}`,
        manifest.files.find((entry) => entry.path === rel).sha256);
    }
    const again = readJson(manifestPath);
    const normalize = (value) => {
      const copy = JSON.parse(JSON.stringify(value));
      delete copy.generated_at;
      return copy;
    };
    assert.deepEqual(normalize(again), normalize(manifest));
    assert.equal(again.generated_at, '2027-01-01T01:02:03.000Z');
    assert.equal(verifyKnowledgePack(dir).ok, true);

    // options.packPath 可把包导出到其他目录并单独校验；默认目录不受影响。
    const override = path.join('views', 'knowledge-pack', 'snapshot');
    const overridden = exportKnowledgePack(dir, { packPath: override, now: '2028-01-01T00:00:00.000Z' });
    assert.equal(overridden.pack_dir, knowledgePackDir(dir, override));
    assert.equal(verifyKnowledgePack(dir, { packPath: override }).ok, true);
    assert.equal(verifyKnowledgePack(dir).ok, true);
    assert.equal(fs.existsSync(path.join(knowledgePackDir(dir, override), 'manifest.json')), true);
  });
});

test('stale/disputed 标记：superseded/invalidated 与 status=disputed', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    await ingestDoc(dir, 'dfmea-003', { today: '2026-12-17' });

    const idx = readJson(p.rawIndex);
    const doc = idx.docs.find((item) => item.doc_id === 'dfmea-003');
    doc.versions = [{ version: 'v3.1', status: 'active', effective: '2026-12-01', superseded_by: null }];
    doc.attributes.find((attr) => attr.key === 'torque_nm').value = 50;
    writeJson(p.rawIndex, idx);
    const rawFile = path.join(dir, doc.path);
    fs.writeFileSync(rawFile, fs.readFileSync(rawFile, 'utf8').replace('标准扭矩 45 N·m', '标准扭矩 50 N·m'), 'utf8');
    await ingestDoc(dir, 'dfmea-003', { today: '2026-12-17' });

    const idx2 = readJson(p.rawIndex);
    idx2.docs.push({
      doc_id: 'bench-torque-900',
      title: '台架扭矩补充记录',
      authority: 'internal',
      path: 'raw/docs/bench-torque-900.md',
      versions: [{ version: 'v1.0', status: 'active', effective: '2026-12-10', superseded_by: null }],
      mentions: ['stabilizer-bushing'],
      attributes: [{ entity: 'stabilizer-bushing', key: 'torque_nm', value: 40, scope: 'front' }],
    });
    writeJson(p.rawIndex, idx2);
    fs.writeFileSync(
      path.join(dir, 'raw/docs/bench-torque-900.md'),
      '# 台架扭矩补充记录\n\n前悬架稳定杆衬套复测扭矩 40 N·m。\n',
      'utf8',
    );
    await ingestDoc(dir, 'bench-torque-900', { today: '2026-12-17' });

    const ledger = loadClaims(dir).claims.filter((claim) => claim.logical_key === 'stabilizer-bushing::torque_nm::front');
    assert.ok(ledger.some((claim) => claim.state === 'superseded'));
    assert.ok(ledger.some((claim) => claim.state === 'disputed'));

    const pack = buildKnowledgePack(dir);
    const exported = pack.items.claims.filter((claim) => claim.logical_key === 'stabilizer-bushing::torque_nm::front');
    const superseded = exported.find((claim) => claim.status === 'superseded');
    const disputed = exported.find((claim) => claim.status === 'disputed');
    const active = exported.find((claim) => claim.status === 'active');
    assert.ok(superseded && disputed && active);
    assert.equal(superseded.value, 45);
    assert.equal(superseded.stale, true);
    assert.equal(superseded.disputed, false);
    assert.equal(disputed.value, 40);
    assert.equal(disputed.stale, false);
    assert.equal(disputed.disputed, true);
    assert.equal(active.value, 50);
    assert.equal(active.stale, false);
    assert.equal(active.disputed, false);
    // superseded 与 disputed 是互斥标记，不会被同时置位。
    assert.equal(exported.filter((claim) => claim.stale && claim.disputed).length, 0);

    const exportedPack = exportKnowledgePack(dir, { now: '2026-12-18T00:00:00.000Z' });
    assert.equal(exportedPack.manifest.stale_count, 1);
    assert.equal(exportedPack.manifest.disputed_count, 1);
    const verified = verifyKnowledgePack(dir);
    assert.equal(verified.stale_count, 1);
    assert.equal(verified.disputed_count, 1);
  });
});

test('verifyKnowledgePack：篡改、缺失、多余与清单损坏问题码', async () => {
  await withWork(async (dir) => {
    const packDir = knowledgePackDir(dir);
    exportKnowledgePack(dir, { now: '2026-12-18T00:00:00.000Z' });

    // 篡改文件内容 → 校验和不匹配。
    const claimsPath = path.join(packDir, 'claims.jsonl');
    fs.writeFileSync(claimsPath, `${fs.readFileSync(claimsPath, 'utf8')}{"tampered":true}\n`, 'utf8');
    let result = verifyKnowledgePack(dir);
    assert.equal(result.ok, false);
    assert.ok(issueCodes(result).includes('PACK_CHECKSUM_MISMATCH'));

    // 重建后恢复为一致状态。
    exportKnowledgePack(dir);
    assert.equal(verifyKnowledgePack(dir).ok, true);

    // 删除清单声明文件 → 文件缺失。
    fs.rmSync(path.join(packDir, 'pages.jsonl'));
    result = verifyKnowledgePack(dir);
    assert.equal(result.ok, false);
    assert.ok(issueCodes(result).includes('PACK_FILE_MISSING'));
    assert.equal(result.actual, null);

    // 重建后新增多余文件 → 多余文件。
    exportKnowledgePack(dir);
    fs.writeFileSync(path.join(packDir, 'notes.txt'), '多余文件\n', 'utf8');
    result = verifyKnowledgePack(dir);
    assert.equal(result.ok, false);
    assert.ok(issueCodes(result).includes('PACK_FILE_EXTRA'));

    // 清单损坏 → 清单无效。
    fs.rmSync(path.join(packDir, 'notes.txt'));
    fs.writeFileSync(path.join(packDir, 'manifest.json'), '{ not-json', 'utf8');
    result = verifyKnowledgePack(dir);
    assert.equal(result.ok, false);
    assert.ok(issueCodes(result).includes('PACK_MANIFEST_INVALID'));
    assert.equal(result.checksum, null);

    // 清单缺失 → 包缺失；整包缺失同样是 PACK_MISSING。
    fs.rmSync(path.join(packDir, 'manifest.json'));
    result = verifyKnowledgePack(dir);
    assert.equal(result.ok, false);
    assert.ok(issueCodes(result).includes('PACK_MISSING'));
    fs.rmSync(packDir, { recursive: true, force: true });
    result = verifyKnowledgePack(dir);
    assert.equal(result.ok, false);
    assert.deepEqual(issueCodes(result), ['PACK_MISSING']);
    assert.equal(fs.existsSync(packDir), false, 'verify 不得创建知识包目录');
  });
});

test('verifyKnowledgePack：来源漂移只警告，不改变 ok', async () => {
  await withWork(async (dir) => {
    exportKnowledgePack(dir, { now: '2026-12-18T00:00:00.000Z' });
    let result = verifyKnowledgePack(dir);
    assert.equal(result.ok, true);
    assert.deepEqual(result.issues, []);

    // 摄入文档会产生新 Git 提交 → 当前 HEAD 变化。
    await ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17' });
    result = verifyKnowledgePack(dir);
    assert.equal(result.ok, true);
    assert.ok(issueCodes(result).includes('PACK_SOURCE_DRIFT'));
    const drift = result.issues.find((issue) => issue.code === 'PACK_SOURCE_DRIFT');
    assert.equal(drift.severity, 'warning');
    assert.equal(result.actual, result.checksum);
    assert.equal(result.stale_count, 0);
    assert.equal(result.disputed_count, 0);

    // 重新导出后漂移消失。
    exportKnowledgePack(dir);
    result = verifyKnowledgePack(dir);
    assert.equal(result.ok, true);
    assert.ok(!issueCodes(result).includes('PACK_SOURCE_DRIFT'));
  });
});

test('非 root 空间显式拒绝 FORBIDDEN_SPACE，不产生空包', async () => {
  await withWork(async (dir) => {
    const packDir = knowledgePackDir(dir);
    const expectCode = (error) => {
      assert.equal(error.code, 'FORBIDDEN_SPACE');
      return true;
    };
    assert.throws(() => buildKnowledgePack(dir, { spaceId: 'inventory' }), expectCode);
    assert.throws(() => exportKnowledgePack(dir, { spaceId: 'inventory' }), expectCode);
    assert.equal(fs.existsSync(packDir), false);
    // root 空间仍可导出。
    const exported = exportKnowledgePack(dir, { spaceId: 'root' });
    assert.equal(exported.manifest.space_id, 'root');
    assert.equal(exported.manifest.counts.pages > 0, true);
  });
});

test('默认零文件：不调用导出命令时无 views/knowledge-pack', async () => {
  await withWork(async (dir) => {
    const p = workPaths(dir);
    const packDir = knowledgePackDir(dir);
    assert.equal(fs.existsSync(packDir), false);
    // 只读构建与校验都不落盘。
    const pack = buildKnowledgePack(dir);
    assert.equal(pack.counts.pages > 0, true);
    assert.equal(fs.existsSync(packDir), false);
    const result = verifyKnowledgePack(dir);
    assert.equal(result.ok, false);
    assert.deepEqual(issueCodes(result), ['PACK_MISSING']);
    assert.equal(fs.existsSync(packDir), false);
    assert.equal(fs.existsSync(path.join(p.viewsDir, 'knowledge-pack')), false);
  });
});

test('CLI knowledge-pack：重建、--json、--verify 与退出码', async () => {
  await withWork(async (dir) => {
    const packDir = knowledgePackDir(dir);
    const runCli = (args) => spawnSync(
      process.execPath,
      ['src/commands/export.mjs', ...args],
      { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env } },
    );

    // 无子命令 / 未知子命令 → exit 1。
    assert.equal(runCli([]).status, 1);
    assert.equal(runCli(['skills']).status, 1);

    // 默认重建：打印路径、条目数、checksum、漂移计数。
    const rebuild = runCli(['knowledge-pack', '--work', dir]);
    assert.equal(rebuild.status, 0, rebuild.stderr);
    assert.match(rebuild.stdout, /知识包已导出/);
    assert.match(rebuild.stdout, /条目: claims \d+ \/ pages \d+ \/ glossary \d+ \/ links \d+/);
    assert.match(rebuild.stdout, /校验和: sha256:[0-9a-f]{64}/);
    assert.match(rebuild.stdout, /漂移计数: 0/);
    assert.equal(fs.existsSync(path.join(packDir, 'manifest.json')), true);

    // --json 重建：输出 manifest 字段 + pack_path/drift_count。
    const rebuiltJson = runCli(['knowledge-pack', '--work', dir, '--json']);
    assert.equal(rebuiltJson.status, 0, rebuiltJson.stderr);
    const payload = JSON.parse(rebuiltJson.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.pack_path, packDir);
    assert.match(payload.checksum, /^sha256:[0-9a-f]{64}$/);
    assert.equal(payload.counts.pages > 0, true);
    assert.equal(payload.drift_count, 0);

    // --verify 通过且不改写包。
    const manifestBefore = fs.readFileSync(path.join(packDir, 'manifest.json'), 'utf8');
    const verifyOk = runCli(['knowledge-pack', '--verify', '--work', dir]);
    assert.equal(verifyOk.status, 0, verifyOk.stderr);
    assert.match(verifyOk.stdout, /知识包校验: 通过/);
    assert.equal(fs.readFileSync(path.join(packDir, 'manifest.json'), 'utf8'), manifestBefore);

    // --verify --json 输出校验对象。
    const verifyJson = runCli(['knowledge-pack', '--verify', '--work', dir, '--json']);
    assert.equal(verifyJson.status, 0);
    const verifyPayload = JSON.parse(verifyJson.stdout);
    assert.equal(verifyPayload.ok, true);
    assert.deepEqual(verifyPayload.issues, []);

    // 篡改后 --verify 失败（exit 1）。
    const claimsPath = path.join(packDir, 'claims.jsonl');
    fs.writeFileSync(claimsPath, `${fs.readFileSync(claimsPath, 'utf8')}{"tampered":true}\n`, 'utf8');
    const verifyTampered = runCli(['knowledge-pack', '--verify', '--work', dir]);
    assert.equal(verifyTampered.status, 1);
    assert.match(verifyTampered.stdout, /知识包校验: 失败/);
    assert.match(verifyTampered.stdout, /PACK_CHECKSUM_MISMATCH/);

    // 漂移只警告：摄入新文档产生新提交后 --verify 仍 exit 0。
    runCli(['knowledge-pack', '--work', dir]);
    await ingestDoc(dir, 'coolant-spec-v2', { today: '2026-12-17' });
    const verifyDrift = runCli(['knowledge-pack', '--verify', '--work', dir]);
    assert.equal(verifyDrift.status, 0, verifyDrift.stderr);
    assert.match(verifyDrift.stdout, /知识包校验: 通过/);
    assert.match(verifyDrift.stdout, /警告 PACK_SOURCE_DRIFT/);
    // 重建时打印漂移计数 1。
    const rebuiltAgain = runCli(['knowledge-pack', '--work', dir, '--json']);
    assert.equal(JSON.parse(rebuiltAgain.stdout).drift_count, 1);

    // 非 root 空间 → exit 1，错误码 FORBIDDEN_SPACE，不产生空包。
    fs.rmSync(packDir, { recursive: true, force: true });
    const forbidden = runCli(['knowledge-pack', '--space', 'inventory', '--work', dir]);
    assert.equal(forbidden.status, 1);
    assert.match(forbidden.stderr, /FORBIDDEN_SPACE|未获导出授权/);
    assert.equal(fs.existsSync(packDir), false);
  });
});

test('CLI knowledge-pack：缺包 --verify exit 1', async () => {
  await withWork(async (dir) => {
    const missing = spawnSync(
      process.execPath,
      ['src/commands/export.mjs', 'knowledge-pack', '--verify', '--work', dir],
      { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env } },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /知识包校验: 失败/);
    assert.match(missing.stdout, /PACK_MISSING/);
    assert.equal(fs.existsSync(knowledgePackDir(dir)), false);
  });
});

test('知识包与结构视图共存：结构校验不把包当多余文件，重建不删除包', async () => {
  await withWork(async (dir) => {
    buildStructureViews(dir, { now: '2026-12-23T00:00:00Z' });
    exportKnowledgePack(dir);
    const before = verifyStructureViews(dir);
    assert.equal(before.ok, true, JSON.stringify(before.problems));
    assert.equal(verifyKnowledgePack(dir).ok, true);

    // 改动 Claim 账本迫使结构视图真正重建（走 rm + 重写路径），验证包被保留。
    const claims = loadClaims(dir);
    claims.claims.push({
      claim_id: 'C_A2_COEXIST',
      logical_key: 'logical:a2:coexist',
      entity: 'a2',
      key: 'coexist',
      scope: 'all',
      value: '1',
      status: 'active',
      authority: 'internal',
      evidence_refs: ['doc1'],
      created_at: '2026-12-23T00:00:00Z',
    });
    saveClaims(dir, claims.claims, '2026-12-23T00:00:01Z');
    buildStructureViews(dir, { now: '2026-12-23T00:00:02Z' });

    const packAfter = verifyKnowledgePack(dir);
    assert.equal(packAfter.ok, true, JSON.stringify(packAfter.issues));
    const structureAfter = verifyStructureViews(dir);
    assert.equal(structureAfter.ok, true, JSON.stringify(structureAfter.problems));
    assert.equal(fs.existsSync(path.join(knowledgePackDir(dir), 'manifest.json')), true);
  });
});
