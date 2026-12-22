import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureWork } from '../src/lib/state.mjs';
import { DEFAULT_USERS } from '../src/lib/users-defaults.mjs';
import {
  readUsers,
  ensureUsers,
  migrateUsersFile,
  resolveRole,
  resolveActor,
  spaceAclView,
  auditSpaceAclTables,
  identityView,
  isSystem,
  isBusiness,
} from '../src/lib/users.mjs';
import {
  AUTH_MODES,
  LOCAL_HOSTS,
  evaluateAuthPosture,
  readAuthConfig,
  assertAuthConfig,
  authenticate,
  authorize,
  requireAuthorize,
  hashPassword,
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  createCsrfToken,
  spacesFromRegistry,
  externalMountsFromRegistry,
} from '../src/lib/auth.mjs';

const PASSWORD = '根密码-Passw0rd';
const FIXED_SALT = '0123456789abcdef0123456789abcdef';
const ROOT_PASSWORD_HASH = hashPassword(PASSWORD, { salt: FIXED_SALT }).scrypt;

/**
 * legacy（v0.9 扁平表）夹具：owner 为 system（根空间管理员）、maintainer/auditor 为 business。
 * 用于验证 §7.5 迁移映射：system → root.admins、business → root.business_grants。
 */
const LEGACY_USERS = {
  version: 1,
  default_role: 'system',
  users: [
    { id: 'owner', name: '知识 Owner', role: 'system', note: '根空间管理员' },
    { id: 'maintainer', name: '系统用户', role: 'business', note: '业务补料' },
    { id: 'auditor', name: '审计员', role: 'business', note: null },
  ],
};

const V1_USERS = {
  version: 2,
  default_role: 'system',
  actors: [
    { id: 'rootowner', name: '根管理员', role: 'system', scrypt: null, note: null },
    { id: 'owner', name: '知识 Owner', role: 'business', scrypt: null, note: null },
  ],
  spaces: {
    warehouse: { admins: ['rootowner'], members: [], business_grants: ['owner'] },
  },
};

/** 空间 ACL 矩阵夹具（root / warehouse / lab / archive）。 */
const SPACE_USERS = {
  version: 2,
  default_role: 'system',
  actors: [
    { id: 'rootadmin', name: '根管理员', role: 'system', scrypt: null, note: null },
    { id: 'owner', name: '知识 Owner', role: 'business', scrypt: null, note: null },
    { id: 'ops', name: '运维', role: 'system', scrypt: null, note: null },
    { id: 'guest', name: '访客', role: 'business', scrypt: null, note: null },
  ],
  spaces: {
    root: { admins: ['rootadmin'], members: [], business_grants: ['owner'] },
    warehouse: { admins: ['ops'], members: ['rootadmin'], business_grants: ['owner'] },
    lab: { admins: ['ops'], members: [], business_grants: [] },
    archive: { admins: ['ops'], members: [], business_grants: [], external: true },
  },
};

/** local 模式夹具：带 scrypt 密码的 system actor + business actor。 */
const LOCAL_V1 = {
  version: 2,
  default_role: 'system',
  actors: [
    { id: 'rootadmin', name: '根管理员', role: 'system', scrypt: ROOT_PASSWORD_HASH, note: null },
    { id: 'owner', name: '知识 Owner', role: 'business', scrypt: null, note: null },
  ],
  spaces: {
    root: { admins: ['rootadmin'], members: [], business_grants: ['owner'] },
  },
};

function makeWork(t, prefix = 'wiki-rsi-auth-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // reset: true 才会把 fixtures/sandbox 复制成完整工作区（与 demo.mjs 一致）。
  ensureWork(dir, { reset: true });
  return dir;
}

function usersPath(workDir) {
  return path.join(workDir, 'state', 'users.json');
}

function authPath(workDir) {
  return path.join(workDir, 'state', 'auth.json');
}

function writeJsonAt(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJsonAt(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function captureError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('预期抛出错误，但函数正常返回');
}

test('legacy users.json 归一化：migrated_from=v0.9、root.admins 含 owner、business_grants 含 maintainer', (t) => {
  const workDir = makeWork(t);
  writeJsonAt(usersPath(workDir), LEGACY_USERS);

  const config = readUsers(workDir);
  assert.equal(config.raw_shape, 'legacy');
  assert.equal(config.migrated_from, 'v0.9');
  assert.equal(config.default_role, 'system');
  assert.equal(config.users.length, config.actors.length);
  assert.deepEqual(config.users, config.actors);
  assert.deepEqual(config.spaces.root.admins, ['owner']);
  assert.deepEqual(config.spaces.root.business_grants, ['maintainer', 'auditor']);
  assert.ok(config.spaces.root.business_grants.includes('maintainer'));
  assert.deepEqual(config.spaces.root.members, []);
  assert.ok(Array.isArray(config.migration_notes) && config.migration_notes.length >= 2);

  // 旧 resolveRole 语义不变
  const owner = resolveRole(workDir, 'owner');
  assert.equal(owner.role, 'system');
  assert.equal(owner.known, true);
  assert.equal(resolveRole(workDir, 'maintainer').role, 'business');
  assert.equal(resolveRole(workDir, null).role, 'system');
  assert.equal(resolveRole(workDir, null).known, true);
  const unknown = resolveRole(workDir, 'ghost');
  assert.equal(unknown.role, 'system');
  assert.equal(unknown.known, false);
  assert.equal(unknown.actor, 'ghost');
});

test('v1 users.json 原样归一化；spaces 缺 root 补空表；migrateUsersFile 固化且二次不写', (t) => {
  const v1Work = makeWork(t);
  writeJsonAt(usersPath(v1Work), V1_USERS);
  const config = readUsers(v1Work);
  assert.equal(config.raw_shape, 'v1');
  assert.equal(config.migrated_from, null);
  assert.equal(config.version, 2);
  assert.deepEqual(Object.keys(config.spaces).sort(), ['root', 'warehouse']);
  assert.deepEqual(config.spaces.warehouse.admins, ['rootowner']);
  assert.deepEqual(config.spaces.warehouse.business_grants, ['owner']);
  assert.deepEqual(config.spaces.root, { admins: [], members: [], business_grants: [] });
  assert.deepEqual(config.actors.map((actor) => actor.id), ['rootowner', 'owner']);

  // legacy → v1 显式迁移
  const legacyWork = makeWork(t);
  writeJsonAt(usersPath(legacyWork), LEGACY_USERS);
  const first = migrateUsersFile(legacyWork);
  assert.equal(first.written, true);
  assert.equal(first.migrated_from, 'v0.9');
  const firstBytes = fs.readFileSync(usersPath(legacyWork), 'utf8');
  const written = readJsonAt(usersPath(legacyWork));
  assert.equal(written.version, 2);
  assert.equal(written.migrated_from, 'v0.9');
  assert.deepEqual(written.spaces.root.admins, ['owner']);
  assert.deepEqual(written.spaces.root.business_grants, ['maintainer', 'auditor']);
  assert.ok(written.actors.every((actor) => 'scrypt' in actor));

  const second = migrateUsersFile(legacyWork);
  assert.equal(second.written, false);
  assert.equal(fs.readFileSync(usersPath(legacyWork), 'utf8'), firstBytes);

  const reread = readUsers(legacyWork);
  assert.equal(reread.raw_shape, 'v1');
  assert.equal(reread.migrated_from, 'v0.9');
  assert.deepEqual(reread.spaces.root.admins, ['owner']);
});

test('evaluateAuthPosture：demo 三条件与注册表自动读取', (t) => {
  const workDir = makeWork(t);
  const ok = evaluateAuthPosture(workDir);
  assert.equal(ok.mode, 'demo');
  assert.equal(ok.demo_allowed, true);
  assert.deepEqual(ok.violations, []);

  const withSpaces = evaluateAuthPosture(workDir, { spaces: [{ id: 'warehouse' }] });
  assert.equal(withSpaces.demo_allowed, false);
  assert.deepEqual(withSpaces.violations.map((item) => item.code), ['demo_requires_single_local_workspace']);

  const remoteHost = evaluateAuthPosture(workDir, { host: '0.0.0.0' });
  assert.ok(remoteHost.violations.some((item) => item.code === 'demo_requires_localhost'));
  for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
    assert.equal(evaluateAuthPosture(workDir, { host }).demo_allowed, true, `host ${host} 应视为本机`);
  }

  const external = evaluateAuthPosture(workDir, { externalMounts: [{ id: 'archive', external: true }] });
  assert.deepEqual(external.violations.map((item) => item.code), ['demo_requires_no_external_mount']);

  writeJsonAt(path.join(workDir, 'state', 'spaces.json'), {
    spaces: [
      { id: 'warehouse', path: '/tmp/warehouse', external: false },
      { id: 'archive', path: '/tmp/archive', external: true },
    ],
  });
  const registry = evaluateAuthPosture(workDir);
  assert.equal(registry.demo_allowed, false);
  assert.deepEqual(registry.violations.map((item) => item.code).sort(), [
    'demo_requires_no_external_mount',
    'demo_requires_single_local_workspace',
  ]);
  assert.equal(spacesFromRegistry(workDir).length, 2);
  assert.equal(externalMountsFromRegistry(workDir).length, 1);
});

test('evaluateAuthPosture：非法 auth.mode 与 --mode 覆盖', (t) => {
  const workDir = makeWork(t);
  assert.deepEqual(AUTH_MODES, ['demo', 'local']);
  assert.deepEqual(LOCAL_HOSTS, ['127.0.0.1', 'localhost', '::1', '[::1]']);
  const defaultAuth = readAuthConfig(workDir);
  assert.equal(defaultAuth.mode, 'demo');
  assert.equal(defaultAuth.trust_proxy, false);
  assert.equal(defaultAuth.session_ttl_ms, 8 * 60 * 60 * 1000);
  writeJsonAt(authPath(workDir), { mode: 'sso' });
  assert.equal(readAuthConfig(workDir).mode, 'sso');
  const invalid = evaluateAuthPosture(workDir);
  assert.equal(invalid.mode, 'sso');
  assert.equal(invalid.demo_allowed, false);
  assert.deepEqual(invalid.violations.map((item) => item.code), ['auth_mode_invalid']);

  const overridden = evaluateAuthPosture(workDir, { mode: 'local', host: '0.0.0.0' });
  assert.equal(overridden.mode, 'local');
  assert.equal(overridden.demo_allowed, false);
  assert.deepEqual(overridden.violations, []);
});

test('assertAuthConfig：demo 违反 AUTH_MODE_VIOLATION；local 缺 scrypt/secret 抛 AUTH_CONFIG_INVALID', (t) => {
  const demoWork = makeWork(t);
  const demoError = captureError(() => assertAuthConfig(demoWork, { spaces: [{ id: 'warehouse' }] }));
  assert.equal(demoError.code, 'AUTH_MODE_VIOLATION');
  assert.ok(demoError.violations.length >= 1);
  assert.match(demoError.message, /demo/);

  // demo 不强制要求 users.json（v0.9 默认表兜底），仍应通过
  const noUsersDemo = makeWork(t);
  fs.rmSync(usersPath(noUsersDemo));
  assert.deepEqual(assertAuthConfig(noUsersDemo), { mode: 'demo', demo_allowed: true, violations: [] });

  // local 缺 users.json
  const localWork = makeWork(t);
  fs.rmSync(usersPath(localWork));
  writeJsonAt(authPath(localWork), { mode: 'local', session_secret: 'local-secret' });
  const missingUsers = captureError(() => assertAuthConfig(localWork));
  assert.equal(missingUsers.code, 'AUTH_CONFIG_INVALID');
  assert.equal(missingUsers.missing, 'state/users.json');

  // 非法 auth.mode 也按 AUTH_CONFIG_INVALID 拒绝启动
  const invalidModeWork = makeWork(t);
  writeJsonAt(authPath(invalidModeWork), { mode: 'sso' });
  const invalidMode = captureError(() => assertAuthConfig(invalidModeWork));
  assert.equal(invalidMode.code, 'AUTH_CONFIG_INVALID');
  assert.deepEqual(invalidMode.violations.map((item) => item.code), ['auth_mode_invalid']);

  // local 有 users.json 但无 scrypt
  const noPasswordWork = makeWork(t);
  writeJsonAt(authPath(noPasswordWork), { mode: 'local', session_secret: 'local-secret' });
  const missingScrypt = captureError(() => assertAuthConfig(noPasswordWork));
  assert.equal(missingScrypt.code, 'AUTH_CONFIG_INVALID');
  assert.equal(missingScrypt.missing, 'scrypt');

  // local 有 scrypt 但缺 session_secret
  const noSecretWork = makeWork(t);
  writeJsonAt(usersPath(noSecretWork), LOCAL_V1);
  writeJsonAt(authPath(noSecretWork), { mode: 'local' });
  const missingSecret = captureError(() => assertAuthConfig(noSecretWork));
  assert.equal(missingSecret.code, 'AUTH_CONFIG_INVALID');
  assert.equal(missingSecret.missing, 'session_secret');

  // local 补齐 scrypt + session_secret 后通过
  const localOk = makeWork(t);
  writeJsonAt(usersPath(localOk), LOCAL_V1);
  writeJsonAt(authPath(localOk), { mode: 'local', session_secret: 'local-secret' });
  const result = assertAuthConfig(localOk);
  assert.equal(result.mode, 'local');
  assert.equal(result.demo_allowed, false);
  assert.deepEqual(result.violations, []);

  // WIKI_RSI_TOKEN 环境变量可替代 session_secret
  const envWork = makeWork(t);
  writeJsonAt(usersPath(envWork), LOCAL_V1);
  writeJsonAt(authPath(envWork), { mode: 'local' });
  const originalToken = process.env.WIKI_RSI_TOKEN;
  process.env.WIKI_RSI_TOKEN = 'env-secret';
  try {
    assert.equal(assertAuthConfig(envWork).mode, 'local');
  } finally {
    if (originalToken === undefined) delete process.env.WIKI_RSI_TOKEN;
    else process.env.WIKI_RSI_TOKEN = originalToken;
  }
});

test('authenticate：demo 声明身份（含未知 actor）与 local 凭证校验（伪造 header 被拒）', (t) => {
  const demoWork = makeWork(t);
  const implicit = authenticate(demoWork, { headers: {} });
  assert.equal(implicit.actor, 'system');
  assert.equal(implicit.role, 'system');
  assert.equal(implicit.known, true);
  assert.equal(implicit.identity_strength, 'demo');
  assert.equal(implicit.identity_source, 'implicit');

  const owner = authenticate(demoWork, { headers: { 'x-wiki-actor': 'owner' } });
  assert.equal(owner.actor, 'owner');
  assert.equal(owner.role, 'business');
  assert.equal(owner.known, true);
  assert.equal(owner.identity_strength, 'demo');
  assert.equal(owner.identity_source, 'header');

  const ghost = authenticate(demoWork, { headers: { 'X-Wiki-Actor': 'ghost' } });
  assert.equal(ghost.actor, 'ghost');
  assert.equal(ghost.role, 'system');
  assert.equal(ghost.known, false);
  assert.equal(ghost.identity_source, 'header');

  const localWork = makeWork(t);
  writeJsonAt(usersPath(localWork), LOCAL_V1);
  writeJsonAt(authPath(localWork), { mode: 'local', session_secret: 'local-secret' });

  // local 下伪造 x-wiki-actor 且无 token：401 语义
  const forged = captureError(() => authenticate(localWork, { headers: { 'x-wiki-actor': 'rootadmin' } }));
  assert.equal(forged.code, 'UNAUTHENTICATED');
  assert.match(forged.message, /x-wiki-actor/);

  // 有效 Bearer 会话 token
  const session = createSessionToken(localWork, { actorId: 'owner', ttlMs: 60_000 });
  const sessionAuth = authenticate(localWork, { headers: { authorization: `Bearer ${session.token}` } });
  assert.equal(sessionAuth.actor, 'owner');
  assert.equal(sessionAuth.role, 'business');
  assert.equal(sessionAuth.known, true);
  assert.equal(sessionAuth.identity_strength, 'local');
  assert.equal(sessionAuth.identity_source, 'token');

  // 静态 session_secret token（A1 最小实现）
  const staticAuth = authenticate(localWork, { headers: { authorization: 'Bearer local-secret' } });
  assert.equal(staticAuth.actor, 'rootadmin');
  assert.equal(staticAuth.role, 'system');
  assert.equal(staticAuth.known, true);
  assert.equal(staticAuth.identity_strength, 'local');
  assert.equal(authenticate(localWork, { token: 'local-secret' }).actor, 'rootadmin');

  // 错误 token
  const wrongToken = captureError(() => authenticate(localWork, { token: 'local-secret-wrong' }));
  assert.equal(wrongToken.code, 'UNAUTHENTICATED');
});

test('authorize：空间 ACL 矩阵默认拒绝，requireAuthorize 抛 reason code', (t) => {
  const workDir = makeWork(t);
  writeJsonAt(usersPath(workDir), SPACE_USERS);
  const demoAuth = { mode: 'demo' };
  const localAuth = { mode: 'local' };

  // root：business 只读，不能治理写
  assert.equal(authorize(workDir, { actor: 'owner', action: 'query', space: 'root', auth: demoAuth }).allowed, true);
  const businessGovernance = authorize(workDir, { actor: 'owner', action: 'candidate.apply', space: 'root', auth: demoAuth });
  assert.equal(businessGovernance.allowed, false);
  assert.equal(businessGovernance.reason, 'FORBIDDEN_ROLE');
  // root：system 全允许（含治理写）
  assert.equal(authorize(workDir, { actor: 'ops', action: 'candidate.apply', space: 'root', auth: demoAuth }).allowed, true);

  // 空间管理动作：仅 root.admins
  assert.equal(authorize(workDir, { actor: 'rootadmin', action: 'spaces.acl', space: 'root', auth: demoAuth }).allowed, true);
  assert.equal(authorize(workDir, { actor: 'rootadmin', action: 'spaces.register', space: 'root', auth: demoAuth }).allowed, true);
  const notRootAdmin = authorize(workDir, { actor: 'ops', action: 'spaces.acl', space: 'root', auth: demoAuth });
  assert.equal(notRootAdmin.allowed, false);
  assert.equal(notRootAdmin.reason, 'FORBIDDEN_ROLE');

  // 子空间：system 需 admin/member；治理写需 admin
  assert.equal(authorize(workDir, { actor: 'ops', action: 'candidate.apply', space: 'warehouse', auth: demoAuth }).allowed, true);
  const memberGovernance = authorize(workDir, { actor: 'rootadmin', action: 'candidate.apply', space: 'warehouse', auth: demoAuth });
  assert.equal(memberGovernance.allowed, false);
  assert.equal(memberGovernance.reason, 'SPACE_ADMIN_REQUIRED');
  assert.equal(authorize(workDir, { actor: 'rootadmin', action: 'material.upload', space: 'warehouse', auth: demoAuth }).allowed, true);
  const notMemberRead = authorize(workDir, { actor: 'rootadmin', action: 'query', space: 'lab', auth: demoAuth });
  assert.equal(notMemberRead.allowed, false);
  assert.equal(notMemberRead.reason, 'FORBIDDEN_SPACE');

  // business：business_grants 授权后可上传，但治理写仍拒绝
  assert.equal(authorize(workDir, { actor: 'owner', action: 'material.upload', space: 'warehouse', auth: demoAuth }).allowed, true);
  const grantedGovernance = authorize(workDir, { actor: 'owner', action: 'candidate.apply', space: 'warehouse', auth: demoAuth });
  assert.equal(grantedGovernance.allowed, false);
  assert.equal(grantedGovernance.reason, 'FORBIDDEN_ROLE');
  const notGranted = authorize(workDir, { actor: 'guest', action: 'material.upload', space: 'warehouse', auth: demoAuth });
  assert.equal(notGranted.allowed, false);
  assert.equal(notGranted.reason, 'FORBIDDEN_SPACE');

  // external 空间对所有解析身份只读
  assert.equal(authorize(workDir, { actor: 'ops', action: 'query', space: 'archive', auth: demoAuth }).allowed, true);
  const externalWrite = authorize(workDir, { actor: 'ops', action: 'scan.full', space: 'archive', auth: demoAuth });
  assert.equal(externalWrite.allowed, false);
  assert.equal(externalWrite.reason, 'SPACE_READ_ONLY');

  // 未注册子空间
  assert.equal(authorize(workDir, { actor: 'ops', action: 'query', space: 'nowhere', auth: demoAuth }).reason, 'FORBIDDEN_SPACE');

  // local 未知 actor 直接拒绝；demo 未知 actor 仍按 v0.9 维护者语义放行
  const unknownLocal = authorize(workDir, { actor: 'ghost', action: 'query', space: 'root', auth: localAuth });
  assert.equal(unknownLocal.allowed, false);
  assert.equal(unknownLocal.reason, 'UNKNOWN_ACTOR');
  const unknownDemo = authorize(workDir, { actor: 'ghost', action: 'query', space: 'root', auth: demoAuth });
  assert.equal(unknownDemo.allowed, true);
  assert.equal(unknownDemo.role, 'system');

  // requireAuthorize 抛 error.code = reason
  const thrown = captureError(() => requireAuthorize(workDir, {
    actor: 'guest',
    action: 'material.upload',
    space: 'warehouse',
    auth: demoAuth,
  }));
  assert.equal(thrown.code, 'FORBIDDEN_SPACE');
  assert.match(thrown.message, /空间/);
});

test('会话 token 与密码哈希：签发/校验/篡改/过期/正反密码', (t) => {
  const workDir = makeWork(t);
  writeJsonAt(usersPath(workDir), LOCAL_V1);
  writeJsonAt(authPath(workDir), { mode: 'local', session_secret: 'local-secret', session_ttl_ms: 120_000 });

  const session = createSessionToken(workDir, { actorId: 'owner' });
  const verified = verifySessionToken(workDir, session.token);
  assert.equal(verified.valid, true);
  assert.equal(verified.actor, 'owner');
  assert.equal(verified.expires_at, session.expires_at);

  const tampered = `${session.token.slice(0, -2)}${session.token.endsWith('00') ? '11' : '00'}`;
  const tamperedResult = verifySessionToken(workDir, tampered);
  assert.equal(tamperedResult.valid, false);
  assert.equal(tamperedResult.reason, 'bad_signature');

  const actorTampered = session.token.replace(/^owner\./, 'ownerx.');
  const actorResult = verifySessionToken(workDir, actorTampered);
  assert.equal(actorResult.valid, false);
  assert.equal(actorResult.reason, 'bad_signature');

  const expired = createSessionToken(workDir, { actorId: 'owner', ttlMs: -1000 });
  const expiredResult = verifySessionToken(workDir, expired.token);
  assert.equal(expiredResult.valid, false);
  assert.equal(expiredResult.reason, 'expired');
  assert.equal(verifySessionToken(workDir, 'not-a-token').reason, 'malformed');

  // hashPassword / verifyPassword
  const hashed = hashPassword(PASSWORD);
  assert.match(hashed.scrypt, /^scrypt\$[0-9a-f]+\$[0-9a-f]{64}$/);
  assert.equal(verifyPassword(PASSWORD, hashed.scrypt), true);
  assert.equal(verifyPassword('错误密码', hashed.scrypt), false);
  assert.equal(verifyPassword(PASSWORD, 'scrypt$bad$zz'), false);
  assert.equal(verifyPassword(PASSWORD, null), false);
  const sameA = hashPassword(PASSWORD, { salt: 'fixed-salt-for-test' });
  const sameB = hashPassword(PASSWORD, { salt: 'fixed-salt-for-test' });
  assert.equal(sameA.scrypt, sameB.scrypt);
  assert.equal(verifyPassword(PASSWORD, sameA.scrypt), true);
  // 非 hex 盐值统一转成 hex 存储，落盘格式恒为 scrypt$<saltHex>$<hashHex>
  const unicodeSalt = hashPassword(PASSWORD, { salt: '固定盐值' });
  assert.match(unicodeSalt.scrypt, /^scrypt\$[0-9a-f]{2,}\$[0-9a-f]{64}$/);
  assert.equal(verifyPassword(PASSWORD, unicodeSalt.scrypt), true);

  // CSRF token
  const csrf = createCsrfToken();
  assert.match(csrf, /^[0-9a-f]{64}$/);
  assert.notEqual(createCsrfToken(), csrf);
});

test('子空间本地 users.json 审计为 SPACE_ACL_LOCAL_TABLE', (t) => {
  const workDir = makeWork(t);
  const alpha = path.join(workDir, 'spaces', 'alpha');
  const beta = path.join(workDir, 'spaces', 'beta');
  fs.mkdirSync(path.join(alpha, 'state'), { recursive: true });
  fs.mkdirSync(path.join(beta, 'state'), { recursive: true });
  writeJsonAt(path.join(alpha, 'state', 'users.json'), LEGACY_USERS);

  const audit = auditSpaceAclTables(workDir, [alpha, { path: beta }]);
  assert.equal(audit.ok, false);
  assert.equal(audit.checked, 2);
  assert.equal(audit.issues.length, 1);
  assert.equal(audit.issues[0].code, 'SPACE_ACL_LOCAL_TABLE');
  assert.equal(audit.issues[0].path, path.join(alpha, 'state', 'users.json'));

  const clean = auditSpaceAclTables(workDir, [beta]);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.issues, []);
  // 根 users.json 本身不被误报
  assert.equal(auditSpaceAclTables(workDir, []).ok, true);
});

test('auth check CLI：demo 单库 exit 0；注册子空间后 exit 1；--json 输出可解析', (t) => {
  const okWork = makeWork(t);
  const okRun = spawnSync(
    process.execPath,
    ['src/commands/auth.mjs', 'check', '--work', okWork, '--json'],
    { cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true },
  );
  assert.equal(okRun.status, 0, okRun.stderr || okRun.stdout);
  const okBody = readJsonAtText(okRun.stdout);
  assert.equal(okBody.ok, true);
  assert.equal(okBody.mode, 'demo');
  assert.equal(okBody.demo_allowed, true);
  assert.deepEqual(okBody.violations, []);

  const badWork = makeWork(t);
  writeJsonAt(path.join(badWork, 'state', 'spaces.json'), {
    spaces: [{ id: 'warehouse', path: path.join(badWork, 'spaces', 'warehouse'), external: false }],
  });
  const badRun = spawnSync(
    process.execPath,
    ['src/commands/auth.mjs', 'check', '--work', badWork, '--json'],
    { cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true },
  );
  assert.equal(badRun.status, 1);
  const badBody = readJsonAtText(badRun.stdout);
  assert.equal(badBody.ok, false);
  assert.equal(badBody.mode, 'demo');
  assert.ok(badBody.violations.some((item) => item.code === 'demo_requires_single_local_workspace'));

  const textRun = spawnSync(
    process.execPath,
    ['src/commands/auth.mjs', 'check', '--work', badWork],
    { cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true },
  );
  assert.equal(textRun.status, 1);
  assert.match(textRun.stderr, /认证检查未通过/);
  assert.match(textRun.stderr, /demo 认证模式/);

  // --mode 覆盖：demo 工作区按 local 检查时必须显式配置 users.json 的 scrypt
  const modeRun = spawnSync(
    process.execPath,
    ['src/commands/auth.mjs', 'check', '--work', okWork, '--mode', 'local', '--json'],
    { cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true },
  );
  assert.equal(modeRun.status, 1);
  assert.equal(readJsonAtText(modeRun.stdout).code, 'AUTH_CONFIG_INVALID');
});

function readJsonAtText(text) {
  return JSON.parse(text);
}

test('回归：既有 readUsers/resolveRole 语义不变，ensureUsers 二次不写文件', (t) => {
  const workDir = makeWork(t);
  const config = readUsers(workDir);
  assert.ok(Array.isArray(config.users));
  assert.equal(config.users.length, config.actors.length);
  assert.deepEqual(config.users.map((user) => user.id), config.actors.map((actor) => actor.id));
  // 真实 v0.9 默认表：owner=business、maintainer=system（既有 120 条测试依赖此语义）
  assert.deepEqual(config.users.map((user) => user.id), ['owner', 'maintainer']);
  assert.equal(config.raw_shape, 'legacy');
  assert.equal(config.migrated_from, 'v0.9');
  assert.deepEqual(config.spaces.root.admins, ['maintainer']);
  assert.deepEqual(config.spaces.root.business_grants, ['owner']);
  assert.equal(resolveRole(workDir, 'owner').role, 'business');
  assert.equal(resolveRole(workDir, 'maintainer').role, 'system');
  assert.equal(isSystem(workDir, null), true);
  assert.equal(isBusiness(workDir, 'owner'), true);
  const view = identityView(workDir, 'owner');
  assert.equal(view.role, 'business');
  assert.equal(view.default_role, 'system');
  assert.equal(view.users.length, 2);

  // ensureUsers：文件存在时完全不写
  const before = fs.readFileSync(usersPath(workDir));
  const beforeMtime = fs.statSync(usersPath(workDir)).mtimeMs;
  const ensured = ensureUsers(workDir);
  assert.equal(ensured.actors.length, 2);
  assert.equal(Buffer.compare(before, fs.readFileSync(usersPath(workDir))), 0);
  assert.equal(fs.statSync(usersPath(workDir)).mtimeMs, beforeMtime);

  // ensureUsers：文件缺失时写入旧默认字节
  const missingWork = makeWork(t);
  fs.rmSync(usersPath(missingWork));
  const written = ensureUsers(missingWork);
  assert.equal(written.migrated_from, 'v0.9');
  assert.deepEqual(readJsonAt(usersPath(missingWork)), DEFAULT_USERS);
  assert.equal(readJsonAt(usersPath(missingWork)).version, 1);
});

test('resolveActor 与 spaceAclView：空间 ACL 视图与未知 actor 语义', (t) => {
  const workDir = makeWork(t);
  writeJsonAt(usersPath(workDir), SPACE_USERS);

  const ops = resolveActor(workDir, 'ops');
  assert.equal(ops.role, 'system');
  assert.equal(ops.spaces.warehouse.admin, true);
  assert.equal(ops.spaces.root.admin, false);
  assert.equal(ops.spaces.archive.external, true);

  const owner = resolveActor(workDir, 'owner');
  assert.equal(owner.role, 'business');
  assert.equal(owner.spaces.warehouse.business, true);
  assert.equal(owner.spaces.root.admin, false);

  const implicit = resolveActor(workDir, null);
  assert.equal(implicit.actor, 'system');
  assert.equal(implicit.known, true);
  assert.equal(implicit.identity_source, 'implicit');

  const ghost = resolveActor(workDir, 'ghost');
  assert.equal(ghost.known, false);
  assert.equal(ghost.role, 'system');
  assert.equal(ghost.identity_source, 'header');

  const acl = spaceAclView(workDir, 'warehouse');
  assert.equal(acl.exists, true);
  assert.deepEqual(acl.admins, ['ops']);
  assert.deepEqual(acl.members, ['rootadmin']);
  assert.deepEqual(acl.business_grants, ['owner']);
  assert.equal(acl.external, false);
  const missing = spaceAclView(workDir, 'nowhere');
  assert.equal(missing.exists, false);
  assert.deepEqual(missing.admins, []);
});
