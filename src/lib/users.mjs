import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, readJson, writeJson, workPaths } from './state.mjs';
import { DEFAULT_ACTORS, DEFAULT_USERS, ROLE_BUSINESS, ROLE_SYSTEM, ROLES } from './users-defaults.mjs';

/**
 * 账号与授权表（v1.0 认证地基，阶段 A1）。
 *
 * 唯一权威 = 根 `state/users.json`（docs/V1.0.0_SUBRECURSIVE_KB.md §7.5）：
 * - legacy（v0.9）：`{ version, default_role, users: [...] }`；
 * - v1：`{ version, default_role, actors: [...], spaces: { <sid>: { admins, members, business_grants } } }`。
 *
 * 兼容约束（零回归）：legacy 文件继续按 v0.9 语义工作，`resolveRole`/`isSystem`/`isBusiness`/
 * `requireSystemRole`/`requireBusinessRole`/`identityView`/`auditAction`/`ensureUsers` 行为不变；
 * legacy 迁移只在读取时归一化，**不写回文件**，需要固化时显式调用 `migrateUsersFile`。
 */

export { ROLE_BUSINESS, ROLE_SYSTEM, ROLES, DEFAULT_USERS };

/** 治理动作：仅系统用户可执行。 */
export const SYSTEM_ONLY_ACTIONS = [
  'scan.full',
  'scan.config',
  'candidate.review',
  'candidate.apply',
  'batch.rollback',
  // material-request.create 为双角色动作：business 仅限本人 owner，system 可代发起（见 serve.mjs），
  // 因此不列入“仅系统用户”清单。
  'decision.act',
  'rag.replace',
  'rag.manual-upload',
  'notify.configure',
];

/** 资料动作：业务用户是默认执行者，系统用户可代传并留痕。 */
export const BUSINESS_DEFAULT_ACTIONS = ['material.upload'];

function usersFile(workDir) {
  return workPaths(workDir).usersFile;
}

function cloneActors(actors) {
  return actors.map((actor) => ({ ...actor }));
}

function normalizeActor(actor) {
  return {
    id: actor.id,
    name: actor.name ?? actor.id,
    role: ROLES.includes(actor.role) ? actor.role : ROLE_BUSINESS,
    // v0.9 的扁平表没有密码；v1 显式存 scrypt 哈希，空值视为未配置密码。
    scrypt: typeof actor.scrypt === 'string' && actor.scrypt.trim() ? actor.scrypt.trim() : null,
    note: actor.note ?? null,
  };
}

function actorList(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((actor) => actor && typeof actor === 'object' && typeof actor.id === 'string' && actor.id.trim())
    .map(normalizeActor);
}

function idList(value) {
  if (!Array.isArray(value)) return [];
  const ids = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * legacy 迁移规则（§7.5）：v0.9 扁平 actor 表对根空间有 system 权限、无任何子空间权限。
 * 按最小权限落地：system 角色 actor → root.admins，business 角色 actor → root.business_grants。
 */
function legacySpaces(actors) {
  return {
    root: {
      admins: actors.filter((actor) => actor.role === ROLE_SYSTEM).map((actor) => actor.id),
      members: [],
      business_grants: actors.filter((actor) => actor.role === ROLE_BUSINESS).map((actor) => actor.id),
    },
  };
}

function normalizeSpaces(rawSpaces) {
  const spaces = {};
  if (!rawSpaces || typeof rawSpaces !== 'object' || Array.isArray(rawSpaces)) return spaces;
  for (const [spaceId, entry] of Object.entries(rawSpaces)) {
    if (!spaceId || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    spaces[spaceId] = {
      ...entry,
      admins: idList(entry.admins),
      members: idList(entry.members),
      business_grants: idList(entry.business_grants),
    };
  }
  return spaces;
}

function spacesPayload(spaces) {
  const out = {};
  for (const [spaceId, acl] of Object.entries(spaces)) {
    out[spaceId] = {
      ...acl,
      admins: [...acl.admins],
      members: [...acl.members],
      business_grants: [...acl.business_grants],
    };
  }
  return out;
}

function makeNotes(notes) {
  return { migration_notes: notes, migrationNotes: notes };
}

/** 文件缺失或非法时的默认配置（legacy 等价，读取不落盘）。 */
function defaultsConfig(reason) {
  const actors = cloneActors(DEFAULT_ACTORS);
  const notes = reason === 'missing'
    ? ['state/users.json 缺失：按内置默认 users 表与 legacy 等价 ACL 处理，读取不落盘。']
    : ['state/users.json 非法或结构未知：按内置默认 users 表与 legacy 等价 ACL 处理，读取不落盘。'];
  return {
    version: DEFAULT_USERS.version,
    default_role: DEFAULT_USERS.default_role,
    users: actors,
    actors,
    spaces: legacySpaces(actors),
    migrated_from: null,
    raw_shape: 'legacy',
    ...makeNotes(notes),
  };
}

/** legacy（v0.9 扁平 users 表）归一化：补齐 actors 与 root 空间 ACL，标记 migrated_from='v0.9'。 */
function legacyConfig(raw) {
  const parsed = actorList(raw.users);
  const actors = parsed.length > 0 ? parsed : cloneActors(DEFAULT_ACTORS);
  const notes = [];
  if (parsed.length === 0) notes.push('legacy users 数组无可解析 actor，回落到内置默认 actor 表。');
  notes.push(
    '按 §7.5 迁移：v0.9 扁平 users 表仅补齐 root 空间 ACL，无任何子空间授权。',
    '§7.5“v0.9 actor 对根空间有 system 权限”按最小权限落地：system 角色 actor → root.admins，business 角色 actor → root.business_grants。',
    '归一化只在读取时计算，不写回 users.json；需要固化为 v1 schema 请调用 migrateUsersFile。',
  );
  return {
    version: typeof raw.version === 'number' ? raw.version : 1,
    default_role: ROLES.includes(raw.default_role) ? raw.default_role : ROLE_SYSTEM,
    users: actors,
    actors,
    spaces: legacySpaces(actors),
    migrated_from: 'v0.9',
    raw_shape: 'legacy',
    ...makeNotes(notes),
  };
}

/** v1 schema 原样归一化；spaces 缺 root 时补默认拒绝的空表（不写回文件）。 */
function v1Config(raw) {
  const actors = actorList(raw.actors);
  const spaces = normalizeSpaces(raw.spaces);
  const notes = [];
  if (!spaces.root) {
    spaces.root = { admins: [], members: [], business_grants: [] };
    notes.push('v1 schema 缺少 root 空间 ACL，按默认拒绝补空表（不写回文件）。');
  }
  if (actors.length === 0) {
    notes.push('v1 schema 的 actors 为空：仅 default_role 兜底，且无法配置 local 密码登录。');
  }
  return {
    version: typeof raw.version === 'number' ? raw.version : 2,
    default_role: ROLES.includes(raw.default_role) ? raw.default_role : ROLE_SYSTEM,
    users: actors,
    actors,
    spaces,
    migrated_from: raw.migrated_from === 'v0.9' ? 'v0.9' : null,
    raw_shape: 'v1',
    ...makeNotes(notes),
  };
}

/**
 * 读取用户配置并统一归一化（文件缺失/非法时返回默认配置，不抛错）。
 * 返回 `{ version, default_role, users, actors, spaces, migrated_from, raw_shape, migration_notes }`；
 * `users` 与 `actors` 等价，保留旧字段避免既有 UI/测试破坏。
 */
export function readUsers(workDir) {
  const file = usersFile(workDir);
  if (!fs.existsSync(file)) return defaultsConfig('missing');
  const raw = readJson(file, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultsConfig('invalid');
  if (Array.isArray(raw.actors)) return v1Config(raw);
  if (Array.isArray(raw.users)) return legacyConfig(raw);
  return defaultsConfig('invalid');
}

/**
 * 幂等初始化：文件存在则完全不写（迁移不写回）；文件缺失时写入 v0.9 默认字节
 * （DEFAULT_USERS 保持旧默认内容，避免改变既有工作区文件语义）。
 */
export function ensureUsers(workDir) {
  const file = usersFile(workDir);
  if (!fs.existsSync(file)) writeJson(file, DEFAULT_USERS);
  return readUsers(workDir);
}

/**
 * 显式迁移：把 legacy `users.json` 固化为 v1 schema
 * `{ version: 2, default_role, actors, spaces, migrated_from: 'v0.9' }`。
 * 已是 v1 时不写文件（二次调用文件字节不变）。
 */
export function migrateUsersFile(workDir) {
  const file = usersFile(workDir);
  const raw = readJson(file, null);
  if (raw && typeof raw === 'object' && Array.isArray(raw.actors)) {
    return {
      written: false,
      path: file,
      schema: 'v1',
      version: typeof raw.version === 'number' ? raw.version : 2,
      migrated_from: raw.migrated_from === 'v0.9' ? 'v0.9' : null,
    };
  }
  const config = readUsers(workDir);
  const payload = {
    version: 2,
    default_role: config.default_role,
    actors: config.actors.map((actor) => ({ ...actor })),
    spaces: spacesPayload(config.spaces),
    migrated_from: 'v0.9',
  };
  writeJson(file, payload);
  return {
    written: true,
    path: file,
    schema: 'v1',
    version: payload.version,
    migrated_from: 'v0.9',
    actor_count: payload.actors.length,
    space_ids: Object.keys(payload.spaces),
  };
}

/**
 * 解析请求方角色。未指定 actor 时使用配置的 default_role（默认 system，保持既有行为）。
 */
export function resolveRole(workDir, actorId = null) {
  const config = readUsers(workDir);
  if (actorId) {
    const user = config.actors.find((item) => item.id === actorId);
    if (user) return { actor: user.id, role: user.role, name: user.name, known: true };
  }
  return {
    actor: actorId ?? config.default_role,
    role: config.default_role,
    name: actorId ?? config.default_role,
    known: actorId ? false : true,
  };
}

/**
 * 解析 actor 及其空间 ACL（不读 auth，供 UI/审计与 authorize 共用）。
 * 未知 actor 在 demo 下按 default_role 视作本机维护者（v0.9 兼容语义）；
 * local 下拒绝未知 actor 的判断在 auth.mjs 的 authorize/authenticate 中完成。
 */
export function resolveActor(workDir, actorId = null, { identitySource = 'header' } = {}) {
  const config = readUsers(workDir);
  const id = typeof actorId === 'string' && actorId.trim() ? actorId.trim() : null;
  const record = id ? config.actors.find((actor) => actor.id === id) : null;
  const actor = id ?? config.default_role;
  const spaces = {};
  for (const [spaceId, acl] of Object.entries(config.spaces)) {
    spaces[spaceId] = {
      admin: acl.admins.includes(actor),
      member: acl.members.includes(actor),
      business: acl.business_grants.includes(actor),
      external: acl.external === true,
    };
  }
  return {
    actor,
    role: record ? record.role : config.default_role,
    name: record ? record.name : actor,
    known: record ? true : !id,
    identity_source: id ? identitySource : 'implicit',
    spaces,
  };
}

/** 单个空间 ACL 视图（含 root 是否存在的显式标记，供控制台展示）。 */
export function spaceAclView(workDir, spaceId = 'root') {
  const config = readUsers(workDir);
  const acl = config.spaces[spaceId];
  if (!acl) {
    return { space: spaceId, exists: false, admins: [], members: [], business_grants: [], external: false };
  }
  return {
    space: spaceId,
    exists: true,
    admins: [...acl.admins],
    members: [...acl.members],
    business_grants: [...acl.business_grants],
    external: acl.external === true,
  };
}

/**
 * A1 审计辅助：子空间本地账号表非法（唯一权威必须是根 users.json，§7.5）。
 * 只提供函数与单测，A1 不接入启动流程（默认无子空间）。
 */
export function auditSpaceAclTables(workDir, spacePaths = []) {
  const issues = [];
  let checked = 0;
  for (const entry of spacePaths) {
    const spacePath = typeof entry === 'string' ? entry : entry?.path;
    if (!spacePath) continue;
    checked++;
    const localTable = path.join(spacePath, 'state', 'users.json');
    if (fs.existsSync(localTable)) {
      issues.push({ code: 'SPACE_ACL_LOCAL_TABLE', path: localTable });
    }
  }
  return { ok: issues.length === 0, issues, checked };
}

/** 当前请求方是否具备系统用户角色。 */
export function isSystem(workDir, actorId = null) {
  return resolveRole(workDir, actorId).role === ROLE_SYSTEM;
}

/** 当前请求方是否具备业务用户角色。 */
export function isBusiness(workDir, actorId = null) {
  return resolveRole(workDir, actorId).role === ROLE_BUSINESS;
}

function deny(message, code, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

/**
 * 系统角色守卫：治理动作仅系统用户可执行。
 * 抛出的错误带 code = FORBIDDEN_ROLE，供 serve 层翻译成 403。
 */
export function requireSystemRole(workDir, actorId = null, action = null) {
  const resolved = resolveRole(workDir, actorId);
  if (resolved.role !== ROLE_SYSTEM) {
    throw deny(
      `动作 ${action ?? '该操作'} 仅限系统用户执行，当前角色为 ${resolved.role}`,
      'FORBIDDEN_ROLE',
      { actor: resolved.actor, role: resolved.role, action },
    );
  }
  return resolved;
}

/**
 * 业务角色守卫：上传默认由业务用户执行；系统用户代传视为例外，
 * 但必须由调用方记录代理原因（见 material-request 的 delegated 字段）。
 */
export function requireBusinessRole(workDir, actorId = null, action = null) {
  const resolved = resolveRole(workDir, actorId);
  if (resolved.role !== ROLE_BUSINESS) {
    throw deny(
      `动作 ${action ?? '该操作'} 需要业务用户（知识 Owner）执行，当前角色为 ${resolved.role}`,
      'FORBIDDEN_ROLE',
      { actor: resolved.actor, role: resolved.role, action },
    );
  }
  return resolved;
}

/** 供 UI 展示的当前身份信息。 */
export function identityView(workDir, actorId = null) {
  const resolved = resolveRole(workDir, actorId);
  const config = readUsers(workDir);
  return {
    actor: resolved.actor,
    role: resolved.role,
    name: resolved.name,
    known: resolved.known,
    default_role: config.default_role,
    users: config.users,
  };
}

/**
 * 关键动作审计（2.3）：统一写入 `.work/state/events.jsonl`，
 * 固定携带操作者、角色、时间、对象与结果；appendEvent 已补 at 时间戳。
 */
export function auditAction(workDir, { actor = null, action, object = null, result = 'ok', detail = null }) {
  const resolved = resolveRole(workDir, actor);
  appendEvent(workDir, {
    type: 'audit',
    action,
    actor: resolved.actor,
    role: resolved.role,
    object,
    result,
    detail,
  });
  return { actor: resolved.actor, role: resolved.role, action, object, result };
}
