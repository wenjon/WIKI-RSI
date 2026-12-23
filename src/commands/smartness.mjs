/**
 * A2 阶段「智能成长最小版」D10 CLI：diagnose | quiz | report。
 *
 * 用法: node src/commands/smartness.mjs diagnose|quiz|report [--space root] [--json] [--work <dir>]
 * - diagnose：重建术语索引 + 知识健康诊断 + 问题待办，并写 views/smartness 派生视图。
 * - quiz：生成遮蔽来源的自测题集并运行，写 views/smartness/quiz-report.json。
 * - report：生成六维记分卡，写 views/smartness/scorecard.json。
 * 未知子命令 exit 1；--work 支持测试用临时工作区。
 */
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_WORK, readJson, workPaths } from '../lib/state.mjs';
import { parseArgs, printJson } from '../lib/cli.mjs';
import {
  loadCompetencyQuestions,
  seedCompetencyQuestionsFromQueries,
  writeCompetencyCoverage,
} from '../lib/competency.mjs';
import { diagnoseKnowledgeHealth, writeHealthReport } from '../lib/health.mjs';
import { buildQuestionBacklog, writeQuestionBacklog } from '../lib/question-backlog.mjs';
import { rebuildTermIndex } from '../lib/terms.mjs';
import { generateQuiz, runQuiz, writeQuizReport } from '../lib/quiz.mjs';
import { buildSmartnessScorecard, writeSmartnessScorecard } from '../lib/scorecard.mjs';

function usage() {
  return '用法: node src/commands/smartness.mjs diagnose|quiz|report [--space root] [--json] [--work <dir>]';
}

function writeLine(text = '') {
  process.stdout.write(`${text}\n`);
}

/** 问题库为空时用评测查询做冷启动 seed；失败不阻塞诊断。 */
function ensureCompetencyQuestions(workDir, { now }) {
  const doc = loadCompetencyQuestions(workDir);
  if (doc.questions.length) return doc;
  const queriesFile = workPaths(workDir).queries;
  if (!readJson(queriesFile, null)) return doc;
  try {
    return seedCompetencyQuestionsFromQueries(workDir, { now }).doc;
  } catch (error) {
    process.stderr.write(`警告：能力问题库冷启动失败（已跳过）：${error.message}\n`);
    return doc;
  }
}

function printDiagnoseSummary({ competency, health, backlog, terms }) {
  writeLine('=== 智能成长诊断 ===');
  writeLine(`术语索引：共 ${terms.summary.terms} 条，冲突 ${terms.summary.conflicts} 条，关联生效事实 ${terms.summary.claims_linked} 条`);
  const severity = health.summary.severity;
  writeLine(`知识健康：共检出 ${health.summary.total} 条缺陷（high ${severity.high} / medium ${severity.medium} / low ${severity.low}）`);
  const topDebt = health.debt.slice(0, 5);
  if (topDebt.length) {
    writeLine('知识债优先级 top：');
    for (const item of topDebt) {
      writeLine(`- #${item.rank} ${item.type} ${item.issue_id} 得分 ${item.priority_score}（${item.severity}）`);
    }
  } else {
    writeLine('知识债：无（样本为空时该结论不具统计意义）');
  }
  writeLine(`能力覆盖：${competency.summary.complete}/${competency.summary.total} 个 CQ 全量覆盖，部分覆盖 ${competency.summary.partial}，缺失 ${competency.summary.missing}`);
  writeLine(`问题待办：候选 ${backlog.summary.candidates} 条，入列 ${backlog.summary.questions} 条，抑制 ${backlog.summary.suppressed} 条（忽略 ${backlog.summary.ignored} / 冷却 ${backlog.summary.cooldown} / 配额 ${backlog.summary.quota}）`);
  if (health.system_degradation.length) {
    writeLine(`系统降级（不计入知识债）：${health.system_degradation.length} 项`);
    for (const item of health.system_degradation) writeLine(`- ${item.code}：${item.detail}`);
  } else {
    writeLine('系统降级：无');
  }
  writeLine('派生视图已写入 views/smartness（competency / health / question-backlog / terms）。');
}

function printQuizSummary(result) {
  const { report, counts } = result;
  writeLine('=== 智能成长自测 ===');
  writeLine(`题集：${counts.total} 题（CQ ${counts.from_cq} / 事实 ${counts.from_claim} / 页面 ${counts.from_page}）`);
  writeLine(`通过：${report.passed}/${report.total}，失败 ${report.failed}，通过率 ${report.pass_rate === null ? '样本不足' : report.pass_rate}`);
  const byFailure = report.by_failure;
  writeLine(`失败分类：证据缺失 ${byFailure.coverage_missing} / 检索未命中 ${byFailure.retrieval_failure} / 综合失败 ${byFailure.synthesis_failure} / 评分异常 ${byFailure.scorer_error}`);
  writeLine(`公开题面：${result.quiz_path}`);
  writeLine(`私有答案：${result.answers_path}`);
  writeLine('自测报告已写入 views/smartness/quiz-report.json（不写回 Claim）。');
}

function printScorecardSummary(scorecard) {
  writeLine('=== 智能成长记分卡 ===');
  for (const [name, dimension] of Object.entries(scorecard.dimensions)) {
    const label = dimension.status === 'complete' ? '可计算' : '样本不足';
    const sample = typeof dimension.sample_size === 'number' ? `，样本 ${dimension.sample_size}` : '';
    writeLine(`- ${name}: ${label}${sample}${dimension.reason ? `（${dimension.reason}）` : ''}`);
  }
  writeLine('记分卡逐维度披露状态，不输出综合分。已写入 views/smartness/scorecard.json。');
}

async function main() {
  const { positional, flags } = parseArgs();
  const subcommand = positional[0];
  if (!subcommand) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 1;
    return;
  }
  const workDir = path.resolve(typeof flags.work === 'string' ? flags.work : DEFAULT_WORK);
  const spaceId = typeof flags.space === 'string' ? flags.space : 'root';
  const asJson = flags.json === true;
  const now = new Date().toISOString();

  if (subcommand === 'diagnose') {
    const competencyDoc = ensureCompetencyQuestions(workDir, { now });
    const competency = writeCompetencyCoverage(workDir, { spaceId, now, questions: competencyDoc.questions }).report;
    const health = diagnoseKnowledgeHealth(workDir, { spaceId, now, competencyQuestions: competencyDoc.questions });
    writeHealthReport(workDir, health);
    const backlog = buildQuestionBacklog(workDir, { spaceId, now, health });
    writeQuestionBacklog(workDir, backlog);
    const terms = rebuildTermIndex(workDir, { now });
    if (asJson) {
      printJson({ competency, health, backlog, terms: terms.report });
      return;
    }
    printDiagnoseSummary({ competency, health, backlog, terms: terms.report });
    return;
  }

  if (subcommand === 'quiz') {
    const generated = generateQuiz(workDir, { spaceId, now });
    const report = runQuiz(workDir, { quizPath: generated.quiz_path, answersPath: generated.answers_path, now });
    writeQuizReport(workDir, report);
    if (asJson) {
      printJson({ counts: generated.counts, quiz_path: generated.quiz_path, answers_path: generated.answers_path, report });
      return;
    }
    printQuizSummary({ ...generated, report });
    return;
  }

  if (subcommand === 'report') {
    const scorecard = buildSmartnessScorecard(workDir, { spaceId, now });
    writeSmartnessScorecard(workDir, scorecard);
    if (asJson) {
      printJson({ scorecard });
      return;
    }
    printScorecardSummary(scorecard);
    return;
  }

  process.stderr.write(`错误：未知子命令「${subcommand}」\n${usage()}\n`);
  process.exitCode = 1;
}

main().catch((error) => {
  const code = error?.code ? `（${error.code}）` : '';
  process.stderr.write(`智能成长失败${code}：${error.message}\n`);
  process.exitCode = 1;
});
