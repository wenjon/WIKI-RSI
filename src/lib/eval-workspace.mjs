import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORK, readJson, workPaths, writeJson } from './state.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { buildSearchIndex, evaluateQueries } from './query.mjs';
import { loadQueries } from './metrics.mjs';
import { loadClaims } from './claims.mjs';
import { head } from './git.mjs';
import { loadGapLabels, scoreGapLabels, sha256Checksum } from './gap-labels.mjs';
import { loadSelectionTasks, scoreSelectionTasks } from './selection-tasks.mjs';

/**
 * 双轨评测工作区（A2 / design D1）。
 *
 * - sandbox：目标 = baseWorkDir，复用既有查询评测与 reports/final.json 的 totals，恒为 L0。
 * - real：目标 = baseWorkDir/real 或显式路径；按 L0–L3 降级阶梯判定。
 * - 报告写 baseWorkDir/eval/reports/<track>/，绝不写 reports/final.json。
 */

export const EVAL_TRACKS = ['sandbox', 'real'];
export const DEGRADATION_LEVELS = ['L0', 'L1', 'L2', 'L3'];
export const EVAL_REPORT_SCHEMA_VERSION = 'wiki-rsi-eval-report/1';

function invalidWorkspace(message) {
  const error = new Error(message);
  error.code = 'EVAL_WORKSPACE_INVALID';
  return error;
}

function invalidTrack(track) {
  const error = new Error(`未知评测轨道：${track}（只支持 ${EVAL_TRACKS.join('|')}）`);
  error.code = 'EVAL_TRACK_INVALID';
  return error;
}

/** 解析评测目标：sandbox / real / 显式路径；拒绝 `..` 与根目录。 */
function resolveTarget(baseWorkDir, options = {}) {
  const base = path.resolve(baseWorkDir ?? DEFAULT_WORK);
  const workspace = options.workspace;
  if (workspace === undefined || workspace === null || workspace === '' || workspace === 'sandbox') {
    return { track: 'sandbox', requested: 'sandbox', target_work_dir: base };
  }
  if (typeof workspace !== 'string') {
    throw invalidWorkspace('评测工作区必须是 sandbox、real 或目录路径');
  }
  if (workspace === 'real') {
    return { track: 'real', requested: 'real', target_work_dir: path.join(base, 'real') };
  }
  if (workspace.includes('..')) {
    throw invalidWorkspace(`评测工作区路径不允许包含 ".."：${workspace}`);
  }
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const target = path.resolve(cwd, workspace);
  if (target === path.parse(target).root || path.dirname(target) === target) {
    throw invalidWorkspace(`评测工作区不能是文件系统根目录：${target}`);
  }
  return { track: 'real', requested: target, target_work_dir: target };
}

function safeStore(target) {
  if (!fs.existsSync(path.join(target, 'wiki'))) return { store: null, error: null };
  try {
    return { store: loadStore(target), error: null };
  } catch (error) {
    return { store: null, error };
  }
}

function safeLoadQueries(target) {
  try {
    const queries = loadQueries(target);
    return Array.isArray(queries) ? queries : [];
  } catch {
    return [];
  }
}

function readPredictions(target, options) {
  if (Array.isArray(options.predictions)) return options.predictions;
  const file = path.join(workPaths(target).state, 'gaps.json');
  const data = readJson(file, null);
  return Array.isArray(data?.gaps) ? data.gaps : [];
}

function safeDigest(target) {
  if (!target || !fs.existsSync(target)) return null;
  try {
    return head(target);
  } catch {
    return null;
  }
}

function emptyQueryMetrics() {
  return { total: 0, hit: 0, hit_rate: null, coverage_gaps: 0, details: [] };
}

/**
 * 分析目标工作区：解析目标、探测语料/查询/盲标/选型任务并判定降级等级。
 * resolveEvalWorkspace 与 evaluateWorkspace 共用同一份判定逻辑，保证契约一致。
 */
function analyzeTarget(baseWorkDir, options = {}) {
  const resolved = resolveTarget(baseWorkDir, options);
  const target = resolved.target_work_dir;
  const targetExists = fs.existsSync(target);
  const limitations = [];

  const storeResult = safeStore(target);
  const store = storeResult.store;
  const pages = store ? store.contentPages.length : 0;
  const hasCorpus = pages >= 1;
  if (storeResult.error) limitations.push(`无法加载知识库：${storeResult.error.message}`);

  const hasQueries = fs.existsSync(workPaths(target).queries);

  let gapDoc = null;
  try {
    gapDoc = loadGapLabels(target);
  } catch (error) {
    limitations.push(`盲标缺口集不可用：${error.message}`);
  }
  const hasGapLabels = Boolean(gapDoc);
  const gapScore = gapDoc ? scoreGapLabels(gapDoc, { predictions: readPredictions(target, options) }) : null;

  let selectionDoc = null;
  try {
    selectionDoc = loadSelectionTasks(target);
  } catch (error) {
    limitations.push(`选型任务集不可用：${error.message}`);
  }
  const hasSelectionTasks = Boolean(selectionDoc);

  let claims = [];
  try {
    claims = loadClaims(target).claims ?? [];
  } catch (error) {
    limitations.push(`无法加载 Claim 账本：${error.message}`);
  }
  const selectionScore = selectionDoc
    ? scoreSelectionTasks(selectionDoc, { store, claims, answers: options.answers })
    : null;

  let degradationLevel;
  if (resolved.track === 'sandbox') {
    degradationLevel = 'L0';
  } else if (!hasCorpus || !hasQueries) {
    degradationLevel = 'L3';
  } else {
    degradationLevel = 'L2';
    if (gapScore?.status === 'complete') degradationLevel = 'L1';
    if (degradationLevel === 'L1' && selectionScore?.status === 'complete') degradationLevel = 'L0';
  }

  if (resolved.track === 'real') {
    if (!targetExists) {
      limitations.unshift(`真实工作区不存在：${target}`);
    } else if (!hasCorpus) {
      limitations.unshift('真实工作区缺少知识库页面（wiki/ 为空或无法解析）');
    }
    if (!hasQueries) limitations.push('缺少评测查询集 eval/queries.json');
    if (degradationLevel === 'L3') {
      limitations.push('真实语料未接入：不计算任何质量指标（不使用 0 冒充）');
    } else {
      if (!hasGapLabels) {
        limitations.push('未冻结盲标缺口集（eval/real/gap-labels.json），最高 L2');
      } else if (degradationLevel !== 'L1' && degradationLevel !== 'L0') {
        limitations.push(
          `盲标样本不足（正样本 ${gapScore?.positives ?? 0} 条、负样本 ${gapScore?.negatives ?? 0} 条，均需 ≥5），L1 未达成`,
        );
      }
      if (!hasSelectionTasks) {
        limitations.push('未冻结选型任务集（eval/real/selection-tasks.json），L0 未达成');
      } else if (degradationLevel !== 'L0') {
        limitations.push('选型任务样本不足或未提供系统输出，L0 未达成');
      }
    }
  } else {
    limitations.push('沙箱轨道使用内置夹具语料，仅用于回归验证，不代表真实知识水平');
  }

  return {
    ...resolved,
    target_exists: targetExists,
    has_corpus: hasCorpus,
    has_queries: hasQueries,
    has_gap_labels: hasGapLabels,
    has_selection_tasks: hasSelectionTasks,
    degradation_level: degradationLevel,
    limitations,
    store,
    pages,
    queries: hasQueries ? safeLoadQueries(target) : [],
    claims,
    gapDoc,
    gapScore,
    selectionDoc,
    selectionScore,
  };
}

/** 解析评测工作区契约（resolveEvalWorkspace）。 */
export function resolveEvalWorkspace(baseWorkDir, options = {}) {
  const analysis = analyzeTarget(baseWorkDir, options);
  return {
    track: analysis.track,
    requested: analysis.requested,
    target_work_dir: analysis.target_work_dir,
    target_exists: analysis.target_exists,
    has_corpus: analysis.has_corpus,
    has_queries: analysis.has_queries,
    has_gap_labels: analysis.has_gap_labels,
    has_selection_tasks: analysis.has_selection_tasks,
    degradation_level: analysis.degradation_level,
    limitations: analysis.limitations,
  };
}

function runQueryEvaluation(target, analysis) {
  const empty = emptyQueryMetrics();
  if (!analysis.store || !analysis.has_queries || !analysis.queries.length) {
    return { metrics: empty, error: null };
  }
  try {
    const glossary = loadGlossary(target);
    const result = evaluateQueries(analysis.store, glossary, buildSearchIndex(analysis.store), analysis.queries);
    return {
      metrics: {
        total: result.totals.queries,
        hit: result.totals.hits,
        hit_rate: result.totals.queries ? result.totals.hit_rate : null,
        coverage_gaps: result.totals.coverage_gaps,
        details: result.results.map((row) => ({
          query_id: row.query_id,
          hit: row.hit,
          coverage_gap: row.coverage_gap,
        })),
      },
      error: null,
    };
  } catch (error) {
    return { metrics: empty, error };
  }
}

function evalReportChecksum(report) {
  const payload = { ...report };
  delete payload.checksum;
  delete payload.generated_at;
  delete payload.source_digest;
  return sha256Checksum(payload);
}

function buildGapSection(analysis) {
  if (!analysis.gapScore) {
    return {
      status: 'pending_validation',
      precision: null,
      recall: null,
      fpr: null,
      positives: 0,
      negatives: 0,
      splits: {},
      checksum: null,
    };
  }
  return {
    status: analysis.gapScore.status,
    precision: analysis.gapScore.precision,
    recall: analysis.gapScore.recall,
    fpr: analysis.gapScore.fpr,
    positives: analysis.gapScore.positives,
    negatives: analysis.gapScore.negatives,
    splits: analysis.gapScore.splits,
    checksum: analysis.gapDoc.checksum,
  };
}

function buildSelectionSection(analysis) {
  if (!analysis.selectionScore) {
    return {
      status: 'pending_validation',
      evidence_presence: null,
      missing_evidence: [],
      expert_consistency: null,
      checksum: null,
    };
  }
  return {
    status: analysis.selectionScore.status,
    evidence_presence: analysis.selectionScore.evidence_presence,
    missing_evidence: analysis.selectionScore.missing_evidence,
    expert_consistency: analysis.selectionScore.expert_consistency,
    checksum: analysis.selectionDoc.checksum,
  };
}

/**
 * evaluateWorkspace：生成双轨评测报告（不落盘；落盘见 writeEvalReport）。
 * L3 时质量指标显式 null，绝不用 0 或空数组冒充完整。
 */
export function evaluateWorkspace(baseWorkDir, options = {}) {
  const now = options.now ?? new Date().toISOString();
  const base = path.resolve(baseWorkDir ?? DEFAULT_WORK);
  const analysis = analyzeTarget(base, options);
  const queryEval = runQueryEvaluation(analysis.target_work_dir, analysis);
  let queryMetrics = queryEval.metrics;
  let metricsSource = 'none';

  if (analysis.track === 'sandbox') {
    const finalReport = readJson(path.join(workPaths(base).reports, 'final.json'), null);
    if (finalReport && typeof finalReport.query_total === 'number') {
      queryMetrics = {
        total: finalReport.query_total,
        hit: typeof finalReport.query_hits === 'number' ? finalReport.query_hits : 0,
        hit_rate: typeof finalReport.query_hit_rate === 'number' ? finalReport.query_hit_rate : null,
        coverage_gaps: typeof finalReport.coverage_gaps === 'number' ? finalReport.coverage_gaps : 0,
        details: queryMetrics.details,
      };
      metricsSource = 'reports/final.json';
    }
  } else if (analysis.degradation_level !== 'L3' && queryMetrics.total > 0) {
    metricsSource = 'eval/reports/real/latest.json';
  }

  const limitations = analysis.limitations.slice();
  if (queryEval.error) limitations.push(`查询评测失败：${queryEval.error.message}`);

  let status;
  if (analysis.track === 'sandbox') {
    status = analysis.has_corpus ? 'complete' : 'insufficient_data';
  } else if (analysis.degradation_level === 'L3') {
    status = 'pending_validation';
  } else {
    status = queryMetrics.total > 0 ? 'complete' : 'insufficient_data';
  }

  const sampleSize = {
    pages: analysis.pages,
    claims: analysis.claims.length,
    queries: queryMetrics.total,
    gap_labels: analysis.gapDoc ? analysis.gapDoc.labels.length : 0,
    selection_tasks: analysis.selectionDoc ? analysis.selectionDoc.tasks.length : 0,
  };

  const report = {
    schema_version: EVAL_REPORT_SCHEMA_VERSION,
    track: analysis.track,
    workspace_path: analysis.target_work_dir,
    generated_at: now,
    source_digest: safeDigest(analysis.target_work_dir),
    degradation_level: analysis.degradation_level,
    status,
    sample_size: sampleSize,
    queries: queryMetrics,
    gap_labels: buildGapSection(analysis),
    selection_tasks: buildSelectionSection(analysis),
    metrics_source: metricsSource,
    limitations,
    checksum: null,
  };
  report.checksum = evalReportChecksum(report);
  return report;
}

function reportDir(base, track) {
  return path.join(workPaths(base).eval, 'reports', track);
}

function atomicWriteFile(file, writer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    writer(temp);
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
  }
}

function atomicWriteJson(file, value) {
  atomicWriteFile(file, (temp) => writeJson(temp, value));
}

function atomicWriteText(file, text) {
  atomicWriteFile(file, (temp) => fs.writeFileSync(temp, text, 'utf8'));
}

function compactTimestamp(iso) {
  const parsed = new Date(iso);
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return `${date.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

function formatRate(value) {
  return value === null || value === undefined ? '不可用（样本不足）' : `${(value * 100).toFixed(1)}%`;
}

/** 生成 latest.md 内容：轨道、降级、样本、限制与复跑命令。 */
export function buildEvalReportMarkdown(report) {
  const lines = [
    '# Wiki RSI 双轨评测报告',
    '',
    `- 轨道：${report.track}`,
    `- 工作区：${report.workspace_path}`,
    `- 降级等级：${report.degradation_level}`,
    `- 状态：${report.status}`,
    `- 生成时间：${report.generated_at}`,
    `- 来源提交：${report.source_digest ?? '未知（目标工作区无 Git 提交）'}`,
    `- 指标来源：${report.metrics_source}`,
    `- 校验和：${report.checksum}`,
    '',
    '## 样本量',
    '',
    '| 页面 | Claim | 查询 | 盲标 | 选型任务 |',
    '| ---: | ---: | ---: | ---: | ---: |',
    `| ${report.sample_size.pages} | ${report.sample_size.claims} | ${report.sample_size.queries} | ${report.sample_size.gap_labels} | ${report.sample_size.selection_tasks} |`,
    '',
    '## 查询评测',
    '',
    `- 查询总数：${report.queries.total}`,
    `- Top-3 命中：${report.queries.hit}（命中率 ${formatRate(report.queries.hit_rate)}）`,
    `- 未覆盖查询：${report.queries.coverage_gaps}`,
    '',
    '## 盲标缺口集',
    '',
    `- 状态：${report.gap_labels.status}`,
    `- 精确率：${formatRate(report.gap_labels.precision)}`,
    `- 召回率：${formatRate(report.gap_labels.recall)}`,
    `- 误报率 FPR：${formatRate(report.gap_labels.fpr)}`,
    `- 正/负样本：${report.gap_labels.positives} / ${report.gap_labels.negatives}`,
    '',
    '## 选型任务',
    '',
    `- 状态：${report.selection_tasks.status}`,
    `- 证据存在率：${formatRate(report.selection_tasks.evidence_presence)}`,
    `- 专家一致率：${formatRate(report.selection_tasks.expert_consistency)}`,
    `- 缺失证据：${report.selection_tasks.missing_evidence.length} 条`,
    '',
    '## 限制',
    '',
  ];
  if (report.limitations.length) {
    for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  } else {
    lines.push('- 无');
  }
  lines.push(
    '',
    '## 复跑命令',
    '',
    `\`\`\`bash
node src/commands/eval.mjs --workspace ${report.track}
node src/commands/eval.mjs --workspace ${report.track} --json
\`\`\``,
    '',
  );
  return `${lines.join('\n')}\n`;
}

/**
 * 落盘评测报告：latest.json + 时间戳副本 + latest.md，全部原子写。
 * 只写 eval/reports/<track>/，绝不覆盖 reports/final.json。
 */
export function writeEvalReport(baseWorkDir, report) {
  if (!report || typeof report !== 'object') throw new Error('评测报告缺失，无法写入');
  if (!EVAL_TRACKS.includes(report.track)) throw invalidTrack(report.track);
  const base = path.resolve(baseWorkDir ?? DEFAULT_WORK);
  const dir = reportDir(base, report.track);
  const jsonPath = path.join(dir, 'latest.json');
  const stampPath = path.join(dir, `${compactTimestamp(report.generated_at)}.json`);
  const markdownPath = path.join(dir, 'latest.md');
  const markdown = buildEvalReportMarkdown(report);
  atomicWriteJson(jsonPath, report);
  atomicWriteJson(stampPath, report);
  atomicWriteText(markdownPath, markdown);
  return { json_path: jsonPath, markdown_path: markdownPath };
}

/** 读取指定轨道的最新评测报告；不存在返回 null。 */
export function loadEvalReport(baseWorkDir, { track = 'sandbox' } = {}) {
  if (!EVAL_TRACKS.includes(track)) throw invalidTrack(track);
  const file = path.join(reportDir(path.resolve(baseWorkDir ?? DEFAULT_WORK), track), 'latest.json');
  if (!fs.existsSync(file)) return null;
  return readJson(file, null);
}
