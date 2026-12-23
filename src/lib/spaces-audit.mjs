/**
 * v1.0 阶段 B1：空间契约审计（`spaces audit/verify/repair` 的只读内核）。
 *
 * 契约载体：`wiki/index.md` 的 `<!-- spaces:begin -->…<!-- spaces:end -->` 受管区块（§3.2）。
 * 审计原则（§7.1、design D3）：
 * - **只读**：本模块不写任何文件；修复候选只由 generateSpacesRepair 生成并显式落 `state/spaces-repair/`；
 * - **确定性**：问题按 `path → code → message` 排序，双向比对文件系统真相与契约；
 * - 每个问题带 `code`、`path`、`message`、`fix`（可直接粘贴的修复行）。
 *
 * B1 错误码：SPACE_BARE_INDEX / SPACE_INVALID_ENTRY / SPACE_PATH_ESCAPE / SPACE_DUPLICATE_ENTRY /
 * SPACE_STALE_ENTRY / SPACE_MISSING_ENTRY / SPACE_CROSS_BOUNDARY / SPACE_UNREGISTERED_MOUNT /
 * SPACE_ATTRIBUTE_INVALID / SPACE_CYCLE_OR_ALIAS / SPACE_EXTERNAL_UNHEALTHY / SPACE_UNREADABLE /
 * SPACE_TOO_SMALL（另有 SPACE_FILE_OVER_CAP 仅校验 index.md/log.md 两个上限，其余留给 C）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from './state.mjs';
import {
  SPACES_BEGIN,
  SPACES_END,
  SPACES_HEADING,
  extractSpacesBlock,
} from './store.mjs';
import {
  SPACES_BUDGET_DEFAULTS,
  countSpacePages,
  encodeLinkPath,
  readSpaceBudgets,
  readSpacesConfig,
  resolveSpacesModeSafe,
  spacesConfigFile,
  spacesRepairDir,
  spacesRootDir,
  toPosix,
  validateSpacesConfig,
  realpathIfExists,
  isInside,
  workspaceRelative,
  normalizeSpacesConfig,
} from './spaces-config.mjs';

export const SPACE_PROBLEM_CODES = Object.freeze({
  SPACE_BARE_INDEX: '空间有 wiki/index.md 但缺受管「## 子知识库」区块',
  SPACE_INVALID_ENTRY: '条目语法非法、区块标记异常或出现非条目行',
  SPACE_PATH_ESCAPE: '条目越界（绝对路径、原始 #、owned 含 ..、external 未落 external_roots）',
  SPACE_DUPLICATE_ENTRY: '同一子空间在区块内重复列出',
  SPACE_STALE_ENTRY: '条目指向不存在或已不是空间的目标',
  SPACE_MISSING_ENTRY: '存在直接子空间但区块未列出',
  SPACE_CROSS_BOUNDARY: '条目穿过另一空间边界（指向别家内部页面或非直接子空间）',
  SPACE_UNREGISTERED_MOUNT: '外部挂载未在 state/spaces.json 声明',
  SPACE_ATTRIBUTE_INVALID: 'kind 与路径不一致、未知 sync_policy 等属性非法',
  SPACE_CYCLE_OR_ALIAS: 'realpath 回环或空间别名重复',
  SPACE_EXTERNAL_UNHEALTHY: '外部空间目标缺失、不可读或未锁定 commit',
  SPACE_UNREADABLE: '非 UTF-8、无权限、坏 symlink',
  SPACE_TOO_SMALL: '空间页数低于阈值且无外部来源/独立审核理由（警告，不阻断）',
  SPACE_FILE_OVER_CAP: '超过容量上限（index.md 5000 B、log.md 100000 B）',
  SPACE_MODE_UNSUPPORTED: 'spaces.mode 为 B1 未实现或非法的值',
  SPACE_CONFIG_INVALID: 'spaces.json schema 非法',
  SPACE_CONFIG_UNREADABLE: 'spaces.json JSON 解析失败',
});

/** B1 只校验 index.md / log.md 两个容量上限（§7.1，其余留给 C）。 */
const FILE_CAPS = Object.freeze({ index: 5000, log: 100000 });

const ENTRY_RE = /^\s*-\s*\[([^\]]*)\]\(([^)]*)\)\s*(.*)$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function relLabel(workDir, target) {
  return toPosix(path.relative(workDir, target));
}

function readUtf8File(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    return { ok: false, reason: `文件不可访问：${error.code ?? error.message}`, stat: null, text: null };
  }
  if (!stat.isFile()) return { ok: false, reason: '目标不是普通文件', stat, text: null };
  try {
    const buffer = fs.readFileSync(file);
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    if (text.includes('\uFFFD')) return { ok: false, reason: '文件不是合法 UTF-8（含替换字符）', stat, text: null };
    return { ok: true, reason: null, stat, text };
  } catch (error) {
    return { ok: false, reason: `文件不可读：${error.code ?? error.message}`, stat, text: null };
  }
}

function problem(code, targetPath, message, fix, severity = 'error') {
  return { code, path: String(targetPath ?? ''), message, fix: String(fix ?? ''), severity };
}

function dedupeProblems(problems) {
  const seen = new Set();
  const result = [];
  for (const item of problems) {
    const key = `${item.severity}|${item.code}|${item.path}|${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  const severityRank = { error: 0, warning: 1 };
  result.sort((a, b) => (
    (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9)
    || a.path.localeCompare(b.path)
    || a.code.localeCompare(b.code)
    || a.message.localeCompare(b.message)
  ));
  return result;
}

function suggestionLine(label, targetPathFromWorkDir, description) {
  const link = encodeLinkPath(targetPathFromWorkDir);
  return `- [${label}/](${link}) — ${description}`;
}

function renderBlock(lines) {
  const body = lines.length ? lines : ['（暂无子库）'];
  return [SPACES_BEGIN, SPACES_HEADING, '', ...body, SPACES_END].join('\n');
}

function parseBlockEntries(block) {
  const entries = [];
  const strayLines = [];
  const lines = String(block ?? '').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === SPACES_BEGIN || trimmed === SPACES_END) continue;
    if (trimmed === SPACES_HEADING) continue;
    if (trimmed === '（暂无子库）') continue;
    if (/^#{1,6}\s/.test(trimmed)) {
      strayLines.push({ line, reason: '区块内出现额外标题' });
      continue;
    }
    const match = line.match(ENTRY_RE);
    if (!match) {
      strayLines.push({ line, reason: '区块内出现非条目行' });
      continue;
    }
    const tail = String(match[3] ?? '').replace(/^\s*[—–-]\s*/, '').trim();
    entries.push({ raw: line.trim(), label: match[1].trim(), target: match[2].trim(), description: tail });
  }
  return { entries, strayLines };
}

function hasSources(spaceDir) {
  const wikiDir = path.join(spaceDir, 'wiki');
  if (!fs.existsSync(wikiDir)) return false;
  let names = [];
  try {
    names = fs.readdirSync(wikiDir).filter((name) => name.endsWith('.md') && name !== 'index.md' && name !== 'log.md');
  } catch {
    return false;
  }
  for (const name of names) {
    try {
      const text = fs.readFileSync(path.join(wikiDir, name), 'utf8');
      if (/^\s*sources:/m.test(text) && /doc_id:/.test(text)) return true;
    } catch {
      // 读取失败留给 UNREADABLE 报，不在此处吞掉来源判定。
    }
  }
  return false;
}

/**
 * 计算某个空间节点的直接子空间（文件系统真相 + 注册表声明）。
 * - nodeDir 为 root 时，子空间目录是 `<workspace>/spaces/<id>`；
 * - nodeDir 为子空间时，是 `<spaceDir>/spaces/<id>`；
 * - 外部挂载只作为 root 的直接子空间出现（B1 不实现嵌套外部锚点）。
 */
function expectedChildren(workDir, nodeDir, normalized, depth) {
  const children = [];
  const spacesDir = path.join(nodeDir, 'spaces');
  const byResolved = new Map();
  const push = (child) => {
    const key = path.resolve(child.space_dir);
    if (byResolved.has(key)) {
      const existing = byResolved.get(key);
      if (child.registered && !existing.registered) Object.assign(existing, child);
      return;
    }
    byResolved.set(key, child);
    children.push(child);
  };
  if (fs.existsSync(spacesDir)) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(spacesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      dirs = [];
    }
    for (const name of dirs) {
      const childDir = path.join(spacesDir, name);
      const indexFile = path.join(childDir, 'wiki', 'index.md');
      if (!fs.existsSync(indexFile)) continue;
      push({
        space_id: name,
        space_dir: childDir,
        index_file: indexFile,
        kind: 'owned',
        registered: false,
        depth: depth + 1,
      });
    }
  }
  for (const space of [...normalized.spaces.values()]) {
    if (!space.resolved_path) continue;
    if (space.kind === 'owned') {
      if (!isInside(spacesDir, space.resolved_path)) continue;
      const rel = path.relative(spacesDir, space.resolved_path);
      if (!rel || rel.split(path.sep).filter(Boolean).length !== 1) continue;
      const indexFile = path.join(space.resolved_path, 'wiki', 'index.md');
      if (!fs.existsSync(indexFile)) continue;
      push({
        space_id: space.space_id,
        space_dir: space.resolved_path,
        index_file: indexFile,
        kind: 'owned',
        registered: true,
        priority: space.priority,
        enabled: space.enabled,
        depth: depth + 1,
      });
    } else if (depth === 0 && nodeDir === workDir) {
      const indexFile = path.join(space.resolved_path, 'wiki', 'index.md');
      if (!fs.existsSync(indexFile)) continue;
      push({
        space_id: space.space_id,
        space_dir: space.resolved_path,
        index_file: indexFile,
        kind: 'external',
        registered: true,
        priority: space.priority,
        enabled: space.enabled,
        degraded: space.degraded,
        commit: space.commit,
        source_digest: space.source_digest,
        depth: depth + 1,
      });
    }
  }
  return children.sort((a, b) => a.space_id.localeCompare(b.space_id));
}

function matchChild(children, spaceDir, real) {
  const resolved = path.resolve(spaceDir);
  for (const child of children) {
    if (path.resolve(child.space_dir) === resolved) return child;
    const childReal = realpathIfExists(child.space_dir);
    if (real && childReal && path.resolve(real) === path.resolve(childReal)) return child;
  }
  return null;
}

/**
 * 校验单条契约条目；返回 {problem, entry}，entry 仅在条目可用于双向比对时给出。
 * 规则见 §3.2：目标必须是子空间 wiki/index.md、相对路径、percent-encode，拒绝绝对路径、scheme、原始 #。
 */
function validateEntry(ctx, node, rawEntry, duplicateTracker) {
  const { workDir, normalized, externalRoots } = ctx;
  const seenEntries = duplicateTracker;
  const indexLabel = relLabel(workDir, node.index_file);
  const failWith = (code, message, fix) => {
    const item = problem(code, indexLabel, `${message}（第 ${node.lineWhere(rawEntry)} 条：${rawEntry.raw}）`, fix);
    ctx.problems.push(item);
    return null;
  };
  const rawTarget = rawEntry.target;
  if (!rawEntry.label) return failWith('SPACE_INVALID_ENTRY', '条目缺少链接文本', '- [空间名/](spaces/<id>/wiki/index.md) — 简要描述');
  if (!rawTarget) return failWith('SPACE_INVALID_ENTRY', '条目缺少链接目标', '- [空间名/](spaces/<id>/wiki/index.md) — 简要描述');
  if (rawTarget.includes('#')) return failWith('SPACE_INVALID_ENTRY', '链接目标含原始 #（会截断路径），必须 percent-encode', suggestionFix(rawTarget));
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)) return failWith('SPACE_INVALID_ENTRY', `链接目标含 URL scheme：${rawTarget}`, suggestionFix(rawTarget, '使用相对路径'));
  if (path.isAbsolute(rawTarget) || rawTarget.startsWith('\\\\') || rawTarget.startsWith('//')) {
    return failWith('SPACE_INVALID_ENTRY', `链接目标是绝对路径：${rawTarget}`, suggestionFix(rawTarget, '改为相对 spaces/ 或 external_roots 的相对路径'));
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    return failWith('SPACE_INVALID_ENTRY', `链接目标 percent-encode 非法：${rawTarget}`, suggestionFix(rawTarget, '按路径段重新 percent-encode'));
  }
  if (!decoded.trim()) return failWith('SPACE_INVALID_ENTRY', '链接目标为空', suggestionFix(rawTarget));
  const resolved = path.resolve(workDir, decoded);
  if (path.basename(resolved) !== 'index.md' || path.basename(path.dirname(resolved)) !== 'wiki') {
    return failWith('SPACE_INVALID_ENTRY', `目标必须是子空间的 wiki/index.md：${rawTarget}`, suggestionFix(rawTarget, '指向子空间 wiki/index.md'));
  }
  const spaceDir = path.dirname(path.dirname(resolved));
  if (path.resolve(spaceDir) === path.resolve(node.space_dir)) {
    return failWith('SPACE_INVALID_ENTRY', '条目不能把当前空间自身列为子空间', suggestionFix(rawTarget));
  }
  const real = realpathIfExists(resolved);
  const externalCandidate = !isInside(workDir, resolved);
  const localSpacesRoot = spacesRootDir(workDir);

  if (externalCandidate) {
    const anchor = externalRoots.find((root) => isInside(root.resolved, resolved));
    if (!anchor) {
      return failWith('SPACE_PATH_ESCAPE', `外部链接未落在已声明 external_roots 内：${rawTarget}`, '在 spaces.json 增加 "external_roots" 并调整链接，或删除该条目');
    }
    if (real && anchor.real && !isInside(anchor.real, real)) {
      return failWith('SPACE_PATH_ESCAPE', `外部链接 realpath 越出 ${anchor.raw}：${rawTarget}`, '检查符号链接，确保 realpath 仍在 external_roots 内');
    }
    if (node.depth !== 0) {
      return failWith('SPACE_CROSS_BOUNDARY', '子空间契约不得挂载另一个空间的内部目录；外部挂载只允许出现在根空间契约里', '在根 wiki/index.md 维护外部挂载条目');
    }
    const registered = [...normalized.spaces.values()].find((space) => (
      space.kind === 'external'
      && space.resolved_path
      && (path.resolve(space.resolved_path) === path.resolve(spaceDir)
        || (real && space.real_path && path.resolve(real) === path.resolve(space.real_path)))
    ));
    if (!registered) {
      ctx.problems.push(problem(
        'SPACE_UNREGISTERED_MOUNT',
        indexLabel,
        `外部挂载 ${relLabel(workDir, spaceDir)} 未在 state/spaces.json 声明（第 ${node.lineWhere(rawEntry)} 条）`,
        '在 spaces.json 增加该 external 空间声明：path / kind=external / priority / sync_policy / commit / source_digest',
      ));
    }
  } else if (path.resolve(spaceDir).startsWith(`${path.resolve(localSpacesRoot)}${path.sep}`) === false) {
    return failWith('SPACE_CROSS_BOUNDARY', `本库子空间必须位于 spaces/ 内：${rawTarget}`, 'owned 子空间放在 spaces/<id>/，不要指向工作区别处');
  } else if (decoded.split(/[\\/]/).includes('..')) {
    return failWith('SPACE_PATH_ESCAPE', `owned 子空间链接不得含 ..：${rawTarget}`, suggestionFix(rawTarget, '改为 spaces/<id>/wiki/index.md'));
  }

  const child = matchChild(node.expected, spaceDir, real);
  const stat = fs.existsSync(resolved) ? fs.statSync(resolved) : null;
  if (!stat || !stat.isFile()) {
    if (externalCandidate) {
      ctx.problems.push(problem(
        'SPACE_EXTERNAL_UNHEALTHY',
        indexLabel,
        `外部空间目标缺失或不可读：${relLabel(workDir, resolved)}（第 ${node.lineWhere(rawEntry)} 条）`,
        '运行外部同步并修复挂载，或删除该条目；缺 commit/source_digest 时记录 degraded=true',
      ));
    } else {
      ctx.problems.push(problem(
        'SPACE_STALE_ENTRY',
        indexLabel,
        `条目目标不存在或已不是空间：${relLabel(workDir, resolved)}（第 ${node.lineWhere(rawEntry)} 条）`,
        '删除该行；若目录仍然存在，确认其 wiki/index.md 已生成',
      ));
    }
    return null;
  }
  if (!child) {
    const directDepth = path.relative(path.join(node.space_dir, 'spaces'), spaceDir);
    const isDirect = !path.isAbsolute(directDepth) && directDepth.split(path.sep).filter(Boolean).length === 1;
    if (!isDirect) {
      return failWith(
        'SPACE_CROSS_BOUNDARY',
        `条目不是直接子空间（层级过深）：${rawTarget}`,
        '只列直接子空间；深层空间由它自己的契约列出',
      );
    }
    return failWith('SPACE_CROSS_BOUNDARY', `条目穿过另一空间边界：${rawTarget}`, suggestionFix(rawTarget, '改为直接子空间的 wiki/index.md'));
  }
  const identity = real ? `real:${real}` : `abs:${path.resolve(spaceDir)}`;
  if (seenEntries.has(identity)) {
    const first = seenEntries.get(identity);
    ctx.problems.push(problem(
      'SPACE_DUPLICATE_ENTRY',
      indexLabel,
      `子空间 ${child.space_id} 重复列出（第 ${node.lineWhere(rawEntry)} 条，首条在第 ${first} 条）`,
      `删除该行，保留第 ${first} 条`,
    ));
    return null;
  }
  seenEntries.set(identity, node.lineWhere(rawEntry));
  return {
    raw: rawEntry.raw,
    label: rawEntry.label,
    target: rawEntry.target,
    description: rawEntry.description,
    space_id: child.space_id,
    space_dir: child.space_dir,
    resolved,
    external: externalCandidate,
    registered: child.registered,
    suggested_line: suggestionLine(child.space_id, relLabel(workDir, resolved), externalCandidate ? '只读外部挂载' : `子空间 ${child.space_id}`),
  };
}

function suggestionFix(rawTarget, hint = 'rewrite') {
  if (hint === '使用相对路径' || hint === '按路径段重新 percent-encode' || hint === '改为相对 spaces/ 或 external_roots 的相对路径') {
    return `- [空间名/](spaces/<id>/wiki/index.md) — 相对路径、percent-encode（${hint}）`;
  }
  return `- [空间名/](spaces/<id>/wiki/index.md) — 修正为相对子空间 index.md 链接（原: ${rawTarget}）`;
}

/** 审计单个空间节点（index.md 契约 + 直接子空间双向比对），并递归 owned 子空间。 */
function auditNode(ctx, nodeDir, options) {
  const { workDir, normalized, mode, budgets } = ctx;
  const depth = options.depth ?? 0;
  const nodeReal = realpathIfExists(nodeDir) ?? path.resolve(nodeDir);
  if (ctx.visited.has(nodeReal)) {
    if (depth > 0) {
      ctx.problems.push(problem(
        'SPACE_CYCLE_OR_ALIAS',
        relLabel(workDir, path.join(nodeDir, 'wiki', 'index.md')),
        `空间 realpath 回环/别名：${relLabel(workDir, nodeDir)} 已在本次遍历中访问过`,
        '检查符号链接与注册表 path，确保每个空间只出现一次',
      ));
    }
    return null;
  }
  ctx.visited.add(nodeReal);
  const indexFile = path.join(nodeDir, 'wiki', 'index.md');
  const node = {
    space_id: depth === 0 ? (options.space_id ?? 'root') : options.space_id,
    depth,
    kind: options.kind ?? 'owned',
    space_dir: nodeDir,
    index_file: indexFile,
    block: null,
    block_valid: false,
    has_heading: false,
    heading_outside_block: false,
    text: null,
    entries: [],
    expected: [],
    children: [],
    pages: countSpacePages(nodeDir),
    problems: [],
    lineWhere: () => 0,
  };
  const expected = expectedChildren(workDir, nodeDir, normalized, depth);
  node.expected = expected.map((child) => ({
    space_id: child.space_id,
    kind: child.kind,
    space_dir: child.space_dir,
    wiki_index: child.index_file,
    registered: child.registered,
    degraded: child.degraded === true,
  }));

  if (!fs.existsSync(indexFile)) {
    if (depth === 0) {
      ctx.problems.push(problem('SPACE_UNREADABLE', relLabel(workDir, indexFile), '根空间缺少 wiki/index.md，契约载体不存在', '运行 npm run reset 或重建 wiki/index.md'));
      node.problems.push('SPACE_UNREADABLE');
    }
    ctx.nodes.push(node);
    return node;
  }
  const read = readUtf8File(indexFile);
  if (!read.ok) {
    ctx.problems.push(problem('SPACE_UNREADABLE', relLabel(workDir, indexFile), `空间入口不可读：${read.reason}`, '修复编码/权限/符号链接后重试审计'));
    node.problems.push('SPACE_UNREADABLE');
    ctx.nodes.push(node);
    return node;
  }
  node.text = read.text;
  if (read.stat.size > FILE_CAPS.index) {
    ctx.problems.push(problem(
      'SPACE_FILE_OVER_CAP',
      relLabel(workDir, indexFile),
      `index.md 超过容量上限 ${FILE_CAPS.index} B（当前 ${read.stat.size} B）`,
      '蒸馏或拆分子空间；审计不自动截断、不抬高上限',
    ));
    node.problems.push('SPACE_FILE_OVER_CAP');
  }
  const logFile = path.join(nodeDir, 'wiki', 'log.md');
  if (fs.existsSync(logFile)) {
    try {
      const size = fs.statSync(logFile).size;
      if (size > FILE_CAPS.log) {
        ctx.problems.push(problem(
          'SPACE_FILE_OVER_CAP',
          relLabel(workDir, logFile),
          `log.md 超过容量上限 ${FILE_CAPS.log} B（当前 ${size} B）`,
          '归档/轮转日志；审计不自动截断、不抬高上限',
        ));
        node.problems.push('SPACE_FILE_OVER_CAP');
      }
    } catch {
      ctx.problems.push(problem('SPACE_UNREADABLE', relLabel(workDir, logFile), 'log.md 不可读', '检查权限或符号链接'));
      node.problems.push('SPACE_UNREADABLE');
    }
  }

  const extracted = extractSpacesBlock(read.text);
  node.has_heading = read.text.includes(SPACES_HEADING);
  const currentNodeLabel = relLabel(workDir, indexFile);
  if (extracted.found && !extracted.valid) {
    ctx.problems.push(problem(
      'SPACE_INVALID_ENTRY',
      currentNodeLabel,
      `受管区块标记异常：${extracted.issues.join('；') || 'begin/end 不匹配'}`,
      `确保 ${SPACES_BEGIN} 与 ${SPACES_END} 各出现一次且顺序正确；生成器已保留原文，不会静默删除`,
    ));
    node.problems.push('SPACE_INVALID_ENTRY');
  }
  if (!extracted.found) {
    const needsBlock = depth > 0 ? true : (mode !== 'single' || expected.length > 0);
    if (needsBlock) {
      const fixLines = expected.length
        ? expected.map((child) => suggestionLine(child.space_id, relLabel(workDir, child.index_file), child.kind === 'external' ? '只读外部挂载' : `子空间 ${child.space_id}`))
        : [`${SPACES_HEADING}`];
      const fix = fixLines.length
        ? `${SPACES_BEGIN}\n${SPACES_HEADING}\n\n${fixLines.join('\n')}\n${SPACES_END}`
        : `在 wiki/index.md 末尾补：\n${SPACES_BEGIN}\n${SPACES_HEADING}\n\n（暂无子库）\n${SPACES_END}`;
      ctx.problems.push(problem('SPACE_BARE_INDEX', currentNodeLabel, '空间有 wiki/index.md 但缺受管「## 子知识库」区块', fix));
      node.problems.push('SPACE_BARE_INDEX');
    }
  } else {
    node.block_valid = extracted.valid;
    node.block = extracted.block ?? extracted.raw;
    if (extracted.valid) {
      if (!String(extracted.block).includes(SPACES_HEADING)) {
        ctx.problems.push(problem('SPACE_BARE_INDEX', currentNodeLabel, '受管区块存在但缺少「## 子知识库」标题', renderBlock([])));
        node.problems.push('SPACE_BARE_INDEX');
      }
      const parsed = parseBlockEntries(extracted.block);
      node.lineWhere = (rawEntry) => {
        const index = String(extracted.block).split('\n')
          .findIndex((line) => line.trim() === String(rawEntry.raw ?? '').trim());
        return index >= 0 ? index + 1 : 0;
      };
      for (const stray of parsed.strayLines) {
        if (stray.reason === '区块内出现额外标题' && stray.line.trim() === SPACES_HEADING) continue;
        ctx.problems.push(problem('SPACE_INVALID_ENTRY', currentNodeLabel, `${stray.reason}：${stray.line.trim()}`, '受管区块只允许「## 子知识库」标题与 `- [名称/](目标) — 描述` 条目'));
        node.problems.push('SPACE_INVALID_ENTRY');
      }
      const seenEntries = new Map();
      const validEntries = [];
      for (const rawEntry of parsed.entries) {
        const entry = validateEntry(ctx, node, rawEntry, seenEntries);
        if (entry) {
          validEntries.push(entry);
          node.entries.push(entry);
        } else {
          node.problems.push(ctx.problems.at(-1)?.code ?? 'SPACE_INVALID_ENTRY');
        }
      }
      node.valid_entries = validEntries;
    }
  }
  if (!node.valid_entries) node.valid_entries = [];

  // 双向比对：文件系统/注册表里有、契约没列 → SPACE_MISSING_ENTRY。
  const covered = new Set(node.valid_entries.map((entry) => path.resolve(entry.space_dir)));
  for (const child of expected) {
    const childResolved = path.resolve(child.space_dir);
    if (covered.has(childResolved)) continue;
    // 同名条目却解析到别名路径的情况已由 CYCLE_OR_ALIAS/DUPLICATE 覆盖，这里只报缺条目。
    const link = relLabel(workDir, child.index_file);
    const description = child.kind === 'external' ? '只读外部挂载' : `子空间 ${child.space_id}`;
    ctx.problems.push(problem(
      'SPACE_MISSING_ENTRY',
      currentNodeLabel,
      `存在直接${child.kind === 'external' ? '外部挂载' : '子空间'} ${child.space_id} 但未在区块列出`,
      suggestionLine(child.space_id, link, description),
    ));
    node.problems.push('SPACE_MISSING_ENTRY');
  }

  // 空子库/过小空间警告（§5.4 SPACE_TOO_SMALL）。
  if (depth > 0 && node.kind !== 'external') {
    if (node.pages > 0 && node.pages < budgets.small_space_pages && !hasSources(nodeDir)) {
      ctx.problems.push(problem(
        'SPACE_TOO_SMALL',
        currentNodeLabel,
        `空间 ${node.space_id} 仅 ${node.pages} 页（< small_space_pages=${budgets.small_space_pages}）且无外部来源/独立审核理由`,
        '建议合并回父空间或补充来源；合走修复候选与回滚，不阻断',
        'warning',
      ));
      node.problems.push('SPACE_TOO_SMALL');
    } else if (node.pages === 0) {
      ctx.problems.push(problem(
        'SPACE_TOO_SMALL',
        currentNodeLabel,
        `空间 ${node.space_id} 没有正文页（仅入口），尚未完成建库`,
        '先导入资料并跑 ingest，或暂时从父空间契约移除该子空间',
        'warning',
      ));
      node.problems.push('SPACE_TOO_SMALL');
    }
  }

  ctx.nodes.push(node);
  // 递归审计 owned 直接子空间；外部空间默认不遍历（§7.1 可信边界）。
  const maxDepth = options.maxDepth ?? Math.min(3, Math.max(1, budgets.max_depth));
  for (const child of expected) {
    if (child.kind === 'external') continue;
    if (depth + 1 > maxDepth) {
      ctx.truncated_nodes = true;
      continue;
    }
    const childNode = auditNode(ctx, child.space_dir, {
      ...options,
      depth: depth + 1,
      space_id: child.space_id,
      kind: child.kind,
    });
    if (childNode) node.children.push(child.space_id);
  }
  return node;
}

function lineContext(rawEntry) {
  // 仅用于展示第几条，node.lineWhere 在构建节点时补齐；缺失时退化为原文匹配。
  return rawEntry;
}

/**
 * 主审计入口：只读、确定性、双向比对。
 * @returns {{ok:boolean, exit_code:number, mode:string|null, mode_requested:string|null,
 *   mode_source:string|null, problems:object[], counts:object, nodes:object[], spaces:object[],
 *   zero_write:true, generated_at:string, truncated:boolean}}
 */
export function buildSpacesAudit(workDir, options = {}) {
  const generatedAt = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const budgets = options.budgets ?? readSpaceBudgets(workDir, { overrides: options.budgetOverrides });
  const problems = [];
  let config = null;
  let configExists = false;
  let configError = null;
  try {
    const loaded = readSpacesConfig(workDir);
    config = loaded.config;
    configExists = loaded.exists;
  } catch (error) {
    configError = { code: error.code ?? 'SPACE_CONFIG_INVALID', message: error.message };
    config = { version: 1, spaces: {}, external_roots: [] };
    problems.push(problem(configError.code, relLabel(workDir, spacesConfigFile(workDir)), configError.message, '修复或删除 state/spaces.json（B1 配置坏掉时拒绝 build/scan，不静默回退）'));
  }
  const normalized = normalizeSpacesConfig(workDir, config);
  const modeResult = resolveSpacesModeSafe(workDir, { config });
  if (!modeResult.ok) {
    problems.push(problem('SPACE_MODE_UNSUPPORTED', relLabel(workDir, spacesConfigFile(workDir)), modeResult.error.message, '将 "mode" 改为 single 或 directory；aggregated/full 在 B1 未实现'));
  }
  const mode = modeResult.mode ?? 'single';
  const externalRoots = normalized.external_roots;

  if (!configError) {
    const validation = validateSpacesConfig(workDir, config);
    for (const item of [...validation.errors, ...validation.warnings]) problems.push(item);
    // 外部挂载健康度：路径缺失/不可读（commit/source_digest 缺项已由 schema 校验报告）。
    for (const space of [...normalized.spaces.values()]) {
      if (space.kind !== 'external') continue;
      const target = space.resolved_path;
      if (!target || !fs.existsSync(target)) {
        problems.push(problem(
          'SPACE_EXTERNAL_UNHEALTHY',
          relLabel(workDir, target ?? spacesConfigFile(workDir)),
          `外部空间 ${space.space_id} 目标目录不存在：${space.path || '(空)'}`,
          '修复挂载或运行同步；不可用时把该空间 degraded=true 并从父契约移除链接',
        ));
        continue;
      }
      const indexFile = path.join(target, 'wiki', 'index.md');
      const read = readUtf8File(indexFile);
      if (!read.ok) {
        problems.push(problem(
          'SPACE_EXTERNAL_UNHEALTHY',
          relLabel(workDir, indexFile),
          `外部空间 ${space.space_id} 入口不可读：${read.reason}`,
          '检查挂载权限/编码；外部空间只读，不写入',
        ));
      }
    }
  }

  const ctx = {
    workDir,
    normalized,
    mode,
    budgets,
    externalRoots,
    problems,
    nodes: [],
    visited: new Set(),
    truncated_nodes: false,
  };

  // 给每个节点补 lineWhere（用于问题定位）。
  const rootNode = auditNode(ctx, workDir, { depth: 0, space_id: 'root', kind: 'owned', maxDepth: options.maxDepth });
  void rootNode;

  const nodes = [...ctx.nodes].sort((a, b) => (
    a.depth - b.depth
    || a.space_id.localeCompare(b.space_id)
  ));
  const finalProblems = dedupeProblems(problems);
  const counts = {};
  for (const item of finalProblems) counts[item.code] = (counts[item.code] ?? 0) + 1;
  const errorCount = finalProblems.filter((item) => item.severity === 'error').length;
  const warningCount = finalProblems.filter((item) => item.severity === 'warning').length;
  const spaces = nodes.map((node) => ({
    space_id: node.space_id,
    depth: node.depth,
    kind: node.kind,
    path: relLabel(workDir, node.space_dir),
    wiki_index: relLabel(workDir, node.index_file),
    pages: node.pages,
    entries: (node.valid_entries ?? []).map((entry) => entry.space_id),
    expected_children: node.expected.map((child) => child.space_id),
    problems: [...new Set(node.problems)].sort((a, b) => a.localeCompare(b)),
  }));
  return {
    ok: errorCount === 0,
    exit_code: errorCount === 0 ? 0 : 1,
    mode,
    mode_requested: modeResult.requested ?? null,
    mode_source: modeResult.source ?? null,
    mode_error: modeResult.error ?? null,
    config_exists: configExists,
    config_file: relLabel(workDir, spacesConfigFile(workDir)),
    budgets,
    problems: finalProblems,
    counts,
    errors: errorCount,
    warnings: warningCount,
    nodes,
    spaces,
    truncated: ctx.truncated_nodes,
    zero_write: true,
    generated_at: generatedAt,
  };
}

/** verify：只保留阻断性问题（error），用于 `spaces verify` 的布尔判定。 */
export function verifySpacesStructure(workDir, options = {}) {
  const audit = buildSpacesAudit(workDir, options);
  const blocking = audit.problems.filter((item) => item.severity === 'error');
  return {
    ok: blocking.length === 0,
    exit_code: blocking.length === 0 ? 0 : 1,
    mode: audit.mode,
    mode_requested: audit.mode_requested,
    mode_source: audit.mode_source,
    problems: blocking,
    warnings: audit.problems.filter((item) => item.severity === 'warning'),
    counts: audit.counts,
    checked_spaces: audit.spaces.length,
    generated_at: audit.generated_at,
    zero_write: true,
  };
}

/**
 * 生成受管区块修复候选（不直接写 wiki/index.md）。
 * 返回候选数据（old_block/new_block/added/removed + 应用指引），
 * 显式落盘时写到 `state/spaces-repair/<candidate_id>.json`，供后续接入白名单门禁/批次/回滚。
 */
export function generateSpacesRepair(workDir, options = {}) {
  const audit = buildSpacesAudit(workDir, options);
  const dryRun = options.dryRun === true;
  const now = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const candidates = [];
  for (const node of audit.nodes) {
    if (node.kind === 'external') continue;
    if (!fs.existsSync(node.index_file)) continue;
    const expectedLines = node.expected
      .filter((child) => fs.existsSync(child.wiki_index))
      .sort((a, b) => a.space_id.localeCompare(b.space_id))
      .map((child) => {
        const existing = node.valid_entries.find((entry) => path.resolve(entry.space_dir) === path.resolve(child.space_dir));
        if (existing) {
          // 保留既有行（含描述），避免修复候选引入语义改写。
          return existing.raw;
        }
        const link = relLabel(workDir, child.wiki_index);
        return suggestionLine(child.space_id, link, child.kind === 'external' ? '只读外部挂载' : `子空间 ${child.space_id}`);
      });
    const newBlock = renderBlock(expectedLines);
    const needsBlock = node.depth > 0 ? true : (audit.mode !== 'single' || expectedLines.length > 0 || node.block !== null);
    if (!node.block && !needsBlock) continue;
    if (node.block_valid && node.has_heading && node.block === newBlock) continue;
    const oldBlock = node.block ?? null;
    const candidateId = `spcand-${crypto.createHash('sha256')
      .update(['spaces-contract', node.space_id, node.depth, oldBlock ?? '', newBlock].join('|'))
      .digest('hex')
      .slice(0, 12)}`;
    const oldText = node.text ?? '';
    const oldBlockPresent = oldBlock !== null;
    const patchedText = oldBlockPresent
      ? oldText.replace(oldBlock, newBlock)
      : `${oldText.replace(/\s*$/, '')}\n\n${newBlock}\n`;
    const candidate = {
      candidate_id: candidateId,
      kind: 'spaces_contract',
      managed_region: [SPACES_BEGIN, SPACES_END],
      space_id: node.space_id,
      depth: node.depth,
      path: relLabel(workDir, node.index_file),
      index_file: node.index_file,
      mode: audit.mode,
      operation: oldBlockPresent ? 'REPLACE_MANAGED_BLOCK' : 'APPEND_MANAGED_BLOCK',
      old_block: oldBlock,
      new_block: newBlock,
      added_lines: expectedLines.filter((line) => !(node.block ?? '').includes(line)),
      removed_lines: node.valid_entries.filter((entry) => !expectedLines.includes(entry.raw)).map((entry) => entry.raw),
      old_index_sha256: crypto.createHash('sha256').update(oldText).digest('hex'),
      new_index_sha256: crypto.createHash('sha256').update(patchedText).digest('hex'),
      patched_index_text: patchedText,
      source_problems: [...new Set(node.problems)].sort((a, b) => a.localeCompare(b)),
      status: 'proposed',
      applied: false,
      integration: 'pending_gate_and_batch',
      created_at: now,
      note: 'B1 降级：修复候选只生成受管区块差异数据，尚未接入现有白名单门禁/审核/批次/回滚；应用前需人工或后续批次执行。',
    };
    candidates.push(candidate);
  }
  candidates.sort((a, b) => `${a.space_id}:${a.path}`.localeCompare(`${b.space_id}:${b.path}`));
  const wrote = [];
  if (!dryRun) {
    for (const candidate of candidates) {
      const target = path.join(spacesRepairDir(workDir), `${candidate.candidate_id}.json`);
      writeJson(target, candidate);
      wrote.push(relLabel(workDir, target));
    }
  }
  return {
    ok: true,
    dry_run: dryRun,
    mode: audit.mode,
    candidate_count: candidates.length,
    candidates,
    wrote,
    applied: false,
    note: candidates.length
      ? '已生成受管区块修复候选（不直接写 wiki/index.md）；B1 尚未接入 apply/门禁批次，需人工或后续批次执行。'
      : '契约与文件系统真相一致，无需修复候选。',
    generated_at: now,
    audit: {
      ok: audit.ok,
      problems: audit.problems.length,
      counts: audit.counts,
    },
    zero_write: dryRun,
  };
}

export { auditNode, expectedChildren, renderBlock, suggestionLine, FILE_CAPS };
