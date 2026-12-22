/**
 * v0.9 双角色默认配置 + v1.0 认证地基（阶段 A1）账号表默认值。
 * 独立无依赖模块，供 state.mjs 与 users.mjs 共同引用，避免循环依赖
 * （沿用项目既有 schedule-defaults.mjs 模式）。
 *
 * 兼容约束：DEFAULT_USERS 保持 v0.9 的旧 schema 与旧字节，
 * 旧工作区 users.json 继续按 legacy 语义工作（零回归）。
 */
export const ROLE_BUSINESS = 'business';
export const ROLE_SYSTEM = 'system';
export const ROLES = [ROLE_BUSINESS, ROLE_SYSTEM];

export const DEFAULT_USERS = {
  version: 1,
  default_role: ROLE_SYSTEM,
  users: [
    {
      id: 'owner',
      name: '知识 Owner',
      role: ROLE_BUSINESS,
      note: '高频使用；可查询与亲手上传文档',
    },
    {
      id: 'maintainer',
      name: '系统用户',
      role: ROLE_SYSTEM,
      note: '低频使用；具备文档全部更新能力',
    },
  ],
};

/**
 * v1 schema 的默认 actor 表：与 DEFAULT_USERS.users 等价，补齐 `scrypt: null`
 * （空值表示未配置密码，仅 demo 模式声明身份可用，见 docs/V1.0.0_SUBRECURSIVE_KB.md §7.5）。
 */
export const DEFAULT_ACTORS = DEFAULT_USERS.users.map((user) => ({
  id: user.id,
  name: user.name,
  role: user.role,
  scrypt: null,
  note: user.note ?? null,
}));

/**
 * v1 schema 的默认空间 ACL：按 §7.5 最小权限映射，system 角色 actor（maintainer）
 * 落 root.admins，business 角色 actor（owner）落 root.business_grants；未引入子空间。
 */
export const DEFAULT_SPACES = {
  root: { admins: ['maintainer'], members: [], business_grants: ['owner'] },
};

/**
 * v1 schema 默认配置（显式迁移或新建 v1 工作区时写入；默认读取不落盘）。
 * 形状固定为 { version, default_role, actors, spaces }，供迁移与 `auth check` 使用。
 */
export const DEFAULT_USERS_V1 = {
  version: 2,
  default_role: ROLE_SYSTEM,
  actors: DEFAULT_ACTORS.map((actor) => ({ ...actor })),
  spaces: {
    root: {
      admins: [...DEFAULT_SPACES.root.admins],
      members: [],
      business_grants: [],
    },
  },
};
