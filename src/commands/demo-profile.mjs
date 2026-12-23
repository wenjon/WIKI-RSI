import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureWork, DEFAULT_WORK, FIXTURES, workPaths, writeJson } from '../lib/state.mjs';
import { writeSpacesConfig } from '../lib/spaces-config.mjs';
import { hashPassword } from '../lib/auth.mjs';
import { DEFAULT_USERS_V1 } from '../lib/users-defaults.mjs';
import { parseArgs } from '../lib/cli.mjs';

const { flags } = parseArgs();
const workDir = flags.work ?? DEFAULT_WORK;
const profile = flags.judge === true ? 'judge' : 'demo';
const demoSpaceId = 'thermal-demo';
const demoSpacePath = path.join(workDir, 'spaces', demoSpaceId);
const profileFile = path.join(workDir, 'state', 'demo-profile.json');
const usageConfigFile = path.join(workDir, 'state', 'usage-config.json');
const demoPassword = process.env.WIKI_RSI_DEMO_PASSWORD || 'wiki-rsi-demo';

function writeDemoSpace() {
  const wikiDir = path.join(demoSpacePath, 'wiki');
  fs.mkdirSync(wikiDir, { recursive: true });
  fs.mkdirSync(path.join(demoSpacePath, 'claims'), { recursive: true });
  // 子空间只放少量夹具页：目录查询可命中，且与根空间事实不重复写入。
  const pages = ['battery-thermal-management', 'coolant-spec', 'thermal-runaway-warning'];
  for (const page of pages) {
    const source = path.join(FIXTURES, 'wiki', `${page}.md`);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(wikiDir, `${page}.md`));
  }
  const indexPath = path.join(wikiDir, 'index.md');
  fs.writeFileSync(indexPath, [
    '---',
    'id: index',
    'title: 热管理演示子库索引',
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
    '# 热管理演示子库索引',
    '',
    '<!-- spaces:begin -->',
    '## 子知识库',
    '',
    '（暂无子库）',
    '<!-- spaces:end -->',
    '',
  ].join('\n'), 'utf8');
  writeJson(path.join(demoSpacePath, 'claims', 'claims.json'), { version: 1, updated_at: null, claims: [] });
  // B1 只落一层 directory：子库自己保留空占位标题，不创建孙库。
  const childIndex = indexPath;
  const rootIndexPath = path.join(workDir, 'wiki', 'index.md');
  const rootText = fs.readFileSync(rootIndexPath, 'utf8').trimEnd();
  const rootBlock = [
    '<!-- spaces:begin -->',
    '## 子知识库',
    '',
    `- [${demoSpaceId}/](spaces/${demoSpaceId}/wiki/index.md) — 目录模式演示子库`,
    '<!-- spaces:end -->',
  ].join('\n');
  if (!rootText.includes('<!-- spaces:begin -->')) {
    fs.writeFileSync(rootIndexPath, `${rootText}\n\n${rootBlock}\n`, 'utf8');
  }
  return { demoSpacePath, indexPath, childIndex };
}

ensureWork(workDir, { reset: false });
const created = writeDemoSpace();
writeSpacesConfig(workDir, {
  version: 1,
  mode: 'directory',
  external_roots: [],
  spaces: {
    [demoSpaceId]: {
      path: `spaces/${demoSpaceId}`,
      kind: 'owned',
      priority: 500,
      sync_policy: 'on_demand',
      enabled: true,
    },
  },
});
writeJson(profileFile, {
  profile,
  spaces: { mode: 'directory', demo_space_id: demoSpaceId },
  usage: { enabled: true, retention_days: 90, sample_rate: 1 },
  evolution: { mode: 'assist', paused: false },
  fixed_clock: profile === 'judge' ? '2026-12-20T00:00:00.000Z' : null,
  note: profile === 'judge'
    ? '评测姿态：固定夹具与固定时钟，事件时间戳由夹具显式注入，重复回放逐字节一致。'
    : '演示姿态：显式开启 directory 与 usage 事件；不修改 fixtures/sandbox 与默认 demo 基线。',
});
writeJson(path.join(workDir, 'state', 'evolution-config.json'), {
  mode: 'assist',
  paused: false,
  outcome_window_ms: 0,
  a3_autonomy: 'explicit_grant',
  max_candidates: 3,
});
// 子空间开启后 demo 认证不再合法（§7.5 fail-closed）；为让 profile 可直接 serve，
// 显式写入 local 认证：固定演示口令 + 随机 session_secret（仅本机演示用途）。
const users = JSON.parse(JSON.stringify(DEFAULT_USERS_V1));
for (const actor of users.actors) actor.scrypt = hashPassword(demoPassword).scrypt;
writeJson(path.join(workDir, 'state', 'users.json'), users);
writeJson(path.join(workDir, 'state', 'auth.json'), {
  mode: 'local',
  trust_proxy: false,
  session_ttl_ms: 8 * 60 * 60 * 1000,
  session_secret: crypto.randomBytes(32).toString('hex'),
});
writeJson(usageConfigFile, {
  enabled: true,
  retention_days: 90,
  sample_rate: 1,
  min_support: 2,
  spaces: 'all',
});
fs.writeFileSync(path.join(workDir, 'state', 'usage-events.jsonl'), '', { flag: 'a' });

console.log(`演示配置已写入：${profileFile}`);
console.log(`空间模式：directory（子库 ${demoSpaceId}，路径 ${path.relative(workDir, created.demoSpacePath)}）`);
console.log(`使用事件：已开启（${path.relative(workDir, usageConfigFile)}，事件文件只追加）`);
console.log(`认证：local（演示账号 maintainer / ${demoPassword}，可用 WIKI_RSI_DEMO_PASSWORD 覆盖）`);
console.log('默认 demo 基线未被修改；需要恢复单库请删除 state/spaces.json 或运行 npm run reset。');
