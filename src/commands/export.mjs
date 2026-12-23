import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, readJson } from '../lib/state.mjs';
import { parseArgs } from '../lib/cli.mjs';
import { exportKnowledgePack, knowledgePackDir, verifyKnowledgePack } from '../lib/knowledge-pack.mjs';

/**
 * `export` 命令（阶段 A2）：导出与校验 AI 知识包。
 *
 * 用法：
 *   node src/commands/export.mjs knowledge-pack [--verify] [--space root] [--json] [--work <dir>]
 *
 * 行为：
 * - 不带 `--verify`：重建知识包并打印路径 / 条目数 / checksum / 漂移计数；
 * - `--verify`：只校验现有包，不写任何文件；缺包或校验失败退出码 1；
 * - `--json`：输出机器可读 JSON（重建输出 manifest 字段 + pack_path/drift_count）；
 * - 非 root 空间显式失败（FORBIDDEN_SPACE），不做静默空包导出。
 */

function usage() {
  return [
    '用法: node src/commands/export.mjs knowledge-pack [--verify] [--space root] [--json] [--work <dir>]',
    '  （不带 --verify 时重建知识包；--verify 只校验现有包，缺包退出码 1）',
  ].join('\n');
}

function writeJsonOutput(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printVerifyResult(result, packDir) {
  process.stdout.write(`知识包目录: ${packDir}\n`);
  process.stdout.write(`知识包校验: ${result.ok ? '通过' : '失败'}\n`);
  process.stdout.write(`清单校验和: ${result.checksum ?? '无'}\n`);
  process.stdout.write(`重算校验和: ${result.actual ?? '无法重算（文件缺失或清单无效）'}\n`);
  process.stdout.write(`条目标记: stale ${result.stale_count} 条 / disputed ${result.disputed_count} 条\n`);
  if (!result.issues.length) {
    process.stdout.write('未发现问题。\n');
    return;
  }
  for (const issue of result.issues) {
    const label = issue.severity === 'warning' ? '警告' : '问题';
    process.stdout.write(`${label} ${issue.code} ${issue.path}：${issue.detail}\n`);
  }
}

function printExportResult(result, driftCount, previousManifest) {
  const { manifest, pack_dir: packDir } = result;
  process.stdout.write(`知识包已导出: ${packDir}\n`);
  process.stdout.write(
    `条目: claims ${manifest.counts.claims} / pages ${manifest.counts.pages} / glossary ${manifest.counts.glossary} / links ${manifest.counts.links}\n`,
  );
  process.stdout.write(`校验和: ${manifest.checksum}\n`);
  process.stdout.write(`来源摘要: ${manifest.source_digest ?? '无（工作区不是 Git 仓库）'}\n`);
  process.stdout.write(`条目标记: stale ${manifest.stale_count} 条 / disputed ${manifest.disputed_count} 条\n`);
  if (driftCount === 0) {
    const reason = previousManifest ? '重建前旧包来源与当前一致' : '此前没有旧包';
    process.stdout.write(`漂移计数: 0（${reason}）\n`);
  } else {
    process.stdout.write(
      `漂移计数: 1（旧包来源 ${previousManifest.source_digest ?? 'null'} 已过期，已按当前来源重建）\n`,
    );
  }
}

function fail(error, asJson) {
  if (asJson) {
    writeJsonOutput({ ok: false, code: error.code ?? null, message: error.message });
  } else {
    process.stderr.write(`知识包导出失败：${error.message}\n`);
  }
  process.exitCode = 1;
}

function main() {
  const { positional, flags } = parseArgs();
  const command = positional[0] ?? null;
  const asJson = flags.json === true;

  if (!command) {
    process.stderr.write(`错误：缺少子命令\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }
  if (command !== 'knowledge-pack') {
    process.stderr.write(`错误：未知子命令 ${command}\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }
  if (flags.work === true) {
    process.stderr.write(`错误：--work 需要一个目录参数\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }
  if (flags.space === true) {
    process.stderr.write(`错误：--space 需要一个空间 id（A2 仅支持 root）\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }

  const workDir = path.resolve(typeof flags.work === 'string' && flags.work ? flags.work : DEFAULT_WORK);
  const spaceId = typeof flags.space === 'string' && flags.space.trim() ? flags.space.trim() : 'root';
  const packDir = knowledgePackDir(workDir);

  if (flags.verify === true) {
    const result = verifyKnowledgePack(workDir);
    if (asJson) {
      writeJsonOutput({ ...result, pack_path: packDir });
    } else {
      printVerifyResult(result, packDir);
    }
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  // 重建前读取旧 manifest 用于计算“漂移计数”（本命令不删除旧包，直接覆盖重建）。
  const previousManifest = readJson(path.join(packDir, 'manifest.json'), null);
  let result;
  try {
    result = exportKnowledgePack(workDir, { spaceId });
  } catch (error) {
    fail(error, asJson);
    return;
  }

  const previousDigest = typeof previousManifest?.source_digest === 'string'
    ? previousManifest.source_digest
    : null;
  const driftCount = previousManifest && previousDigest !== result.manifest.source_digest ? 1 : 0;

  if (asJson) {
    writeJsonOutput({
      ...result.manifest,
      ok: true,
      pack_path: result.pack_dir,
      previous_source_digest: previousDigest,
      drift_count: driftCount,
    });
    return;
  }
  printExportResult(result, driftCount, previousManifest);
}

try {
  main();
} catch (error) {
  process.stderr.write(`知识包命令失败：${error.message}\n`);
  process.exitCode = 1;
}
