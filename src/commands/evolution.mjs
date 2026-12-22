import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork } from '../lib/state.mjs';
import { parseArgs, printJson } from '../lib/cli.mjs';
import {
  NONDETERMINISTIC_FIELDS,
  appendLedgerEvent,
  ensureEvolutionConfig,
  evolutionStatus,
  grantA3,
  readBatchStatus,
  readGrants,
  reconcileLedger,
  replayFromLedger,
  revokeA3,
  verifyLedger,
} from '../lib/evolution-ledger.mjs';

/**
 * v1.0 阶段 A1：`npm run evolution -- <子命令>`（standalone 脚本）。
 *
 * 本命令只负责账本与配套治理（status/verify/replay/pause/resume/grant/revoke/reconcile）；
 * `tick` / `decide` / `outcome` 需 `src/lib/evolution.mjs` 引擎接入，本脚本动态 import，
 * 引擎不存在时明确报“未接入”并 exit 1，绝不伪造运行结果。
 */

function usage() {
  return [
    '用法: npm run evolution -- <子命令> [参数]',
    '  status [--json] [--work <dir>]',
    '  verify [--json] [--work <dir>]',
    '  replay [--json] [--explain] [--work <dir>]',
    '  pause --actor <id> [--reason <说明>] [--json]',
    '  resume --actor <id> [--json]',
    '  grant --object <kind:id> --space <space_id> --level A3 --by <actor> [--json]',
    '  revoke --grant <grant_id> [--by <actor>] [--reason <说明>] [--json]',
    '  reconcile [--json]',
    '  tick [--chain feedback|gap] [--json]',
    '  decide --id <evolution_id> --action accept|reject --actor <id> --reason <text> [--json]',
    '  outcome --id <evolution_id> --status retained|rolled_back|insufficient_data [--json]',
  ].join('\n');
}

const { positional, flags } = parseArgs();
const command = positional[0] ?? 'status';
const workDir = flags.work ? path.resolve(String(flags.work)) : DEFAULT_WORK;
const asJson = flags.json === true;

const COMMANDS = ['status', 'verify', 'replay', 'pause', 'resume', 'grant', 'revoke', 'reconcile', 'decide', 'outcome', 'tick'];

function fail(message) {
  console.error(`错误：${message}`);
  process.exit(1);
}

function warn(message) {
  console.error(`提示：${message}`);
}

function flagString(name, fallback = null) {
  const value = flags[name];
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

async function loadEvolutionModule() {
  try {
    return await import('../lib/evolution.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  }
}

function requireEngineExport(engine, name, command2) {
  if (!engine || typeof engine[name] !== 'function') {
    fail(`evolution ${command2} 未接入：src/lib/evolution.mjs 未导出 ${name}()`);
  }
  return engine[name];
}

if (flags.help === true || command === 'help') {
  console.log(usage());
  process.exit(0);
}

if (!COMMANDS.includes(command)) {
  console.error(usage());
  fail(`未知子命令：${command}`);
}

try {
  ensureWork(workDir, { reset: false });

  if (command === 'status') {
    const status = evolutionStatus(workDir);
    if (asJson) {
      printJson(status);
      process.exit(0);
    }
    console.log(`进化模式：${status.mode}${status.paused ? '（paused 杀开关已开启）' : ''}`);
    console.log(`账本：${status.events} 条事件，last_seq=${status.last_seq}${status.invalid_lines ? `，坏行 ${status.invalid_lines}` : ''}`);
    console.log(`悬空应用：${status.dangling_applies.length} 条`);
    console.log(`自我清单：${status.manifest.entries} 项（version ${status.manifest.version}，${status.manifest_ok ? '与账本一致' : '与账本不一致'}）`);
    console.log(`确定性记录：${status.records} 份`);
    console.log(`A3 授权：${status.grants} 项有效`);
    if (!status.verify_ok) console.log(`校验：${status.issues.length} 项问题（运行 evolution verify 查看详情）`);
    process.exit(0);
  }

  if (command === 'verify') {
    const result = verifyLedger(workDir, { grants: readGrants(workDir) });
    if (asJson) {
      printJson(result);
    } else {
      console.log(result.ok ? '账本校验通过' : '账本校验失败');
      console.log(`事件 ${result.events} 条，last_seq=${result.last_seq}，悬空应用 ${result.dangling_applies.length} 条`);
      for (const issue of result.issues) {
        console.log(`- [${issue.code}] ${issue.detail}`);
      }
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command === 'replay') {
    const result = replayFromLedger(workDir);
    const explain = flags.explain === true;
    if (asJson) {
      printJson(explain ? { ...result, nondeterministic_fields: NONDETERMINISTIC_FIELDS } : result);
    } else {
      if (explain) console.log(`非确定性字段白名单：${NONDETERMINISTIC_FIELDS.join(', ')}`);
      console.log(`replay_equal: ${result.replay_equal}`);
      if (result.first_mismatch) {
        console.log(`首个不一致：${result.first_mismatch.path}（期望 ${JSON.stringify(result.first_mismatch.expected)}，实际 ${JSON.stringify(result.first_mismatch.actual)}）`);
      }
      console.log(`已比较：records ${result.compared.records} 份，manifest ${result.compared.manifest ? '已比较' : '缺失'}`);
    }
    process.exit(result.replay_equal ? 0 : 1);
  }

  if (command === 'pause' || command === 'resume') {
    const paused = command === 'pause';
    const config = ensureEvolutionConfig(workDir, { paused });
    const actor = flagString('actor', 'cli');
    const reason = flagString('reason');
    const event = appendLedgerEvent(workDir, {
      evolution_id: 'system',
      event: paused ? 'paused' : 'resumed',
      space_id: 'root',
      decision: { actor, ...(reason ? { reason } : {}) },
    }, { owner: 'evolution-cli' });
    if (asJson) {
      printJson({ config, event });
    } else {
      console.log(paused ? '已开启 paused 杀开关：停止新的自动应用（已应用变更保留回滚入口）' : '已恢复：允许按自主等级继续进化');
      console.log(`账本事件 seq=${event.seq}（${event.event}）`);
    }
    process.exit(0);
  }

  if (command === 'grant') {
    const objectFlag = flagString('object');
    if (!objectFlag) fail('grant 需要 --object <kind:id>');
    const [kind, ...idParts] = objectFlag.split(':');
    const objectId = idParts.join(':') || null;
    const grant = grantA3(workDir, {
      objectKind: kind,
      objectId,
      spaceId: flagString('space', 'root'),
      level: flagString('level', 'A3'),
      by: flagString('by', 'cli'),
    });
    if (asJson) {
      printJson(grant);
    } else {
      console.log(`已授予 ${grant.level}：${grant.grant_id}`);
      console.log(`对象类 ${grant.object_kind}${grant.object_id ? `:${grant.object_id}` : ''}，空间 ${grant.space_id}，授权人 ${grant.by}`);
      console.log('已写入 state/evolution-grants.json 与账本 grant_changed 事件；可用 evolution revoke 随时撤销。');
    }
    process.exit(0);
  }

  if (command === 'revoke') {
    const grantId = flagString('grant');
    if (!grantId) fail('revoke 需要 --grant <grant_id>');
    const grant = revokeA3(workDir, { grantId, by: flagString('by', 'cli'), reason: flagString('reason', '') });
    if (asJson) {
      printJson(grant);
    } else {
      console.log(`已撤销 grant：${grant.grant_id}（revoked_at=${grant.revoked_at ?? '原已撤销'}）`);
    }
    process.exit(0);
  }

  if (command === 'reconcile') {
    const result = reconcileLedger(workDir, { batchStatus: (batchId) => readBatchStatus(workDir, batchId) });
    if (asJson) {
      printJson(result);
    } else {
      console.log(`崩溃恢复完成：补 apply_confirmed ${result.recovered} 条，补 apply_failed ${result.failed} 条，跳过 ${result.skipped} 条（悬空 ${result.dangling_before} 条）`);
      for (const action of result.actions) {
        console.log(`- ${action.evolution_id} / ${action.batch_id}：${action.status} → ${action.action}`);
      }
    }
    process.exit(0);
  }

  if (command === 'tick') {
    const engine = await loadEvolutionModule();
    const runEvolutionTick = requireEngineExport(engine, 'runEvolutionTick', 'tick');
    const chain = flagString('chain', 'feedback');
    const result = await runEvolutionTick(workDir, { chain, now: new Date(), trigger: 'cli' });
    if (asJson) printJson(result);
    else console.log(`evolution tick 完成（chain=${chain}）${result?.stop_reason ? `，stop_reason=${result.stop_reason}` : ''}`);
    process.exit(0);
  }

  if (command === 'decide') {
    const evolutionId = flagString('id');
    if (!evolutionId) fail('decide 需要 --id <evolution_id>');
    const action = flagString('action');
    if (!['accept', 'reject'].includes(action)) fail('decide 的 --action 必须是 accept 或 reject');
    const actor = flagString('actor');
    if (!actor) fail('decide 需要 --actor <id>');
    const reason = flagString('reason', '');
    if (action === 'reject' && !reason) fail('reject 必须提供 --reason <text>');
    const engine = await loadEvolutionModule();
    const decideEvolution = requireEngineExport(engine, 'decideEvolution', 'decide');
    const result = await decideEvolution(workDir, { evolutionId, action, actor, reason });
    if (asJson) printJson(result);
    else console.log(`已记录决定：${evolutionId} → ${action}`);
    process.exit(0);
  }

  if (command === 'outcome') {
    const evolutionId = flagString('id');
    if (!evolutionId) fail('outcome 需要 --id <evolution_id>');
    const status = flagString('status');
    if (!['retained', 'rolled_back', 'insufficient_data'].includes(status)) {
      fail('outcome 的 --status 必须是 retained / rolled_back / insufficient_data');
    }
    const engine = await loadEvolutionModule();
    const recordOutcome = requireEngineExport(engine, 'recordOutcome', 'outcome');
    const result = await recordOutcome(workDir, {
      evolutionId,
      status,
      actor: flagString('actor', 'cli'),
      reason: flagString('reason', ''),
    });
    if (asJson) printJson(result);
    else console.log(`已记录结果：${evolutionId} → ${status}`);
    process.exit(0);
  }

  warn(`未实现的子命令：${command}`);
  process.exit(1);
} catch (error) {
  console.error(`进化命令执行失败：${error?.message ?? error}`);
  process.exit(1);
}
