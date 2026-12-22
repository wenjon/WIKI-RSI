import { appendEvent, readJson, writeJson, workPaths } from './state.mjs';
import { DEFAULT_USERS, ROLE_BUSINESS, ROLE_SYSTEM, ROLES } from './users-defaults.mjs';

/**
 * v0.9 双角色模型（enterprise-roles）。
 * 比赛阶段不引入真实登录体系：角色来自 `.work/state/users.json`，
 * 缺省回落为 system，以完全保持 v0.1–v0.8 既有行为不变。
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

/**
 * 读取用户配置；文件缺失或格式非法时返回默认配置，不抛错（2.1 验证要求）。
 */
export function readUsers(workDir) {
  const raw = readJson(usersFile(workDir), null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.users)) {
    return { ...DEFAULT_USERS, users: DEFAULT_USERS.users.map((user) => ({ ...user })) };
  }
  const users = raw.users
    .filter((user) => user && typeof user === 'object' && typeof user.id === 'string')
    .map((user) => ({
      id: user.id,
      name: user.name ?? user.id,
      role: ROLES.includes(user.role) ? user.role : ROLE_BUSINESS,
      note: user.note ?? null,
    }));
  const defaultRole = ROLES.includes(raw.default_role) ? raw.default_role : ROLE_SYSTEM;
  return {
    version: raw.version ?? 1,
    default_role: defaultRole,
    users: users.length > 0 ? users : DEFAULT_USERS.users.map((user) => ({ ...user })),
  };
}

/** 写入默认用户配置（幂等初始化用）。 */
export function ensureUsers(workDir) {
  const file = usersFile(workDir);
  if (!readJson(file, null)) writeJson(file, DEFAULT_USERS);
  return readUsers(workDir);
}

/**
 * 解析请求方角色。未指定 actor 时使用配置的 default_role（默认 system，保持既有行为）。
 */
export function resolveRole(workDir, actorId = null) {
  const config = readUsers(workDir);
  if (actorId) {
    const user = config.users.find((item) => item.id === actorId);
    if (user) return { actor: user.id, role: user.role, name: user.name, known: true };
  }
  return {
    actor: actorId ?? config.default_role,
    role: config.default_role,
    name: actorId ?? config.default_role,
    known: actorId ? false : true,
  };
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
