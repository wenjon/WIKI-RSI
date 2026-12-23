import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { spacesFromRegistry } from '../src/lib/auth.mjs';

const PORT = 8901;
const BASE = `http://127.0.0.1:${PORT}`;

function makeProfileWorkDir() {
  // mkdtemp 会先建目录；ensureWork 只在目录不存在时播种夹具，故落到一个尚不存在的子目录。
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rsi-b1-api-')), 'work');
  const profile = spawnSync(process.execPath, ['src/commands/demo-profile.mjs', '--work', dir], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(profile.status, 0, profile.stderr || profile.stdout);
  // object map 形式的 spaces.json 必须被认证侧识别，否则 fail-closed 会误判无子空间。
  assert.equal(spacesFromRegistry(dir).length, 1);
  assert.equal(spacesFromRegistry(dir)[0].id, 'thermal-demo');
  return dir;
}

function startServer(workDir) {
  const child = spawn(process.execPath, ['src/commands/serve.mjs', '--port', String(PORT), '--work', workDir], {
    cwd: path.resolve('.'),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('服务器启动超时'));
    }, 15000);
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('已启动')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务器提前退出 (${code}): ${output}`));
    });
  });
}

test('B1 API：spaces 状态/审计只读，dashboard 未构建时不写盘', async () => {
  const workDir = makeProfileWorkDir();
  const server = await startServer(workDir);
  try {
    // profile 开启子空间后会写入 local 认证（fail-closed），接口需 Bearer 会话。
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor: 'maintainer', password: 'wiki-rsi-demo' }),
    }).then((r) => r.json());
    assert.equal(login.ok, true);
    const headers = { authorization: `Bearer ${login.token}` };

    const spaces = await fetch(`${BASE}/api/spaces`, { headers }).then((r) => r.json());
    assert.equal(spaces.ok, true);
    assert.equal(spaces.mode, 'directory');
    assert.equal(spaces.child_space_count, 1);
    assert.equal(spaces.derived_files, 0);

    const audit = await fetch(`${BASE}/api/spaces/audit`, { headers }).then((r) => r.json());
    assert.equal(audit.ok, true);
    assert.deepEqual(audit.problems, []);
    assert.equal(audit.zero_write, true);

    const dashboard = await fetch(`${BASE}/api/dashboard?period=7d`, { headers }).then((r) => r.json());
    assert.equal(dashboard.built, false);
    assert.equal(dashboard.reason, 'views_missing');
    assert.equal(fs.existsSync(path.join(workDir, 'views', 'ops')), false);

    const answer = await fetch(`${BASE}/api/query?q=${encodeURIComponent('热管理 冷却液')}`, { headers }).then((r) => r.json());
    assert.equal(answer.space_id, 'root');
    assert.ok(answer.answer.includes('冷却液'));

    // 只读路由不得改写 spaces.json 或创建审计产物。
    const configBefore = fs.readFileSync(path.join(workDir, 'state', 'spaces.json'), 'utf8');
    await fetch(`${BASE}/api/spaces`, { headers }).then((r) => r.json());
    const configAfter = fs.readFileSync(path.join(workDir, 'state', 'spaces.json'), 'utf8');
    assert.equal(configBefore, configAfter);
  } finally {
    server.kill();
  }
});
