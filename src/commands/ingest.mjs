import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK } from '../lib/state.mjs';
import { parseArgs, printTable } from '../lib/cli.mjs';
import { ingestDoc, ingestAll } from '../lib/ingest.mjs';
import { rebuildTermIndex } from '../lib/terms.mjs';

/**
 * 摄入成功后刷新术语索引（D9/D10 挂钩）。
 * 术语索引是派生视图，重建失败只告警，不阻塞摄入。
 */
function refreshTermIndex(workDir) {
  try {
    rebuildTermIndex(workDir);
  } catch (error) {
    console.warn(`术语索引重建失败（已跳过）：${error.message}`);
  }
}

function usage() {
  return '用法: npm run ingest -- --doc <doc_id> [--dry-run] [--extractor rule|llm] [--work <dir>] | --all [--dry-run] [--extractor rule|llm] [--work <dir>]';
}

function printDecisions(decisions) {
  if (!decisions.length) {
    process.stdout.write('无决策。\n');
    return;
  }
  printTable(decisions, [
    { label: 'action', get: (d) => d.action },
    { label: 'logical_key', get: (d) => d.logical_key },
    { label: 'claim_id', get: (d) => d.claim_id },
    { label: 'reason', get: (d) => d.reason },
  ]);
}

function printDocResult(result) {
  const label = result.status === 'dry-run' ? '[dry-run] ' : '';
  process.stdout.write(`${label}${result.doc_id}: ${result.status}${result.reason ? `（${result.reason}）` : ''}`);
  if (result.version) process.stdout.write(` @${result.version}`);
  if (result.extractor) process.stdout.write(` [${result.extractor}]`);
  process.stdout.write('\n');
  if (result.commit) process.stdout.write(`提交 ${result.commit}，批次 ${result.batch_id}，变更页面 ${result.changed_pages?.join(', ') || '无'}\n`);
  if (result.decisions?.length) printDecisions(result.decisions);
  if (result.rejected?.length) {
    process.stdout.write(`被拒绝 ${result.rejected.length} 条：\n`);
    for (const item of result.rejected) {
      process.stdout.write(`- ${item.claim?.entity ?? '?'}.${item.claim?.key ?? '?'}：${item.errors.join('；')}\n`);
    }
  }
  if (result.warnings?.length) {
    for (const warning of result.warnings) process.stdout.write(`警告：${warning}\n`);
  }
}

async function main() {
  const { flags } = parseArgs();
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  const all = flags.all === true;
  const docId = typeof flags.doc === 'string' ? flags.doc.trim() : null;
  const hasDocFlag = flags.doc !== undefined;
  const dryRun = flags['dry-run'] === true;
  const extractor = typeof flags.extractor === 'string' ? flags.extractor : undefined;
  if (flags.extractor === true) {
    process.stderr.write(`错误：--extractor 需要一个值（rule 或 llm）\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }
  if ((docId && all) || (all === false && !docId)) {
    process.stderr.write(`错误：必须且只能提供 --doc <doc_id> 或 --all 之一${hasDocFlag && !docId ? '（--doc 缺少文档 ID）' : ''}\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }

  const options = { dryRun, extractor };
  if (all) {
    const { summary, results } = await ingestAll(workDir, options);
    for (const result of results) printDocResult(result);
    process.stdout.write('\n');
    process.stdout.write(`汇总：共 ${summary.total} 篇，摄入 ${summary.ingested}，dry-run ${summary.dry_run}，跳过 ${summary.skipped}，拒绝 ${summary.rejected}，决策 ${summary.decisions} 条，被拒 Claim ${summary.rejected_claims} 条\n`);
    if (summary.ingested > 0) refreshTermIndex(workDir);
    return;
  }

  const result = await ingestDoc(workDir, docId, options);
  printDocResult(result);
  if (result.status === 'ingested') refreshTermIndex(workDir);
}

main().catch((error) => {
  process.stderr.write(`摄入失败：${error.message}\n`);
  process.exitCode = 1;
});
