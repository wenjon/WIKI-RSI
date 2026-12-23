import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork, workPaths } from '../lib/state.mjs';
import { parseArgs, printTable } from '../lib/cli.mjs';
import { WikiStore, buildIndexMarkdown } from '../lib/store.mjs';
import { spacesConfigFile, spacesRootDir, readSpacesConfig, writeSpacesConfig, resolveSpacesModeSafe, inspectSpacesStructure, adviseSpacesMode, SPACES_MODES } from '../lib/spaces-config.mjs';
import { buildSpacesAudit, verifySpacesStructure, generateSpacesRepair } from '../lib/spaces-audit.mjs';
import { scanAllSpaces } from '../lib/spaces-directory.mjs';

function usage() {
  return [
    '用法: npm run spaces -- <子命令> [参数]',
    '  status [--work <dir>] [--json]                    只读：生效模式/配置/预算/空间清单/契约审计摘要',
    '  advise [--work <dir>] [--json]                    只读：推荐模式与理由（绝不自动切换配置）',
    '  audit [--work <dir>] [--json]                     只读：空间契约审计（问题码 + 可粘贴修复行）',
    '  verify [--work <dir>] [--json]                    只读：只报阻断性问题',
    '  repair [--work <dir>] [--json] [--dry-run]         生成受管区块修复候选（默认写 state/spaces-repair/，不改 index.md）',
    '  scan [--all] [--space <id>] [--tier nightly] [--json] [--work <dir>]',
    '                                                    串行扫描本库子空间（B1 未接调度器）',
    '  init [--mode directory] [--work <dir>] [--json]     创建 state/spaces.json（默认 directory；已存在不覆盖）',
    '  register --id <space_id> [--path spaces/<id>] [--work <dir>] [--json]',
    '                                                    登记本库子空间并生成最小 wiki/index.md 骨架',
  ].join('\n');
}

function fail(message) {
  process.stderr.write(`错误：${message}\n`);
  process.exitCode = 1;
}

function modeLabel(mode) {
  if (mode === 'single') return 'single（单空间，兼容 v0.9 行为）';
  if (mode === 'directory') return 'directory（目录契约 + 只读审计 + 按需递归查询，不落盘视图）';
  return `${mode}（B1 未实现）`;
}

function readOnlyConfig(workDir) {
  try {
    return { ok: true, ...readSpacesConfig(workDir) };
  } catch (error) {
    return { ok: false, exists: null, file: spacesConfigFile(workDir), config: null, error: { code: error.code ?? 'SPACE_CONFIG_INVALID', message: error.message } };
  }
}

function printProblem(problem) {
  const severity = problem.severity === 'warning' ? '警告' : '错误';
  console.log(`  [${severity}] ${problem.code} ${problem.path}：${problem.message}`);
  if (problem.fix) console.log(`    修复：${problem.fix.replace(/\n/g, '\n    ')}`);
}

function printStatus(status) {
  console.log(`空间模式: ${modeLabel(status.mode)}`);
  console.log(`模式来源: ${status.mode_source ?? 'default'}${status.mode_requested ? `（请求值 ${status.mode_requested}）` : ''}${status.mode_error ? `；错误 ${status.mode_error.code}` : ''}`);
  console.log(`配置文件: ${status.config_exists ? `${status.config_file}（存在）` : `${status.config_file}（不存在，缺省 single；B1 不自动创建）`}`);
  const b = status.budgets;
  console.log(`复杂度预算: 页 ${status.pages ?? 0} / 子空间 ${status.child_space_count ?? 0} / 深度 ${status.max_depth ?? 0} / 派生文件 0（B1 目录模式不落盘视图）`);
  console.log(`递归查询预算: max_depth=${b.max_depth} max_nodes=${b.max_nodes_per_query} score_decay=${b.score_decay} child_min_score=${b.child_min_score} allow_external=${b.allow_external_query}`);
  if (status.spaces.length) {
    printTable(status.spaces.map((space) => ({
      id: space.space_id,
      kind: space.kind,
      priority: space.priority,
      enabled: space.enabled === false ? '停用' : '启用',
      degraded: space.degraded ? 'degraded' : '',
      pages: space.pages,
      path: space.path,
    })), [
      { label: '空间', get: (row) => row.id },
      { label: '类型', get: (row) => row.kind },
      { label: '优先级', get: (row) => row.priority },
      { label: '状态', get: (row) => row.enabled },
      { label: '健康', get: (row) => row.degraded },
      { label: '页数', get: (row) => row.pages },
      { label: '路径', get: (row) => row.path },
    ]);
  } else {
    console.log('子空间: 无（运行 npm run spaces -- advise 查看是否值得拆分为目录模式）');
  }
  if (status.external_mounts.length) {
    console.log(`外部挂载: ${status.external_mounts.map((space) => `${space.space_id}${space.degraded ? '(degraded)' : ''}`).join('、')}（B1 默认不进入查询）`);
  } else {
    console.log('外部挂载: 无');
  }
  console.log(`契约审计: ${status.audit.errors === 0 ? '通过' : `失败（${status.audit.errors} 个错误）`}；警告 ${status.audit.warnings} 个`);
  for (const problem of status.audit.problems.slice(0, 6)) printProblem(problem);
  if (status.audit.problems.length > 6) console.log(`  …… 另有 ${status.audit.problems.length - 6} 个问题，运行 npm run spaces -- audit 查看全部`);
}

function printAudit(audit, title) {
  console.log(`${title}: ${audit.ok ? '通过' : '失败'}（错误 ${audit.errors} / 警告 ${audit.warnings}）`);
  console.log(`模式: ${audit.mode}（来源 ${audit.mode_source ?? 'default'}）`);
  if (audit.spaces.length) {
    printTable(audit.spaces, [
      { label: '空间', get: (row) => row.space_id },
      { label: '层级', get: (row) => row.depth },
      { label: '类型', get: (row) => row.kind },
      { label: '页数', get: (row) => row.pages },
      { label: '条目', get: (row) => row.entries.join(',') },
      { label: '期望子空间', get: (row) => row.expected_children.join(',') },
      { label: '路径', get: (row) => row.wiki_index },
    ]);
  }
  const shown = audit.problems;
  for (const problem of shown) printProblem(problem);
  if (!shown.length) console.log('未发现契约问题；只读审计未写入任何文件。');
}

async function main() {
  const { positional, flags } = parseArgs();
  const command = positional[0] ?? 'status';
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  const asJson = flags.json === true;

  if (!['status', 'advise', 'audit', 'verify', 'repair', 'scan', 'init', 'register'].includes(command)) {
    process.stderr.write(`错误：未知子命令 ${command}\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }

  if (command === 'status') {
    // 只读命令绝不 ensureWork：确保默认工作区不因一次 status 产生任何文件。
    const loaded = readOnlyConfig(workDir);
    const structure = inspectSpacesStructure(workDir, { config: loaded.config ?? undefined });
    const modeResult = resolveSpacesModeSafe(workDir, { config: loaded.config ?? undefined });
    const audit = buildSpacesAudit(workDir, { config: loaded.config ?? undefined, budgets: structure.budgets });
    const status = {
      ok: true,
      command: 'status',
      generated_at: audit.generated_at,
      mode: modeResult.mode,
      mode_source: modeResult.source ?? 'default',
      mode_requested: modeResult.requested ?? null,
      mode_error: modeResult.error ?? null,
      config_exists: Boolean(loaded.exists),
      config_file: path.relative(workDir, loaded.file),
      config_error: loaded.error ?? null,
      budgets: structure.budgets,
      spaces: structure.spaces.map((space) => ({
        space_id: space.space_id,
        kind: space.kind,
        priority: space.priority,
        enabled: space.enabled,
        degraded: space.degraded,
        pages: space.pages,
        path: space.path,
        registered: space.registered,
      })),
      external_mounts: structure.external_mounts.map((space) => ({ space_id: space.space_id, degraded: space.degraded, path: space.path })),
      pages: structure.total_pages,
      child_space_count: structure.child_space_count,
      external_mount_count: structure.external_mount_count,
      max_depth: structure.max_depth,
      derived_files: 0,
      audit: { ok: audit.ok, errors: audit.errors, warnings: audit.warnings, counts: audit.counts, problems: audit.problems },
      writes_nothing: true,
    };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return;
    }
    printStatus(status);
    return;
  }

  if (command === 'advise') {
    const loaded = readOnlyConfig(workDir);
    const result = adviseSpacesMode(workDir, { config: loaded.config ?? undefined });
    const output = { ok: true, command: 'advise', generated_at: new Date().toISOString(), ...result };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return;
    }
    console.log(`推荐模式: ${modeLabel(result.recommended)}`);
    console.log(`当前生效: ${result.current_mode ?? '无法解析'}`);
    console.log('理由:');
    for (const reason of result.reasons) console.log(`- ${reason}`);
    console.log(`规模输入: 空间 ${result.inputs.space_count} / 本库子空间 ${result.inputs.child_space_count} / 外部 ${result.inputs.external_mount_count} / 总页数 ${result.inputs.total_pages} / 深度 ${result.inputs.max_depth}`);
    console.log('说明: advise 只给推荐，绝不自动改写 state/spaces.json；切换模式需显式 spaces init 或手工编辑。');
    return;
  }

  if (command === 'audit' || command === 'verify') {
    const loaded = readOnlyConfig(workDir);
    const options = { config: loaded.config ?? undefined };
    const result = command === 'audit'
      ? buildSpacesAudit(workDir, options)
      : verifySpacesStructure(workDir, options);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ command, ...result }, null, 2)}\n`);
    } else {
      printAudit(result, command === 'audit' ? '空间契约审计' : '空间契约校验');
      if (command === 'audit' && loaded.error) console.log(`提示: ${loaded.error.code} ${loaded.error.message}`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (command === 'repair') {
    const loaded = readOnlyConfig(workDir);
    const result = generateSpacesRepair(workDir, {
      config: loaded.config ?? undefined,
      dryRun: flags['dry-run'] === true || flags.dryRun === true,
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ command, ...result }, null, 2)}\n`);
    } else {
      console.log(`修复候选: ${result.candidate_count} 个（${result.dry_run ? 'dry-run 未写盘' : `已写 ${result.wrote.length} 个文件`}）`);
      for (const candidate of result.candidates) {
        console.log(`- ${candidate.candidate_id} ${candidate.path} [${candidate.operation}] +${candidate.added_lines.length} / -${candidate.removed_lines.length}`);
        console.log(`  旧摘要 ${candidate.old_index_sha256.slice(0, 12)} → 新摘要 ${candidate.new_index_sha256.slice(0, 12)}`);
      }
      console.log(`说明: ${result.note}`);
    }
    return;
  }

  if (command === 'scan') {
    ensureWork(workDir, { reset: false });
    const result = scanAllSpaces(workDir, {
      tier: typeof flags.tier === 'string' ? flags.tier : 'nightly',
      trigger: 'manual',
      spaceId: typeof flags.space === 'string' ? flags.space : null,
      maxPages: typeof flags['max-pages'] === 'string' ? Number(flags['max-pages']) : undefined,
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ command, ...result }, null, 2)}\n`);
    } else {
      console.log(`空间扫描: ${result.status}${result.reason ? `（${result.reason}）` : ''}`);
      if (result.results.length) {
        printTable(result.results, [
          { label: '空间', get: (row) => row.space_id },
          { label: '状态', get: (row) => row.status },
          { label: '原因', get: (row) => row.reason ?? '' },
          { label: '运行', get: (row) => row.run_id ?? '' },
        ]);
      } else {
        console.log(`未扫描任何空间：${result.note ?? result.reason ?? '无可用子空间'}`);
      }
      if (result.skipped_locked.length) console.log(`跳过（锁占用）: ${result.skipped_locked.map((item) => item.space_id).join('、')}`);
      if (result.skipped_external.length) console.log(`跳过（外部只读）: ${result.skipped_external.join('、')}`);
      if (result.note) console.log(`说明: ${result.note}`);
    }
    if (result.status === 'failed') process.exitCode = 1;
    return;
  }

  if (command === 'init') {
    const requestedMode = typeof flags.mode === 'string' ? flags.mode : 'directory';
    if (!SPACES_MODES.includes(requestedMode)) {
      fail(`--mode 非法：${requestedMode}（仅支持 ${SPACES_MODES.join('|')}）`);
      return;
    }
    if (!['single', 'directory'].includes(requestedMode)) {
      fail(`--mode ${requestedMode} 在 B1 未实现：只支持 single|directory（不假装支持，避免配置被静默降级）`);
      return;
    }
    const target = spacesConfigFile(workDir);
    if (fs.existsSync(target)) {
      const existing = readSpacesConfig(workDir).config;
      const message = `state/spaces.json 已存在，未覆盖（mode=${existing.mode ?? '未设置'}）`;
      if (asJson) process.stdout.write(`${JSON.stringify({ ok: true, command: 'init', status: 'exists', file: path.relative(workDir, target), config: existing }, null, 2)}\n`);
      else console.log(message);
      return;
    }
    ensureWork(workDir, { reset: false });
    const config = { version: 1, mode: requestedMode, external_roots: [], spaces: {} };
    const written = writeSpacesConfig(workDir, config);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, command: 'init', status: 'created', file: path.relative(workDir, written.file), config }, null, 2)}\n`);
    } else {
      console.log(`已创建空间配置: ${path.relative(workDir, written.file)}（mode=${requestedMode}）`);
      console.log('提示: 本库子空间用 npm run spaces -- register --id <id> 登记；登记后运行 npm run spaces -- audit 检查根契约缺失条目。');
    }
    return;
  }

  if (command === 'register') {
    const spaceId = typeof flags.id === 'string' ? flags.id.trim() : '';
    if (!spaceId) {
      fail(`register 需要 --id <space_id>\n${usage()}`);
      return;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(spaceId)) {
      fail(`空间 ID 非法：${spaceId}（字母/数字/下划线/连字符，且以字母或数字开头）`);
      return;
    }
    if (typeof flags.kind === 'string' && flags.kind !== 'owned') {
      fail('B1 的 register 只登记本库 owned 子空间；外部挂载请手工编辑 state/spaces.json（kind=external + external_roots + commit/source_digest）');
      return;
    }
    ensureWork(workDir, { reset: false });
    const relPath = typeof flags.path === 'string' ? flags.path : `spaces/${spaceId}`;
    const spaceDir = path.resolve(workDir, relPath);
    const rootDir = spacesRootDir(workDir);
    if (spaceDir !== path.join(rootDir, spaceId)) {
      fail(`B1 只支持直接子空间路径 spaces/${spaceId}，实际 ${relPath}；深层空间请先拆分再登记`);
      return;
    }
    let config;
    try {
      config = readSpacesConfig(workDir);
    } catch (error) {
      fail(error.message);
      return;
    }
    if (!config.exists) {
      config = { exists: false, config: { version: 1, mode: 'directory', external_roots: [], spaces: {} } };
    }
    const raw = { ...config.config, spaces: { ...(config.config.spaces ?? {}) } };
    if (!raw.spaces[spaceId]) {
      raw.spaces[spaceId] = { path: `spaces/${spaceId}`, kind: 'owned', priority: 500, sync_policy: 'manual', enabled: true };
    }
    const created = [];
    fs.mkdirSync(path.join(spaceDir, 'wiki'), { recursive: true });
    const indexPath = path.join(spaceDir, 'wiki', 'index.md');
    if (!fs.existsSync(indexPath)) {
      const store = new WikiStore(spaceDir);
      const content = buildIndexMarkdown(store, { mode: 'directory', hasSubspaces: true });
      fs.writeFileSync(indexPath, content, 'utf8');
      created.push(path.relative(workDir, indexPath).split(path.sep).join('/'));
    }
    let written;
    try {
      written = writeSpacesConfig(workDir, raw);
    } catch (error) {
      fail(`登记失败：${error.message}${error.problems ? `（${error.problems.map((item) => item.code).join(', ')}）` : ''}`);
      return;
    }
    const output = {
      ok: true,
      command: 'register',
      space_id: spaceId,
      path: `spaces/${spaceId}`,
      config_file: path.relative(workDir, written.file),
      created,
      mode: raw.mode ?? 'single',
      hint: '根 wiki/index.md 尚未改动：运行 npm run spaces -- repair --dry-run 查看候选，再按需应用；B1 未接入 apply/批次/回滚。',
    };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return;
    }
    console.log(`已登记子空间 ${spaceId}: spaces/${spaceId}/wiki/index.md`);
    console.log(`已更新 ${output.config_file}（mode=${output.mode}）`);
    console.log(output.hint);
    return;
  }
}

main().catch((error) => {
  process.stderr.write(`空间命令失败：${error.message}\n`);
  process.exitCode = 1;
});
