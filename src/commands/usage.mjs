import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, readJson } from '../lib/state.mjs';
import { parseArgs, printJson } from '../lib/cli.mjs';
import {
  loadUsageConfig,
  pruneUsageEvents,
  readUsageErrors,
  readUsageEvents,
  usagePaths,
} from '../lib/usage-events.mjs';
import { runUsageDetectors } from '../lib/usage-detectors.mjs';

/**
 * v1.0 阶段 B1：使用事件 CLI。
 *
 * 子命令：
 * - report（默认）：只读汇总；采集关闭时明确提示，不产生任何文件。
 * - mine：显式启用时执行检测器，生成 views/usage/* 并合并缺口/元反馈证据。
 * - prune：按 retention_days 清理超期事件（需显式启用）。
 *
 * 本命令不初始化工作区（不调用 ensureWork），避免“报告”这类只读动作产生副作用。
 */

const { positional, flags } = parseArgs();
const command = String(positional[0] ?? 'report').toLowerCase();
const workDir = typeof flags.work === 'string' ? path.resolve(flags.work) : DEFAULT_WORK;
const asJson = flags.json === true;

function rel(file) {
  return path.relative(workDir, file).split(path.sep).join('/');
}

function countBy(events, key) {
  const counts = {};
  for (const event of events) {
    const value = typeof event[key] === 'string' ? event[key] : String(event[key] ?? 'unknown');
    counts[value] = (counts[value] ?? 0) + 1;
  }
  const sorted = {};
  for (const value of Object.keys(counts).sort()) sorted[value] = counts[value];
  return sorted;
}

function readDocIfExists(file) {
  if (!fs.existsSync(file)) return null;
  return readJson(file, null);
}

function buildReport() {
  const config = loadUsageConfig(workDir);
  const p = usagePaths(workDir);
  const events = readUsageEvents(workDir);
  const errors = readUsageErrors(workDir);
  const manifest = readDocIfExists(p.manifest);
  const gaps = readDocIfExists(p.gapsView);
  const system = readDocIfExists(p.systemView);
  const content = readDocIfExists(p.contentErrorsView);
  return {
    work_dir: workDir,
    enabled: config.valid === true && config.enabled === true,
    config: {
      file: rel(p.config),
      exists: config.exists === true,
      valid: config.valid === true,
      retention_days: config.retention_days,
      sample_rate: config.sample_rate,
      min_support: config.min_support,
      spaces: config.spaces,
      errors: config.errors ?? [],
    },
    event_count: events.length,
    data_cutoff: events.length
      ? events.reduce((latest, event) => (event.occurred_at && event.occurred_at > latest ? event.occurred_at : latest), events[0].occurred_at ?? null)
      : null,
    event_types: countBy(events, 'event_type'),
    channels: countBy(events, 'channel'),
    roles: countBy(events, 'role'),
    spaces: countBy(events, 'space_id'),
    deduplicated: Number(errors.counters.deduplicated ?? 0),
    errors: {
      file: rel(p.errors),
      counters: errors.counters,
    },
    views: {
      built: Boolean(manifest),
      gaps_live: manifest
        ? { path: rel(p.gapsView), clusters: Array.isArray(gaps?.clusters) ? gaps.clusters.length : 0 }
        : null,
      system: manifest
        ? { path: rel(p.systemView), signals: Array.isArray(system?.signals) ? system.signals.length : 0 }
        : null,
      content_errors: manifest
        ? { path: rel(p.contentErrorsView), clusters: Array.isArray(content?.clusters) ? content.clusters.length : 0 }
        : null,
      manifest: manifest
        ? { path: rel(p.manifest), checksum: manifest.checksum ?? null, data_cutoff: manifest.data_cutoff ?? null, insufficient_data: manifest.insufficient_data === true }
        : null,
    },
    insufficient_data: events.length === 0,
  };
}

function printReport(report) {
  if (!report.enabled) {
    console.log('使用事件采集未启用（state/usage-config.json 缺失或 enabled=false）。');
    console.log('如需启用：在 .work/state/usage-config.json 写入 {"version":1,"enabled":true} 后重新运行。');
    console.log(`当前使用事件文件：${fs.existsSync(usagePaths(workDir).events) ? '存在' : '不存在'}；本命令不落盘任何文件。`);
    return;
  }
  console.log('使用事件采集：已启用');
  console.log(`事件数：${report.event_count}（数据截止 ${report.data_cutoff ?? '—'}）`);
  const types = Object.entries(report.event_types).map(([key, value]) => `${key}=${value}`).join('，');
  console.log(`事件类型分布：${types || '—'}`);
  const channels = Object.entries(report.channels).map(([key, value]) => `${key}=${value}`).join('，');
  console.log(`入口分布：${channels || '—'}`);
  if (report.views.built) {
    console.log(`覆盖缺口聚类：${report.views.gaps_live?.clusters ?? 0}（${report.views.gaps_live?.path}）`);
    console.log(`系统问题信号：${report.views.system?.signals ?? 0}（${report.views.system?.path}）`);
    console.log(`内容错误聚类：${report.views.content_errors?.clusters ?? 0}（${report.views.content_errors?.path}）`);
    console.log(`视图清单：${report.views.manifest?.path}（checksum=${report.views.manifest?.checksum ?? '—'}）`);
  } else {
    console.log('尚未生成使用事件视图（可执行 npm run usage -- mine 显式挖掘）。');
  }
  const counters = Object.entries(report.errors.counters).map(([key, value]) => `${key}=${value}`).join('，');
  console.log(`错误计数：${counters || '无'}`);
}

function runMine() {
  const config = loadUsageConfig(workDir);
  const result = runUsageDetectors(workDir, { minSupport: config.min_support });
  if (asJson) {
    printJson({ command: 'mine', work_dir: workDir, enabled: config.enabled === true, result });
    return;
  }
  if (result.status === 'disabled') {
    console.log('使用事件采集未启用，不执行挖掘（零文件）。');
    return;
  }
  if (result.status === 'no_events') {
    console.log('暂无使用事件，不生成视图（零文件）。');
    return;
  }
  console.log(`已挖掘使用事件：保留 ${result.event_count} 条（共 ${result.total_event_count} 条，数据截止 ${result.data_cutoff}）。`);
  console.log(`覆盖缺口聚类：${result.clusters} 个（support >= ${config.min_support}），合并进缺口视图 ${result.gaps_merged} 条。`);
  console.log(`系统问题信号：${result.system_signals} 个；内容错误聚类：${result.content_errors} 个。`);
  console.log(`元反馈证据追加：${result.feedback_appended} 条。`);
  console.log(`视图目录：views/usage（manifest：${result.writes.find((file) => file.endsWith('manifest.json')) ?? '未生成'}）。`);
  if (result.feedback_error) console.log(`元反馈写入失败：${result.feedback_error}`);
}

function runPrune() {
  const result = pruneUsageEvents(workDir);
  if (asJson) {
    printJson({ command: 'prune', work_dir: workDir, ...result });
    return;
  }
  if (result.status === 'disabled') {
    console.log('使用事件采集未启用，不执行清理（零文件）。');
    return;
  }
  if (result.status === 'retention_unset') {
    console.log(`未配置 retention_days，保留全部 ${result.kept} 条事件。`);
    return;
  }
  if (result.status === 'no_events') {
    console.log('暂无使用事件，无需清理。');
    return;
  }
  console.log(`已清理超期事件：删除 ${result.removed} 条，保留 ${result.kept} 条。`);
}

function printUsage() {
  console.log('用法: npm run usage -- <report|mine|prune> [--work <目录>] [--json]');
  console.log('  report  汇总使用事件与视图状态（默认；采集关闭时不落盘）');
  console.log('  mine    显式启用时执行检测器并生成 views/usage/*');
  console.log('  prune   按 retention_days 清理超期事件');
}

if (command === 'help' || flags.help === true) {
  printUsage();
} else if (command === 'report') {
  const report = buildReport();
  if (asJson) printJson(report);
  else printReport(report);
} else if (command === 'mine') {
  runMine();
} else if (command === 'prune') {
  runPrune();
} else {
  console.error(`未知子命令：${command}`);
  printUsage();
  process.exitCode = 1;
}
