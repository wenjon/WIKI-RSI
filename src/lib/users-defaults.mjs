/**
 * v0.9 双角色默认配置。
 * 独立无依赖模块，供 state.mjs 与 users.mjs 共同引用，避免循环依赖
 * （沿用项目既有 schedule-defaults.mjs 模式）。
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
