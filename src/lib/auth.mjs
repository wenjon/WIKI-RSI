import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, workPaths } from './state.mjs';
import { readUsers, resolveActor, ROLE_BUSINESS, ROLE_SYSTEM } from './users.mjs';

/**
 * v1.0 认证地基（阶段 A1）：认证模式、启动姿态、凭证与会话、统一鉴权点。
 *
 * 权威契约：docs/V1.0.0_SUBRECURSIVE_KB.md §7.5；实现决议：openspec/changes/
 * wiki-rsi-v1-0-a1-evolution-ledger-auth/design.md D5。
 *
 * 默认 fail-open 的 v0.9 行为只在 `auth.mode=demo` 且“单库 + 仅本机 + 无外部挂载”
 * 三条件同时成立时保留；任何一条不满足即 fail-closed（`assertAuthConfig` 抛错）。
 * 本模块只提供判定，不打印/记录任何密钥。
 */

export const AUTH_MODES = ['demo', 'local'];
export const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

/** 只读动作：任意已解析身份可执行（仍受空间可见性约束）。 */
export const READONLY_ACTIONS = [
  'query',
  'portal.read',
  'dashboard.read',
  'eval.read',
  'whoami',
  'material.read',
  'decision.read',
  'usage.read',
  'spaces.read',
];

/** 业务动作：business 为默认执行者，system 可代执行并留痕。 */
export const BUSINESS_ACTIONS = [
  'material.upload',
  'material-request.create',
  'material-request.cancel',
  'deliverable.feedback',
];

/** 空间管理动作：仅根级 `space_admin`（root.admins）可执行。 */
export const SPACE_ADMIN_ACTIONS = ['spaces.register', 'spaces.acl', 'spaces.scan.all'];

/** 治理写动作：子空间中 system 角色也必须具备 admin（member 不足，返回 SPACE_ADMIN_REQUIRED）。 */
export const GOVERNANCE_WRITE_ACTIONS = ['candidate.apply', 'decision.act', 'scan.full'];

export const DEFAULT_AUTH_CONFIG = {
  mode: 'demo',
  trust_proxy: false,
  session_ttl_ms: 8 * 60 * 60 * 1000,
};

function authError(code, message, detail = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, detail);
  return error;
}

function signPayload(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function equalString(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) return false;
  return crypto.timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (typeof key !== 'string' || key.toLowerCase() !== wanted) continue;
    const first = Array.isArray(value) ? value[0] : value;
    return typeof first === 'string' && first.trim() ? first.trim() : null;
  }
  return null;
}

function readBearerToken(headers) {
  const authorization = readHeader(headers, 'authorization');
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function normalizeHostKey(host) {
  if (typeof host !== 'string') return '';
  const value = host.trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close > 0) return value.slice(1, close);
  }
  const ipv4WithPort = value.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  if (ipv4WithPort) return ipv4WithPort[1];
  return value;
}

function isLocalHost(host) {
  return LOCAL_HOSTS.includes(normalizeHostKey(host));
}

function resolveSessionSecret(auth = {}) {
  if (typeof auth.session_secret === 'string' && auth.session_secret.trim()) return auth.session_secret.trim();
  const env = process.env.WIKI_RSI_TOKEN;
  return typeof env === 'string' && env.trim() ? env.trim() : null;
}

function spacesRegistryPath(workDir) {
  return path.join(workPaths(workDir).state, 'spaces.json');
}

function readSpacesRegistry(workDir) {
  const raw = readJson(spacesRegistryPath(workDir), null);
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.spaces)) {
      items = raw.spaces;
    } else if (raw.spaces && typeof raw.spaces === 'object') {
      // v1.0 D2 的 `state/spaces.json` 用 object map（id → path/kind）；
      // 不识别它会让 fail-closed 认证误判“无子空间”，故按 id 归一化。
      items = Object.entries(raw.spaces).map(([spaceId, entry]) => (
        typeof entry === 'string' ? { id: spaceId, path: entry } : { ...(entry ?? {}), id: spaceId }
      ));
    }
  }
  const summaries = [];
  for (const item of items) {
    if (typeof item === 'string') {
      summaries.push({ id: item, path: null, external: false });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    summaries.push({
      id: item.id ?? item.space_id ?? null,
      path: item.path ?? null,
      external: item.external === true || item.kind === 'external',
    });
  }
  return summaries;
}

/** 工作区注册表（`state/spaces.json`）的空间摘要；不存在时返回 []（A1 默认无子空间）。 */
export function spacesFromRegistry(workDir) {
  return readSpacesRegistry(workDir);
}

/** 工作区注册表中 `external=true` 的只读挂载摘要；不存在时返回 []。 */
export function externalMountsFromRegistry(workDir) {
  return readSpacesRegistry(workDir).filter((item) => item.external);
}

/**
 * 读取认证配置：默认 `{ mode:'demo', trust_proxy:false, session_ttl_ms: 8h }`，
 * 可选文件 `state/auth.json` 覆盖（读取不落盘）。非法 mode 原样暴露，交由姿态评估报错。
 */
export function readAuthConfig(workDir) {
  const raw = readJson(workPaths(workDir).authConfig, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AUTH_CONFIG, session_secret: null };
  }
  let mode = DEFAULT_AUTH_CONFIG.mode;
  if (typeof raw.mode === 'string' && raw.mode.trim()) mode = raw.mode.trim();
  else if (raw.mode !== undefined && raw.mode !== null) mode = String(raw.mode);
  const ttl = Number(raw.session_ttl_ms);
  return {
    mode,
    trust_proxy: raw.trust_proxy === true,
    session_ttl_ms: Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_AUTH_CONFIG.session_ttl_ms,
    session_secret: typeof raw.session_secret === 'string' && raw.session_secret.trim() ? raw.session_secret.trim() : null,
  };
}

/**
 * 启动姿态评估（fail-closed 的启用条件）：
 * demo 仅在“未启用子空间 + 仅监听 localhost + 无外部挂载”三条件同时成立时可用。
 */
export function evaluateAuthPosture(workDir, opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const overrideMode = typeof opts.mode === 'string' && opts.mode.trim() ? opts.mode.trim() : null;
  const config = readAuthConfig(workDir);
  const mode = overrideMode ?? config.mode;
  const spaces = opts.spaces === undefined || opts.spaces === null ? spacesFromRegistry(workDir) : opts.spaces;
  const externalMounts = opts.externalMounts === undefined || opts.externalMounts === null
    ? externalMountsFromRegistry(workDir)
    : opts.externalMounts;
  const violations = [];

  if (!AUTH_MODES.includes(mode)) {
    violations.push({
      code: 'auth_mode_invalid',
      detail: `auth.mode=${mode} 非法：仅支持 ${AUTH_MODES.join('|')}`,
    });
  }
  if (mode === 'demo') {
    const spaceCount = Array.isArray(spaces) ? spaces.length : 0;
    if (!Array.isArray(spaces) || spaceCount > 0) {
      violations.push({
        code: 'demo_requires_single_local_workspace',
        detail: `demo 模式仅允许单库工作区（无子空间），当前检测到 ${spaceCount} 个子空间`,
      });
    }
    if (!isLocalHost(host)) {
      violations.push({
        code: 'demo_requires_localhost',
        detail: `demo 模式仅允许监听本机地址（${LOCAL_HOSTS.join('|')}），当前监听 ${String(host)}`,
      });
    }
    const externalCount = Array.isArray(externalMounts) ? externalMounts.length : 0;
    if (!Array.isArray(externalMounts) || externalCount > 0) {
      violations.push({
        code: 'demo_requires_no_external_mount',
        detail: `demo 模式不允许外部只读挂载，当前检测到 ${externalCount} 个外部挂载`,
      });
    }
  }

  return { mode, demo_allowed: mode === 'demo' && violations.length === 0, violations };
}

/**
 * 启动前断言：demo 违反三条件 → `AUTH_MODE_VIOLATION`；
 * local 缺 users.json / 无带 scrypt 的 actor / 无 session secret → `AUTH_CONFIG_INVALID`。
 */
export function assertAuthConfig(workDir, opts = {}) {
  const posture = evaluateAuthPosture(workDir, opts);
  if (!AUTH_MODES.includes(posture.mode)) {
    throw authError(
      'AUTH_CONFIG_INVALID',
      `认证配置无效：auth.mode=${posture.mode} 非法，仅支持 demo|local`,
      { mode: posture.mode, violations: posture.violations },
    );
  }
  if (posture.mode === 'demo') {
    if (!posture.demo_allowed) {
      throw authError(
        'AUTH_MODE_VIOLATION',
        `demo 认证模式不满足“单库 + 仅本机 + 无外部挂载”三条件：${posture.violations.map((item) => item.detail).join('；')}。请显式切换 auth.mode=local。`,
        { mode: 'demo', demo_allowed: false, violations: posture.violations },
      );
    }
    return { mode: 'demo', demo_allowed: true, violations: [] };
  }

  const usersPath = workPaths(workDir).usersFile;
  if (!fs.existsSync(usersPath)) {
    throw authError(
      'AUTH_CONFIG_INVALID',
      'local 认证模式必须显式配置 state/users.json（actors + 空间 ACL），未配置即拒绝启动',
      { mode: 'local', missing: 'state/users.json' },
    );
  }
  const config = readUsers(workDir);
  const withPassword = config.actors.filter(
    (actor) => typeof actor.scrypt === 'string' && actor.scrypt.trim().length > 0,
  );
  if (withPassword.length === 0) {
    throw authError(
      'AUTH_CONFIG_INVALID',
      'local 认证模式至少需要一个已配置 scrypt 密码哈希的激活 actor（scrypt 缺失或为空视为未配置）',
      { mode: 'local', missing: 'scrypt', users_path: usersPath },
    );
  }
  const authConfig = readAuthConfig(workDir);
  if (!resolveSessionSecret(authConfig)) {
    throw authError(
      'AUTH_CONFIG_INVALID',
      'local 认证模式需要 state/auth.json 的非空 session_secret 或 WIKI_RSI_TOKEN 环境变量',
      { mode: 'local', missing: 'session_secret' },
    );
  }
  return { mode: 'local', demo_allowed: false, violations: [] };
}

function normalizeSaltHex(salt) {
  if (Buffer.isBuffer(salt)) return salt.toString('hex');
  if (typeof salt === 'string' && salt.trim()) {
    const trimmed = salt.trim();
    // 已是偶数长度 hex 字符串时原样使用；其余文本按 UTF-8 转 hex，保证落盘格式恒为 hex。
    if (/^[0-9a-f]+$/i.test(trimmed) && trimmed.length % 2 === 0) return trimmed.toLowerCase();
    return Buffer.from(trimmed, 'utf8').toString('hex');
  }
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 生成 scrypt 密码哈希：`{ scrypt: 'scrypt$<saltHex>$<hashHex>' }`。
 * 仅用于测试/初始化；不存明文，不打印哈希。
 */
export function hashPassword(password, { salt } = {}) {
  if (typeof password !== 'string' || password.length === 0) {
    throw authError('AUTH_CONFIG_INVALID', '生成密码哈希需要非空密码');
  }
  const saltHex = normalizeSaltHex(salt);
  const hash = crypto.scryptSync(password, saltHex, 32).toString('hex');
  return { scrypt: `scrypt$${saltHex}$${hash}` };
}

/** 校验密码与存储的 scrypt 哈希（格式非法或密码不符均返回 false，不抛错）。 */
export function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, saltHex, expectedHex] = parts;
  if (!/^[0-9a-f]{2,}$/i.test(saltHex) || !/^[0-9a-f]{64}$/i.test(expectedHex)) return false;
  try {
    const derived = crypto.scryptSync(password, saltHex, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function sessionTtl(ttlMs, fallback) {
  const value = Number(ttlMs);
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback;
}

function parseSessionToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const last = token.lastIndexOf('.');
  if (last <= 0) return null;
  const payload = token.slice(0, last);
  const signature = token.slice(last + 1);
  const second = payload.lastIndexOf('.');
  if (second <= 0) return null;
  const actorId = payload.slice(0, second);
  const expiresAt = Number(payload.slice(second + 1));
  if (!actorId || !Number.isFinite(expiresAt) || !signature) return null;
  return { actorId, expiresAt, signature };
}

/**
 * 签发无状态 HMAC 会话 token：`<actorId>.<expiresAt>.<hmacSha256(secret, actorId.expiresAt)>`。
 * 需要 `state/auth.json` 的 session_secret 或 WIKI_RSI_TOKEN；不落盘、不记录密钥。
 */
export function createSessionToken(workDir, { actorId, ttlMs } = {}) {
  if (typeof actorId !== 'string' || !actorId.trim()) {
    throw authError('AUTH_CONFIG_INVALID', '签发会话 token 需要非空 actorId');
  }
  const auth = readAuthConfig(workDir);
  const secret = resolveSessionSecret(auth);
  if (!secret) {
    throw authError('AUTH_CONFIG_INVALID', '签发会话 token 需要 state/auth.json 的 session_secret 或 WIKI_RSI_TOKEN');
  }
  const actor = actorId.trim();
  const expiresAt = Date.now() + sessionTtl(ttlMs, auth.session_ttl_ms);
  const signature = signPayload(secret, `${actor}.${expiresAt}`);
  return {
    token: `${actor}.${expiresAt}.${signature}`,
    actor,
    actor_id: actor,
    expires_at: expiresAt,
    expires_at_iso: new Date(expiresAt).toISOString(),
  };
}

/** 校验会话 token；返回 `{ valid, reason, actor, expires_at }`，不抛错。 */
export function verifySessionToken(workDir, token, { now = Date.now(), auth = null } = {}) {
  const parsed = parseSessionToken(token);
  if (!parsed) return { valid: false, reason: 'malformed', actor: null, expires_at: null };
  const config = auth ?? readAuthConfig(workDir);
  const secret = resolveSessionSecret(config);
  if (!secret) {
    return { valid: false, reason: 'no_secret', actor: parsed.actorId, expires_at: parsed.expiresAt };
  }
  const expected = signPayload(secret, `${parsed.actorId}.${parsed.expiresAt}`);
  if (!equalString(parsed.signature, expected)) {
    return { valid: false, reason: 'bad_signature', actor: parsed.actorId, expires_at: parsed.expiresAt };
  }
  if (parsed.expiresAt <= now) {
    return { valid: false, reason: 'expired', actor: parsed.actorId, expires_at: parsed.expiresAt };
  }
  return { valid: true, reason: null, actor: parsed.actorId, expires_at: parsed.expiresAt };
}

/** 生成 CSRF token（双提交/会话绑定用，32 字节随机 hex）。 */
export function createCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

function staticTokenActor(users) {
  const preferred = users.actors.find((actor) => actor.role === ROLE_SYSTEM) ?? users.actors[0];
  if (preferred) {
    return { actor: preferred.id, role: preferred.role, name: preferred.name, known: true };
  }
  return { actor: users.default_role, role: users.default_role, name: users.default_role, known: false };
}

/**
 * 请求认证：
 * - `demo`：`x-wiki-actor` 是声明身份（不产生权限）；缺失 → 本机维护者（implicit）；
 *   未知 actor → role=default_role、known=false、identity_source='header'（v0.9 兼容，demo 不阻止写）。
 * - `local`：`x-wiki-actor` 一律不采信；凭证优先级 Authorization: Bearer > token 参数 > WIKI_RSI_TOKEN；
 *   有效凭证为 session_secret 静态 token 或 HMAC 会话 token；无凭证/无效 → `UNAUTHENTICATED`。
 */
export function authenticate(workDir, {
  headers = {},
  token = null,
  auth = null,
  host = undefined,
  spaces = undefined,
  externalMounts = undefined,
} = {}) {
  // host/spaces/externalMounts 预留给 serve 层（demo 姿态已由 assertAuthConfig 在启动时判定）；
  // 认证本身不据此放行或拒绝，保持 v0.9 的 demo 行为不变。
  const config = auth ?? readAuthConfig(workDir);
  const mode = config.mode;
  const headerBag = headers && typeof headers === 'object' ? headers : {};

  if (mode === 'demo') {
    const declared = readHeader(headerBag, 'x-wiki-actor');
    if (!declared) {
      const users = readUsers(workDir);
      return {
        actor: users.default_role,
        role: users.default_role,
        name: users.default_role,
        known: true,
        identity_strength: 'demo',
        identity_source: 'implicit',
      };
    }
    const resolved = resolveActor(workDir, declared, { identitySource: 'header' });
    return {
      actor: resolved.actor,
      role: resolved.role,
      name: resolved.name,
      known: resolved.known,
      identity_strength: 'demo',
      identity_source: 'header',
    };
  }

  if (mode !== 'local') {
    throw authError('UNAUTHENTICATED', `未知认证模式 ${mode}：无法完成凭证校验`);
  }

  const bearer = readBearerToken(headerBag);
  const explicit = typeof token === 'string' && token.trim() ? token.trim() : null;
  const envToken = typeof process.env.WIKI_RSI_TOKEN === 'string' && process.env.WIKI_RSI_TOKEN.trim()
    ? process.env.WIKI_RSI_TOKEN.trim()
    : null;
  const provided = bearer ?? explicit ?? envToken;
  if (!provided) {
    throw authError(
      'UNAUTHENTICATED',
      'local 认证模式需要 Authorization: Bearer token 或 WIKI_RSI_TOKEN；伪造 x-wiki-actor header 不被采信',
    );
  }
  const secret = resolveSessionSecret(config);
  if (!secret) {
    throw authError('UNAUTHENTICATED', 'local 认证模式缺少 session_secret 配置，无法校验凭证');
  }

  const session = verifySessionToken(workDir, provided, { auth: config });
  if (session.valid) {
    const users = readUsers(workDir);
    const record = users.actors.find((actor) => actor.id === session.actor);
    if (!record) {
      throw authError('UNAUTHENTICATED', `会话 actor「${session.actor}」已不在 users.json 中`);
    }
    return {
      actor: record.id,
      role: record.role,
      name: record.name,
      known: true,
      identity_strength: 'local',
      identity_source: 'token',
    };
  }

  if (equalString(provided, secret)) {
    const users = readUsers(workDir);
    const hostActor = staticTokenActor(users);
    return {
      actor: hostActor.actor,
      role: hostActor.role,
      name: hostActor.name,
      known: hostActor.known,
      identity_strength: 'local',
      identity_source: 'token',
    };
  }

  throw authError('UNAUTHENTICATED', 'local 认证凭证无效：需要与 session_secret 匹配的静态 token 或有效会话 token');
}

const REASON_MESSAGES = {
  UNKNOWN_ACTOR: '无法解析 actor，已拒绝该操作',
  FORBIDDEN_ROLE: '当前角色不具备该动作权限',
  FORBIDDEN_SPACE: '目标空间不存在或未授权',
  SPACE_READ_ONLY: '外部挂载空间对外只读，拒绝写操作',
  SPACE_ADMIN_REQUIRED: '该治理写操作需要目标空间的 admin 权限',
};

/**
 * 统一鉴权点（纯函数，不抛错）：授权矩阵 `(actor, space, action)` 默认拒绝。
 * 返回 `{ allowed, role, reason: null|code, actor, action, space, mode }`。
 *
 * 规则摘要：
 * - local 下未知 actor → `UNKNOWN_ACTOR`；demo 下未知 actor 按 default_role 视作维护者（v0.9 兼容）。
 * - 空间管理动作（spaces.register/acl/scan.all）需 actor ∈ root.admins，否则 `FORBIDDEN_ROLE`。
 * - root：system 全部允许；business 仅只读 + 业务动作。
 * - 子空间：不存在 → `FORBIDDEN_SPACE`；`external=true` 对所有角色只读（写 → `SPACE_READ_ONLY`）；
 *   system 写需 admin/member，治理写需 admin（member → `SPACE_ADMIN_REQUIRED`）；
 *   business 需 business_grants，且只能只读/业务动作。
 */
export function authorize(workDir, { actor = null, action, space = 'root', auth = null } = {}) {
  const users = readUsers(workDir);
  const authConfig = auth ?? readAuthConfig(workDir);
  const mode = authConfig.mode;
  const actorId = typeof actor === 'string' && actor.trim() ? actor.trim() : null;
  const record = actorId ? users.actors.find((item) => item.id === actorId) : null;
  const resolved = resolveActor(workDir, actorId, { identitySource: mode === 'local' ? 'token' : 'header' });
  const role = record ? record.role : users.default_role;
  const spaceId = typeof space === 'string' && space.trim() ? space.trim() : 'root';
  const actionName = typeof action === 'string' ? action.trim() : '';
  const base = {
    actor: actorId ?? resolved.actor,
    role,
    action: actionName || null,
    space: spaceId,
    mode,
    identity_source: resolved.identity_source,
  };
  const deny = (reason) => ({ ...base, allowed: false, reason });
  const allow = () => ({ ...base, allowed: true, reason: null });

  // local 下未知 actor 直接拒绝；demo 下未知 actor 按 default_role 视作维护者（与 v0.9 一致）。
  if (mode === 'local' && (!actorId || !record)) return deny('UNKNOWN_ACTOR');
  if (!actionName) return deny('FORBIDDEN_ROLE');

  const identity = actorId ?? resolved.actor;
  const isRead = READONLY_ACTIONS.includes(actionName);
  const isBusinessAction = BUSINESS_ACTIONS.includes(actionName);
  const isWrite = !isRead;

  // 空间管理动作：需根级 space_admin（root.admins）。
  if (SPACE_ADMIN_ACTIONS.includes(actionName)) {
    const rootAdmins = users.spaces.root?.admins ?? [];
    return rootAdmins.includes(identity) ? allow() : deny('FORBIDDEN_ROLE');
  }

  // root 空间：system 全部允许（空间管理动作已在上方单独判定），business 仅只读 + 业务动作。
  if (spaceId === 'root') {
    if (role === ROLE_SYSTEM) return allow();
    if (role === ROLE_BUSINESS) {
      return isRead || isBusinessAction ? allow() : deny('FORBIDDEN_ROLE');
    }
    return deny('FORBIDDEN_ROLE');
  }

  // 子空间：默认拒绝；external 空间对所有解析成功的角色只读。
  const acl = users.spaces[spaceId];
  if (!acl) return deny('FORBIDDEN_SPACE');
  const isExternal = acl.external === true;
  if (isExternal) return isRead ? allow() : deny('SPACE_READ_ONLY');

  const isAdmin = acl.admins.includes(identity);
  const isMember = acl.members.includes(identity);

  if (role === ROLE_SYSTEM) {
    if (GOVERNANCE_WRITE_ACTIONS.includes(actionName)) {
      if (isAdmin) return allow();
      if (isMember) return deny('SPACE_ADMIN_REQUIRED');
      return deny('FORBIDDEN_SPACE');
    }
    return isAdmin || isMember ? allow() : deny('FORBIDDEN_SPACE');
  }

  if (role === ROLE_BUSINESS) {
    if (!acl.business_grants.includes(identity)) return deny('FORBIDDEN_SPACE');
    return isRead || isBusinessAction ? allow() : deny('FORBIDDEN_ROLE');
  }

  return deny('FORBIDDEN_ROLE');
}

/** `authorize` 的抛错版本：拒绝时抛 `error.code = reason`，message 中文并附 actor/action/space。 */
export function requireAuthorize(workDir, opts = {}) {
  const result = authorize(workDir, opts);
  if (!result.allowed) {
    throw authError(
      result.reason,
      `${REASON_MESSAGES[result.reason] ?? '鉴权失败'}：actor=${result.actor} action=${result.action} space=${result.space}`,
      result,
    );
  }
  return result;
}
