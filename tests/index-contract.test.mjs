import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWork, workPaths } from '../src/lib/state.mjs';
import {
  loadStore,
  buildIndexMarkdown,
  rebuildIndexFile,
  extractSpacesBlock,
  emptySpacesBlock,
  SPACES_BEGIN,
  SPACES_END,
  SPACES_HEADING,
} from '../src/lib/store.mjs';

function withWork(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-index-'));
  try {
    ensureWork(dir, { reset: true });
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('single 模式无区块：重建 index.md 保持 v0.9 生成器输出且不追加区块', () => {
  withWork((dir) => {
    const store = loadStore(dir);
    const indexPath = workPaths(dir).indexPath;
    const before = fs.readFileSync(indexPath, 'utf8');
    const after = rebuildIndexFile(dir, store);
    assert.equal(before.includes(SPACES_BEGIN), false);
    assert.equal(after.includes(SPACES_BEGIN), false);
    assert.equal(after, buildIndexMarkdown(store));
    assert.equal(rebuildIndexFile(dir, store), after);
  });
});

test('受管区块：重建两次原样回填、位置在末尾、不重复', () => {
  withWork((dir) => {
    const store = loadStore(dir);
    const indexPath = workPaths(dir).indexPath;
    const block = [
      SPACES_BEGIN,
      SPACES_HEADING,
      '',
      '- [热管理/](../spaces/thermal/wiki/index.md) — 冷却与热安全',
      '- [电池外部库/](../../shared/battery/wiki/index.md) — 只读外部挂载',
      SPACES_END,
    ].join('\n');
    fs.writeFileSync(indexPath, `${fs.readFileSync(indexPath, 'utf8').trimEnd()}\n\n${block}\n`, 'utf8');

    const first = rebuildIndexFile(dir, store);
    const firstExtract = extractSpacesBlock(first);
    assert.equal(firstExtract.valid, true);
    assert.equal(firstExtract.block, block);
    assert.equal(first.endsWith(`${block}\n`), true);

    const second = rebuildIndexFile(dir, store);
    assert.equal(second, first);
    assert.equal(second.split(SPACES_BEGIN).length - 1, 1);
    assert.equal(second.split(SPACES_END).length - 1, 1);
  });
});

test('受管区块：标记异常时保留原始区块文本，不静默删除', () => {
  withWork((dir) => {
    const store = loadStore(dir);
    const indexPath = workPaths(dir).indexPath;
    const broken = `${SPACES_BEGIN}\n${SPACES_HEADING}\n\n- [坏条目](bad)\n${SPACES_END}\n\n${SPACES_BEGIN}\n${SPACES_HEADING}\n${SPACES_END}`;
    fs.writeFileSync(indexPath, `${fs.readFileSync(indexPath, 'utf8').trimEnd()}\n\n${broken}\n`, 'utf8');
    const out = rebuildIndexFile(dir, store);
    const extracted = extractSpacesBlock(out);
    assert.equal(extracted.valid, false);
    assert.ok(extracted.raw.includes('- [坏条目](bad)'));
    assert.ok(out.includes('- [坏条目](bad)'));
  });
});

test('directory 模式无区块时追加空占位，single 不追加', () => {
  withWork((dir) => {
    const store = loadStore(dir);
    const single = buildIndexMarkdown(store, { mode: 'single' });
    assert.equal(single.includes(SPACES_BEGIN), false);
    const directory = buildIndexMarkdown(store, { mode: 'directory' });
    assert.equal(directory.includes(emptySpacesBlock()), true);
    assert.equal(directory.trimEnd().endsWith(SPACES_END), true);
    assert.equal(directory.includes('（暂无子库）'), true);
    // 已有区块时 directory 模式不追加第二个空区块。
    const existing = `${single}\n\n${emptySpacesBlock()}\n`;
    assert.equal(buildIndexMarkdown(store, { mode: 'directory', existing }).split(SPACES_BEGIN).length - 1, 1);
  });
});

test('tag 分组与保留标题重名时改写为「分类：子知识库」', () => {
  const store = {
    contentPages: [
      { id: 'p1', tags: ['子知识库'], title: '页面一', body: '正文一' },
      { id: 'p2', tags: ['普通'], title: '页面二', body: '正文二' },
    ],
  };
  const markdown = buildIndexMarkdown(store);
  assert.match(markdown, /## 分类：子知识库/);
  assert.doesNotMatch(markdown, /## 子知识库/);
  assert.match(markdown, /## 普通/);
});
