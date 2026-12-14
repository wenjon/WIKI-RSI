import { spawnSync } from 'node:child_process';

function run(args, cwd, { allowFailure = false } = {}) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(' ')} 失败 (${res.status}): ${res.stderr || res.stdout}`);
  }
  return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

export function gitAvailable() {
  const res = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
  return res.status === 0;
}

export function initRepo(cwd) {
  run(['init', '-q'], cwd);
  // 仓库内单独配置身份，避免依赖全局 config
  run(['config', 'user.name', 'wiki-rsi-bot'], cwd);
  run(['config', 'user.email', 'wiki-rsi@local'], cwd);
  run(['config', 'core.autocrlf', 'false'], cwd);
  run(['config', 'commit.gpgsign', 'false'], cwd);
}

export function addAll(cwd) {
  run(['add', '-A'], cwd);
}

export function commitAll(cwd, message) {
  addAll(cwd);
  const res = run(['commit', '-q', '-m', message], cwd, { allowFailure: true });
  if (res.status !== 0 && !/nothing to commit/.test(res.stdout + res.stderr)) {
    throw new Error(`git commit 失败: ${res.stderr || res.stdout}`);
  }
  return head(cwd);
}

export function head(cwd) {
  const res = run(['rev-parse', '--short', 'HEAD'], cwd, { allowFailure: true });
  return res.status === 0 ? res.stdout : null;
}

export function log(cwd, n = 20) {
  const res = run(['log', `-${n}`, '--pretty=format:%h|%ad|%s', '--date=iso-strict'], cwd, { allowFailure: true });
  if (res.status !== 0) return [];
  return res.stdout.split('\n').filter(Boolean).map((line) => {
    const [hash, date, subject] = line.split('|');
    return { hash, date, subject };
  });
}

export function diff(cwd, ref = 'HEAD') {
  const res = run(['diff', ref, '--', '.'], cwd, { allowFailure: true });
  return res.stdout;
}

export function revert(cwd, hash) {
  const res = run(['revert', '--no-edit', hash], cwd, { allowFailure: true });
  if (res.status !== 0) {
    // 追加式 wiki/log.md 在回滚更早批次时必然冲突：保留当前日志（ours），
    // 让 revert 继续提交页面层面的反向补丁，回滚日志由调用方追加。
    const conflicts = run(['diff', '--name-only', '--diff-filter=U'], cwd, { allowFailure: true })
      .stdout.split('\n').filter(Boolean);
    if (conflicts.length > 0 && conflicts.every((file) => file === 'wiki/log.md')) {
      run(['checkout', '--ours', '--', 'wiki/log.md'], cwd, { allowFailure: true });
      run(['add', '--', 'wiki/log.md'], cwd);
      const continued = run(['revert', '--continue'], cwd, { allowFailure: true });
      if (continued.status === 0) return head(cwd);
    }
    run(['revert', '--abort'], cwd, { allowFailure: true });
    throw new Error(`git revert 失败: ${res.stderr || res.stdout}`);
  }
  return head(cwd);
}

export function commitPaths(cwd, paths, message) {
  if (!paths.length) return head(cwd);
  run(['add', '--', ...paths], cwd);
  const res = run(['commit', '-q', '-m', message, '--', ...paths], cwd, { allowFailure: true });
  if (res.status !== 0 && !/nothing to commit/.test(res.stdout + res.stderr)) {
    throw new Error(`git commit 失败: ${res.stderr || res.stdout}`);
  }
  return head(cwd);
}

export function amendPaths(cwd, paths, message) {
  if (!paths.length) return head(cwd);
  run(['add', '--', ...paths], cwd);
  const res = run(['commit', '--amend', '-q', '-m', message, '--', ...paths], cwd, { allowFailure: true });
  if (res.status !== 0) {
    throw new Error(`git commit --amend 失败: ${res.stderr || res.stdout}`);
  }
  return head(cwd);
}

export function changedFiles(cwd, ref = 'HEAD~1') {
  const res = run(['diff', '--name-only', ref, 'HEAD'], cwd, { allowFailure: true });
  return res.status === 0 ? res.stdout.split('\n').filter(Boolean) : [];
}

export function fileAt(cwd, hash, file) {
  const res = run(['show', `${hash}:${file}`], cwd, { allowFailure: true });
  return res.status === 0 ? res.stdout : null;
}
