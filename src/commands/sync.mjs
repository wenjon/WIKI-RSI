import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, ensureWork, readJson } from '../lib/state.mjs';
import { parseArgs } from '../lib/cli.mjs';
import { syncExternalSources, loadConnectorsConfig, saveConnectorsConfig } from '../lib/connectors.mjs';

function usage() {
  return [
    '用法: npm run sync -- [参数]',
    '  --config <file>     从 JSON 配置文件加载外部同步源（含 sources 数组）',
    '  --url <url>         快速同步单个在线文档 URL',
    '  --title <title>     配合 --url 指定文档标题',
    '  --ima-kb <kb_id>    同步指定腾讯 IMA 知识库 ID',
    '  --local <dir|file>  同步本地目录或单文件',
    '  --save              将本次外部源配置持久化至 .work/state/connectors.json',
    '  --dry-run           只读预演，不写入文件不提交 Git',
    '  --json              输出 JSON',
    '  --work <dir>        指定工作区目录',
  ].join('\n');
}

async function main() {
  const { flags } = parseArgs();
  if (flags.help === true) {
    console.log(usage());
    return;
  }
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  ensureWork(workDir, { reset: false });

  let sources = [];
  if (typeof flags.config === 'string') {
    const abs = path.resolve(flags.config);
    if (!fs.existsSync(abs)) throw new Error(`同步配置文件不存在: ${abs}`);
    const cfg = readJson(abs, null);
    sources = Array.isArray(cfg?.sources) ? cfg.sources : [];
  } else {
    if (typeof flags.url === 'string') {
      sources.push({ type: 'url', url: flags.url, title: typeof flags.title === 'string' ? flags.title : undefined });
    }
    if (typeof flags['ima-kb'] === 'string') {
      sources.push({ type: 'ima', knowledge_base_id: flags['ima-kb'] });
    }
    if (typeof flags.local === 'string') {
      sources.push({ type: 'local', path: flags.local });
    }
    if (sources.length === 0) {
      sources = loadConnectorsConfig(workDir).sources;
    }
  }

  if (flags.save === true && sources.length > 0) {
    saveConnectorsConfig(workDir, { sources });
  }

  const result = await syncExternalSources(workDir, {
    sources,
    dryRun: flags['dry-run'] === true,
  });

  if (flags.json === true) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`外部同步状态: ${result.status}（新增/更新 ${result.synced.length} 篇，跳过 ${result.skipped.length} 篇，错误 ${result.errors.length} 个）`);
  for (const doc of result.synced) {
    console.log(`- [${doc.is_new ? 'NEW' : 'UPD'}] ${doc.doc_id}@${doc.version} -> ${doc.path}`);
  }
  for (const err of result.errors) {
    console.log(`- [ERR] ${err.source}: ${err.error}`);
  }
  if (result.commit) console.log(`Git 提交: ${result.commit}`);
}

main().catch((error) => {
  process.stderr.write(`同步失败：${error.message}\n`);
  process.exitCode = 1;
});
