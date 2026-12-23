/**
 * v1.0 阶段 B1：空间配置（`.work/state/spaces.json`）读写与校验。
 *
 * 契约来源：docs/V1.0.0_SUBRECURSIVE_KB.md §3.3、§5.4；design.md D1/D2。
 * 硬约束：
 * - 默认（single）绝不创建 `state/spaces.json`，只有显式 `spaces init/register` 才写；
 * - `mode` 合法值 `single | directory | aggregated | full`；`auto` 不是生效值，仅供 advise；
 *   `aggregated/full` 在 B1 未实现，解析时报 `SPACE_MODE_UNSUPPORTED`（显式降级，不假装支持）；
 * - `kind=owned` 的路径解析后必须位于 `<workspace>/spaces/` 内；
 * - `kind=external` 必须落在 `external_roots` 内并联 `realpath` 防环；
 * - 外部挂载缺 `commit` / `source_digest` → `SPACE_EXTERNAL_UNHEALTHY`；
 * - 未知 `sync_policy`、kind 与路径不一致 → `SPACE_ATTRIBUTE_INVALID`。
 *
 * 本模块只读取（`readSpacesConfig` / `validateSpacesConfig` / `resolveSpacesMode`），
 * 写盘只有 `writeSpacesConfig` 一个出口，且只被显式 CLI 命令调用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadActivePolicyConfig } from './policy-config.mjs';
import { writeJson } from './state.mjs';

export const SPACES_VERSION = 1;
export const SPACES_MODES = ['single', 'directory', 'aggregated', 'full'];
/** auto 仅用于 advise 推荐，不参与生效模式解析。 */
export const SPACES_ADVISE_MODES = ['single', 'directory', 'aggregated', 'full'];
export const SPACE_KINDS = ['owned', 'external'];
export const SYNC_POLICIES = ['manual', 'on_demand', 'daily', 'weekly'];
export const DEFAULT_SPACE_ID = 'root';
export const B1_IMPLEMENTED_MODES = ['single', 'directory'];

/** 空间预算旋钮默认值（§3.3 可调策略表）。改值应走策略包提案，本模块只给默认与读取。 */
export const SPACES_BUDGET_DEFAULTS = Object.freeze({
  max_depth: 4,
  max_nodes_per_query: 40,
  score_decay: 0.85,
  child_min_score: 0.15,
  local_min_hits: 2,
  local_sufficient_score: 0.35,
  summary_budget_tokens: 1200,
  key_items_max: 12,
  cost_model_collapse: false,
  aggregate_pages_threshold: 200,
  aggregate_children_threshold: 5,
  full_fanout_threshold: 8,
  full_depth_threshold: 2,
  small_space_pages: 3,
  allow_external_query: false,
  external_priority_penalty: 0.9,
  projection_max_spaces: 16,
  projection_page_size: 50,
});

/** 默认优先级（§3.3）：根 999、本库子空间 500、外部挂载 300。 */
export const DEFAULT_PRIORITIES = Object.freeze({ root: 999, owned: 500, external: 300 });

const BUDGET_KIND = {
  max_depth: 'int',
  max_nodes_per_query: 'int',
  score_decay: 'float',
  child_min_score: 'float',
  local_min_hits: 'int',
  local_sufficient_score: 'float',
  summary_budget_tokens: 'int',
  key_items_max: 'int',
  cost_model_collapse: 'bool',
  aggregate_pages_threshold: 'int',
  aggregate_children_threshold: 'int',
  full_fanout_threshold: 'int',
  full_depth_threshold: 'int',
  small_space_pages: 'int',
  allow_external_query: 'bool',
  external_priority_penalty: 'float',
  projection_max_spaces: 'int',
  projection_page_size: 'int',
};

export function spacesConfigFile(workDir) {
  return path.join(workDir, 'state', 'spaces.json');
}

/** 本库子空间根目录（`.work/spaces/`）。root 空间即工作区根。 */
export function spacesRootDir(workDir) {
  return path.join(workDir, 'spaces');
}

export function spacesScanLockFile(workDir) {
  return path.join(workDir, 'state', 'spaces.scan.lock');
}

export function spacesRepairDir(workDir) {
  return path.join(workDir, 'state', 'spaces-repair');
}

export function fail(message, code, detail = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, detail);
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isInside(parent, child) {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel.split(path.sep)[0] !== '..';
}

export function realpathIfExists(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function toPosix(value) {
  return String(value ?? '').split(path.sep).join('/');
}

/** 工作区相对路径（正斜杠）；目标在工作区外时保留 `..`，便于稳定展示。 */
export function workspaceRelative(workDir, target) {
  return toPosix(path.relative(workDir, target));
}

/** 按路径段做 percent-encode，保留 `/` 与 `..`（受管区块里的链接写法）。 */
export function encodeLinkPath(relativePath) {
  return toPosix(relativePath)
    .split('/')
    .map((segment) => (segment === '..' || segment === '.' ? segment : encodeURIComponent(segment)))
    .join('/');
}

/**
 * 默认配置；`spaces init` 前不得持久化。
 * mode 缺省为 null（未声明），这样 `resolveSpacesMode` 能如实报告 source=default，
 * 而不是把内存兜底的 single 伪装成 spaces.json 里的显式配置。
 */
export function defaultSpacesConfig(mode = null) {
  return { version: SPACES_VERSION, mode, external_roots: [], spaces: {} };
}

/**
 * 读取 `state/spaces.json`。
 * 文件缺失不是错误：返回 `exists:false` 与默认 single 配置，绝不创建文件。
 * JSON 解析失败 / 非对象 / version 不支持 → 抛明确错误码（D10：拒绝 build/scan，不静默回退）。
 * @returns {{exists:boolean, file:string, config:object}}
 */
export function readSpacesConfig(workDir) {
  const file = spacesConfigFile(workDir);
  if (!fs.existsSync(file)) {
    return { exists: false, file, config: defaultSpacesConfig() };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw fail(`空间配置无法解析：${file}（${error.message}）`, 'SPACE_CONFIG_UNREADABLE', { path: file });
  }
  if (!isPlainObject(raw)) {
    throw fail(`空间配置必须是 JSON 对象：${file}`, 'SPACE_CONFIG_INVALID', { path: file });
  }
  if (Number(raw.version) !== SPACES_VERSION) {
    throw fail(`不支持的 spaces.json version：${raw.version}（B1 仅支持 ${SPACES_VERSION}）`, 'SPACE_CONFIG_INVALID', {
      path: file,
      version: raw.version,
    });
  }
  return { exists: true, file, config: raw };
}

/**
 * 归一化配置：不抛属性错误（属性问题交给 validateSpacesConfig 报告），只补齐缺省值。
 * 返回的结构带解析后的绝对路径，供审计/查询/扫描复用。
 */
export function normalizeSpacesConfig(workDir, config) {
  const source = isPlainObject(config) ? config : defaultSpacesConfig('single');
  const rootDir = spacesRootDir(workDir);
  const externalRoots = Array.isArray(source.external_roots)
    ? source.external_roots
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => {
        const raw = item.trim();
        const resolved = path.resolve(workDir, raw);
        return { raw, resolved, real: realpathIfExists(resolved), inside_workspace: isInside(workDir, resolved) };
      })
    : [];
  const spaces = new Map();
  const rawSpaces = isPlainObject(source.spaces) ? source.spaces : {};
  for (const [spaceId, rawEntry] of Object.entries(rawSpaces).sort(([a], [b]) => a.localeCompare(b))) {
    const entry = isPlainObject(rawEntry) ? rawEntry : {};
    const relPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    const kind = typeof entry.kind === 'string' && SPACE_KINDS.includes(entry.kind) ? entry.kind : 'owned';
    const resolved = relPath ? path.resolve(workDir, relPath) : null;
    const real = resolved ? realpathIfExists(resolved) : null;
    spaces.set(spaceId, {
      space_id: spaceId,
      path: relPath,
      resolved_path: resolved,
      real_path: real,
      kind,
      priority: numberOr(entry.priority, kind === 'external' ? DEFAULT_PRIORITIES.external : DEFAULT_PRIORITIES.owned),
      sync_policy: typeof entry.sync_policy === 'string' ? entry.sync_policy.trim() : 'manual',
      enabled: entry.enabled === undefined ? true : Boolean(entry.enabled),
      commit: entry.commit ?? null,
      source_digest: entry.source_digest ?? null,
      degraded: entry.degraded === true,
      degraded_reason: entry.degraded_reason ?? null,
      limits: isPlainObject(entry.limits) ? entry.limits : {},
      raw: entry,
    });
  }
  return {
    exists: true,
    version: Number(source.version ?? SPACES_VERSION),
    mode: typeof source.mode === 'string' && source.mode.trim() ? source.mode.trim() : null,
    external_roots: externalRoots,
    spaces,
    root_dir: rootDir,
  };
}

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * 配置 schema 校验（D2）。返回 `{ok, errors, warnings, spaces, external_roots}`。
 * 每个问题带 `{code, path, message, fix}`，可被 audit 直接合并。
 */
export function validateSpacesConfig(workDir, config) {
  const errors = [];
  const warnings = [];
  const add = (list, code, target, message, fix, severity = 'error') => {
    list.push({ code, path: workspaceRelative(workDir, target), message, fix, severity });
  };
  const rootDir = spacesRootDir(workDir);
  const externalRoots = [];
  const spaces = [];
  const seenReal = new Map();

  if (!isPlainObject(config)) {
    add(errors, 'SPACE_CONFIG_INVALID', spacesConfigFile(workDir), '空间配置必须是 JSON 对象', '重写 .work/state/spaces.json，version=1');
    return { ok: false, errors, warnings, spaces, external_roots: externalRoots };
  }
  if (Number(config.version) !== SPACES_VERSION) {
    add(errors, 'SPACE_CONFIG_INVALID', spacesConfigFile(workDir), `不支持的版本 ${config.version}`, `将 "version" 改为 ${SPACES_VERSION}`);
  }
  if (config.mode !== undefined && config.mode !== null) {
    if (typeof config.mode !== 'string' || !config.mode.trim()) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', spacesConfigFile(workDir), 'mode 必须是非空字符串', `将 "mode" 设为 ${SPACES_MODES.join('|')} 之一`);
    }
  }
  if (config.external_roots !== undefined) {
    if (!Array.isArray(config.external_roots)) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', spacesConfigFile(workDir), 'external_roots 必须是字符串数组', '将 "external_roots" 写成字符串数组，如 ["../shared"]');
    } else {
      for (const item of config.external_roots) {
        if (typeof item !== 'string' || !item.trim()) {
          add(errors, 'SPACE_ATTRIBUTE_INVALID', spacesConfigFile(workDir), 'external_roots 含非字符串或空项', '删除空项或写成相对/绝对路径字符串');
          continue;
        }
        const resolved = path.resolve(workDir, item.trim());
        externalRoots.push({ raw: item.trim(), resolved, real: realpathIfExists(resolved) });
      }
    }
  }
  if (config.spaces !== undefined && !isPlainObject(config.spaces)) {
    add(errors, 'SPACE_ATTRIBUTE_INVALID', spacesConfigFile(workDir), 'spaces 必须是对象映射（space_id → 属性）', '按 D2 schema 写成对象，如 {"thermal": {"path": "spaces/thermal"}}');
  }
  const rawSpaces = isPlainObject(config.spaces) ? config.spaces : {};
  for (const [spaceId, rawEntry] of Object.entries(rawSpaces).sort(([a], [b]) => a.localeCompare(b))) {
    const entry = isPlainObject(rawEntry) ? rawEntry : null;
    const entryPathLabel = path.join(workDir, 'state', 'spaces.json');
    if (!entry) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ${spaceId} 的属性必须是对象`, `将 ${spaceId} 写成 {"path": "spaces/${spaceId}", "kind": "owned"}`);
      continue;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(spaceId)) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ID 非法：${spaceId}`, '空间 ID 使用字母/数字/下划线/连字符，如 thermal、battery-ext');
    }
    if (typeof entry.path !== 'string' || !entry.path.trim()) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ${spaceId} 缺少 path`, `为 ${spaceId} 补 "path"（owned 位于 spaces/${spaceId}，external 相对 external_roots）`);
      continue;
    }
    const kind = entry.kind === undefined ? 'owned' : entry.kind;
    if (typeof kind !== 'string' || !SPACE_KINDS.includes(kind)) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ${spaceId} 的 kind 非法：${JSON.stringify(entry.kind)}`, `将 ${spaceId}.kind 改为 owned 或 external`);
      continue;
    }
    const relPath = entry.path.trim();
    const resolved = path.resolve(workDir, relPath);
    const real = realpathIfExists(resolved);
    const syncPolicy = entry.sync_policy === undefined ? 'manual' : entry.sync_policy;
    if (typeof syncPolicy !== 'string' || !SYNC_POLICIES.includes(syncPolicy)) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ${spaceId} 的 sync_policy 非法：${JSON.stringify(syncPolicy)}`, `将 ${spaceId}.sync_policy 改为 ${SYNC_POLICIES.join('|')}`);
    }
    if (entry.priority !== undefined && !Number.isFinite(Number(entry.priority))) {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ${spaceId} 的 priority 必须是数字`, `将 ${spaceId}.priority 写为整数（根 999 / 子空间 500 / 外部 300）`);
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ${spaceId} 的 enabled 必须是布尔值`, `将 ${spaceId}.enabled 写为 true/false`);
    }
    if (entry.degraded !== undefined && typeof entry.degraded !== 'boolean') {
      add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `空间 ${spaceId} 的 degraded 必须是布尔值`, `将 ${spaceId}.degraded 写为 true/false`);
    }
    if (kind === 'owned') {
      if (isInside(workDir, resolved) === false) {
        add(errors, 'SPACE_PATH_ESCAPE', resolved, `owned 空间 ${spaceId} 位于工作区外：${relPath}`, `将 ${spaceId}.path 改为工作区内 spaces/${spaceId}`);
      } else if (!isInside(rootDir, resolved) || resolved === rootDir) {
        add(errors, 'SPACE_PATH_ESCAPE', resolved, `owned 空间 ${spaceId} 必须位于 spaces/ 内：${relPath}`, `将 ${spaceId}.path 改为 spaces/${spaceId}`);
      } else if (real && !isInside(realpathIfExists(rootDir) ?? rootDir, real)) {
        add(errors, 'SPACE_PATH_ESCAPE', resolved, `owned 空间 ${spaceId} 的真实路径越界：${workspaceRelative(workDir, real)}`, `检查符号链接；${spaceId} 必须落在 spaces/ 内`);
      }
    } else {
      if (externalRoots.length === 0) {
        add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `external 空间 ${spaceId} 未声明 external_roots`, '先在 spaces.json 增加 "external_roots": ["../shared"]');
      } else {
        const anchor = externalRoots.find((root) => isInside(root.resolved, resolved));
        if (!anchor) {
          add(errors, 'SPACE_PATH_ESCAPE', resolved, `external 空间 ${spaceId} 未落在任何 external_roots 内：${relPath}`, `将 ${spaceId}.path 调整到 ${externalRoots.map((root) => root.raw).join(' / ')} 之内，或补充 external_roots`);
        } else if (real && anchor.real && !isInside(anchor.real, real)) {
          add(errors, 'SPACE_PATH_ESCAPE', resolved, `external 空间 ${spaceId} 的真实路径未落在 ${anchor.raw} 内`, '检查符号链接，确保 realpath 仍在 external_roots 内');
        }
        if (isInside(workDir, resolved)) {
          add(errors, 'SPACE_ATTRIBUTE_INVALID', entryPathLabel, `external 空间 ${spaceId} 位于根空间内部（伪只读）`, '外部挂载必须位于工作区之外；本库子空间请使用 kind=owned');
        }
      }
      const commit = typeof entry.commit === 'string' ? entry.commit.trim() : '';
      const digest = typeof entry.source_digest === 'string' ? entry.source_digest.trim() : '';
      if (!commit || !digest) {
        add(errors, 'SPACE_EXTERNAL_UNHEALTHY', entryPathLabel, `external 空间 ${spaceId} 缺少 ${[!commit ? 'commit' : null, !digest ? 'source_digest' : null].filter(Boolean).join(' / ')}`, `运行同步后补 ${spaceId}.commit 与 .source_digest；失败时保留上一可用值并置 degraded=true`);
      }
      if (entry.degraded === true) {
        add(warnings, 'SPACE_EXTERNAL_UNHEALTHY', entryPathLabel, `external 空间 ${spaceId} 处于 degraded 状态：${entry.degraded_reason ?? '未说明原因'}`, '恢复同步成功后置 degraded=false；查询结果会显式标 external_degraded', 'warning');
      }
    }
    const entryReal = real ?? resolved;
    if (seenReal.has(entryReal)) {
      add(errors, 'SPACE_CYCLE_OR_ALIAS', entryPathLabel, `空间 ${spaceId} 与 ${seenReal.get(entryReal)} 指向同一真实路径`, `保留一个空间声明；${spaceId} 是 ${seenReal.get(entryReal)} 的别名或 realpath 回环`);
    } else {
      seenReal.set(entryReal, spaceId);
    }
    spaces.push({
      space_id: spaceId,
      path: relPath,
      resolved_path: resolved,
      real_path: real,
      kind,
      priority: numberOr(entry.priority, kind === 'external' ? DEFAULT_PRIORITIES.external : DEFAULT_PRIORITIES.owned),
      sync_policy: syncPolicy,
      enabled: entry.enabled === undefined ? true : entry.enabled === true,
      commit: entry.commit ?? null,
      source_digest: entry.source_digest ?? null,
      degraded: entry.degraded === true,
      degraded_reason: entry.degraded_reason ?? null,
    });
  }
  return { ok: errors.length === 0, errors, warnings, spaces, external_roots: externalRoots };
}

/**
 * 模式解析（D1）：`state/spaces.json` 的 mode → 策略包同名键 → 缺省 single。
 * `auto` 不是生效值：解析为 single（source 标注 auto_fallback），只供 advise。
 * `aggregated | full` 在 B1 未实现 → 抛 `SPACE_MODE_UNSUPPORTED`。
 */
export function resolveSpacesMode(workDir, options = {}) {
  const config = isPlainObject(options.config) ? options.config : readSpacesConfig(workDir).config;
  let requested = null;
  let source = 'default';
  if (typeof config.mode === 'string' && config.mode.trim()) {
    requested = config.mode.trim();
    source = 'spaces.json';
  } else {
    try {
      const policy = loadActivePolicyConfig(workDir);
      const policyMode = policy?.spaces?.mode;
      if (typeof policyMode === 'string' && policyMode.trim()) {
        requested = policyMode.trim();
        source = 'policy';
      }
    } catch {
      // 策略包不可读时按缺省 single 处理；不静默改配置。
    }
  }
  if (requested === null) {
    return { mode: 'single', requested: null, source: 'default', auto_fallback: false, unsupported: false };
  }
  if (requested === 'auto') {
    // §5.4：auto 只用于 advise 推荐，生效值回落 single。
    return { mode: 'single', requested, source: `${source}:auto`, auto_fallback: true, unsupported: false };
  }
  if (!SPACES_MODES.includes(requested)) {
    throw fail(`spaces.mode=${requested} 非法：仅支持 ${SPACES_MODES.join('|')}（auto 仅供 advise 推荐）`, 'SPACE_MODE_UNSUPPORTED', {
      requested,
      source,
    });
  }
  if (!B1_IMPLEMENTED_MODES.includes(requested)) {
    throw fail(`spaces.mode=${requested} 在 B1 未实现（仅 single|directory）；配置为 aggregated/full 时报 SPACE_MODE_UNSUPPORTED，不假装支持`, 'SPACE_MODE_UNSUPPORTED', {
      requested,
      source,
    });
  }
  return { mode: requested, requested, source, auto_fallback: false, unsupported: false };
}

/** 安全版模式解析：不抛异常，供只读命令/审计把错误当问题输出。 */
export function resolveSpacesModeSafe(workDir, options = {}) {
  try {
    return { ...resolveSpacesMode(workDir, options), ok: true, error: null };
  } catch (error) {
    return {
      ok: false,
      mode: null,
      requested: error.requested ?? null,
      source: error.source ?? null,
      auto_fallback: false,
      unsupported: true,
      error: { code: error.code ?? 'SPACE_MODE_UNSUPPORTED', message: error.message },
    };
  }
}

/** 读取预算：默认 → 策略包 `spaces` 同名旋钮 → 显式 options。非法值回落默认。 */
export function readSpaceBudgets(workDir, options = {}) {
  const budgets = { ...SPACES_BUDGET_DEFAULTS };
  let policySpaces = {};
  try {
    policySpaces = loadActivePolicyConfig(workDir)?.spaces ?? {};
  } catch {
    policySpaces = {};
  }
  const overrides = { ...(isPlainObject(policySpaces) ? policySpaces : {}), ...(options.overrides ?? {}) };
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in BUDGET_KIND)) continue;
    const kind = BUDGET_KIND[key];
    if (kind === 'bool') {
      if (typeof value === 'boolean') budgets[key] = value;
      continue;
    }
    const number = Number(value);
    if (!Number.isFinite(number)) continue;
    if (kind === 'int') budgets[key] = Math.max(0, Math.floor(number));
    else budgets[key] = Math.min(1, Math.max(0, number));
  }
  return budgets;
}

/**
 * 只读结构勘察：已注册空间 + 文件系统里 `spaces/` 下的子空间目录。
 * 用于 `spaces advise/status` 的规模输入，不写任何文件、不建目录。
 */
export function inspectSpacesStructure(workDir, options = {}) {
  const config = isPlainObject(options.config) ? options.config : readSpacesConfig(workDir).config;
  const budgets = options.budgets ?? readSpaceBudgets(workDir, { overrides: options.budgetOverrides });
  const normalized = normalizeSpacesConfig(workDir, config);
  const registered = [...normalized.spaces.values()];
  const fsSpaces = [];
  const spacesRoot = spacesRootDir(workDir);
  const visited = new Set();
  const maxWalk = 64;
  const walk = (dir, depth) => {
    if (fsSpaces.length >= maxWalk || depth > 6) return;
    const real = realpathIfExists(dir);
    if (real && visited.has(real)) return;
    if (real) visited.add(real);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const child = path.join(dir, name);
      const indexFile = path.join(child, 'wiki', 'index.md');
      if (fs.existsSync(indexFile)) {
        fsSpaces.push({ space_id: name, path: child, depth, pages: countSpacePages(child) });
        // 递归查找子空间自己的 spaces/ 目录（B1 最多再记一层，避免无限遍历）。
        if (depth < 2) walk(path.join(child, 'spaces'), depth + 1);
      }
    }
  };
  if (fs.existsSync(spacesRoot)) walk(spacesRoot, 1);

  const byPath = new Map();
  for (const space of fsSpaces) byPath.set(path.resolve(space.path), space);
  const spaces = [];
  for (const space of registered) {
    const found = space.resolved_path ? byPath.get(path.resolve(space.resolved_path)) : null;
    if (found) byPath.delete(path.resolve(space.resolved_path));
    const pages = space.resolved_path && fs.existsSync(space.resolved_path) ? countSpacePages(space.resolved_path) : 0;
    spaces.push({
      space_id: space.space_id,
      path: space.path,
      resolved_path: space.resolved_path,
      kind: space.kind,
      priority: space.priority,
      enabled: space.enabled,
      degraded: space.degraded,
      pages,
      registered: true,
      depth: space.resolved_path ? Math.max(1, path.relative(spacesRoot, space.resolved_path).split(path.sep).filter(Boolean).length) : 1,
    });
  }
  for (const space of byPath.values()) {
    const already = spaces.some((item) => path.resolve(item.resolved_path ?? '') === path.resolve(space.path));
    if (already) continue;
    spaces.push({
      space_id: space.space_id,
      path: workspaceRelative(workDir, space.path),
      resolved_path: space.path,
      kind: 'owned',
      priority: DEFAULT_PRIORITIES.owned,
      enabled: true,
      degraded: false,
      pages: space.pages,
      registered: false,
      depth: space.depth,
    });
  }
  const owned = spaces.filter((space) => space.kind === 'owned');
  const external = spaces.filter((space) => space.kind === 'external');
  const totalPages = countSpacePages(workDir) + owned.reduce((sum, space) => sum + space.pages, 0);
  const maxDepth = spaces.reduce((max, space) => Math.max(max, space.depth ?? 1), spaces.length ? 1 : 0);
  const enabledSpaces = spaces.filter((space) => space.enabled !== false);
  return {
    mode_file: normalized.mode,
    spaces,
    owned_spaces: owned,
    external_mounts: external,
    enabled_spaces: enabledSpaces,
    space_count: spaces.length,
    child_space_count: owned.length,
    external_mount_count: external.length,
    total_pages: totalPages,
    root_pages: countSpacePages(workDir),
    max_depth: maxDepth,
    fanout: owned.length,
    derived_files: 0,
    budgets,
  };
}

/** 统计单个空间的正文页数（排除 index.md / log.md），只读。 */
export function countSpacePages(spaceDir) {
  const wikiDir = path.join(spaceDir, 'wiki');
  if (!fs.existsSync(wikiDir)) return 0;
  try {
    return fs.readdirSync(wikiDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md' && entry.name !== 'log.md')
      .length;
  } catch {
    return 0;
  }
}

/**
 * 模式推荐（D1/§5.4）：只给推荐与理由，绝不写配置、绝不静默切换。
 */
export function adviseSpacesMode(workDir, options = {}) {
  const budgets = options.budgets ?? readSpaceBudgets(workDir);
  const structure = options.structure ?? inspectSpacesStructure(workDir, { ...options, budgets });
  const reasons = [];
  let recommended = 'single';
  if (structure.space_count === 0 && structure.external_mount_count === 0) {
    recommended = 'single';
    reasons.push('没有子空间或外部挂载，单空间路径即可，避免额外维护成本');
  } else if (
    structure.total_pages >= budgets.aggregate_pages_threshold
    || structure.child_space_count >= budgets.aggregate_children_threshold
    || structure.fanout >= budgets.aggregate_children_threshold
  ) {
    recommended = 'aggregated';
    reasons.push(`总页数 ${structure.total_pages} / 直接子空间数 ${structure.child_space_count} 达到聚合阈值（${budgets.aggregate_pages_threshold} 页 或 ${budgets.aggregate_children_threshold} 个）`);
  }
  if (recommended !== 'single' && (
    structure.fanout >= budgets.full_fanout_threshold
    || structure.max_depth >= budgets.full_depth_threshold
    || structure.external_mount_count > 0
  )) {
    recommended = 'full';
    reasons.push(`扇出 ${structure.fanout} / 深度 ${structure.max_depth} / 外部挂载 ${structure.external_mount_count} 命中 full 触发条件`);
  }
  if (structure.space_count > 0 && structure.total_pages > 0 && recommended === 'single') {
    recommended = 'directory';
    reasons.push(`已有 ${structure.child_space_count} 个本库子空间、共 ${structure.total_pages} 页，但未达聚合阈值，推荐 directory（契约 + 只读审计 + 按需递归查询，不落盘视图）`);
  }
  if (recommended === 'directory' && structure.external_mount_count > 0) {
    reasons.push('存在外部挂载：B1 只做只读目录模式，外部空间默认不进入查询');
  }
  if (structure.max_depth > budgets.max_depth) {
    reasons.push(`空间深度 ${structure.max_depth} 超过预算 max_depth=${budgets.max_depth}，建议拆分或提高预算（改预算走策略提案）`);
  }
  return {
    recommended,
    current_mode: options.current_mode ?? (() => {
      try {
        return resolveSpacesMode(workDir, { config: options.config }).mode;
      } catch {
        return null;
      }
    })(),
    reasons,
    inputs: {
      space_count: structure.space_count,
      child_space_count: structure.child_space_count,
      external_mount_count: structure.external_mount_count,
      total_pages: structure.total_pages,
      max_depth: structure.max_depth,
      fanout: structure.fanout,
    },
    budget_thresholds: {
      aggregate_pages_threshold: budgets.aggregate_pages_threshold,
      aggregate_children_threshold: budgets.aggregate_children_threshold,
      full_fanout_threshold: budgets.full_fanout_threshold,
      full_depth_threshold: budgets.full_depth_threshold,
    },
    writes_nothing: true,
  };
}

/**
 * 写 `state/spaces.json`（唯一写盘出口，仅显式 CLI init/register 调用）。
 * 写入前做规范校验；失败抛错，不落半成品。
 */
export function writeSpacesConfig(workDir, config) {
  const validation = validateSpacesConfig(workDir, config);
  if (!validation.ok) {
    throw fail(`空间配置校验失败：${validation.errors.map((item) => item.code).join(', ')}`, 'SPACE_CONFIG_INVALID', {
      problems: validation.errors,
    });
  }
  const target = spacesConfigFile(workDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeJson(target, config);
  return { file: target, config };
}
