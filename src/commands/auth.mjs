import path from 'node:path';
import { parseArgs, printJson } from '../lib/cli.mjs';
import { DEFAULT_WORK } from '../lib/state.mjs';
import { assertAuthConfig, evaluateAuthPosture } from '../lib/auth.mjs';

/**
 * `auth` 命令（v1.0 阶段 A1）：认证配置与启动姿态检查。
 *
 * 用法：
 *   node src/commands/auth.mjs check [--work <dir>] [--mode demo|local] [--json]
 *
 * 退出码：通过 0；姿态/配置不合法 1。A1 默认单库 demo 工作区应通过。
 */

const { positional, flags } = parseArgs();
const subcommand = positional[0] ?? 'check';
const workDir = path.resolve(typeof flags.work === 'string' && flags.work ? flags.work : DEFAULT_WORK);
const modeOverride = typeof flags.mode === 'string' && flags.mode ? flags.mode : undefined;
const asJson = flags.json === true;

function printFailure(error, posture) {
  const violations = error.violations ?? posture.violations ?? [];
  const payload = {
    ok: false,
    mode: posture.mode,
    demo_allowed: posture.demo_allowed,
    violations,
    code: error.code ?? null,
    message: error.message,
  };
  if (asJson) {
    printJson(payload);
    return;
  }
  console.error(`认证检查未通过：${error.message}`);
  for (const violation of violations) {
    console.error(`  - ${violation.code}：${violation.detail}`);
  }
}

if (subcommand !== 'check') {
  console.error(`未知子命令：${subcommand}`);
  console.error('用法：auth check [--work <dir>] [--mode demo|local] [--json]');
  process.exitCode = 1;
} else {
  const posture = evaluateAuthPosture(workDir, { mode: modeOverride });
  try {
    const result = assertAuthConfig(workDir, { mode: modeOverride });
    if (asJson) {
      printJson({
        ok: true,
        mode: result.mode,
        demo_allowed: result.demo_allowed,
        violations: result.violations,
      });
    } else {
      console.log(`认证配置有效（mode=${result.mode}）`);
      console.log(`工作区：${workDir}`);
    }
  } catch (error) {
    printFailure(error, posture);
    process.exitCode = 1;
  }
}
