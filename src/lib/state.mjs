import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initRepo, commitAll, gitAvailable } from './git.mjs';
import { DEFAULT_SCHEDULE } from './schedule-defaults.mjs';
import { DEFAULT_USERS } from './users-defaults.mjs';
import { ensurePolicyWorkspace } from './policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const FIXTURES = path.join(REPO_ROOT, 'fixtures', 'sandbox');
export const DEFAULT_WORK = path.resolve(REPO_ROOT, '.work');

export function workPaths(workDir = DEFAULT_WORK) {
  return {
    root: workDir,
    wiki: path.join(workDir, 'wiki'),
    raw: path.join(workDir, 'raw'),
    rawDocs: path.join(workDir, 'raw', 'docs'),
    sources: path.join(workDir, 'sources'),
    glossary: path.join(workDir, 'glossary.json'),
    rawIndex: path.join(workDir, 'raw', 'index.json'),
    claimsDir: path.join(workDir, 'claims'),
    claimsFile: path.join(workDir, 'claims', 'claims.json'),
    decisions: path.join(workDir, 'claims', 'decisions.jsonl'),
    ingestState: path.join(workDir, 'claims', 'ingest-state.json'),
    eval: path.join(workDir, 'eval'),
    defects: path.join(workDir, 'eval', 'defects.json'),
    queries: path.join(workDir, 'eval', 'queries.json'),
    challengeQueries: path.join(workDir, 'eval', 'challenge-queries.json'),
    staging: path.join(workDir, 'staging'),
    reviews: path.join(workDir, 'reviews'),
    reports: path.join(workDir, 'reports'),
    state: path.join(workDir, 'state'),
    batches: path.join(workDir, 'state', 'batches'),
    policy: path.join(workDir, 'state', 'policy.json'),
    policyDir: path.join(workDir, 'policy'),
    policyActiveFile: path.join(workDir, 'policy', 'active.json'),
    policyVersionsDir: path.join(workDir, 'policy', 'versions'),
    policyConstitutionFile: path.join(workDir, 'policy', 'constitution.json'),
    policyValidationFile: path.join(workDir, 'policy', 'validation-set.json'),
    policyOverridesFile: path.join(workDir, 'policy', 'enterprise-overrides.json'),
    guidelinesDir: path.join(workDir, 'policy', 'guidelines'),
    policyCandidatesDir: path.join(workDir, 'state', 'policy-candidates'),
    policyEvents: path.join(workDir, 'state', 'policy-events.jsonl'),
    connectorsConfig: path.join(workDir, 'state', 'connectors.json'),
    agentRuns: path.join(workDir, 'state', 'agent-runs.jsonl'),
    viewsDir: path.join(workDir, 'views'),
    viewsManifest: path.join(workDir, 'views', 'manifest.json'),
    schedule: path.join(workDir, 'state', 'schedule.json'),
    scanRuns: path.join(workDir, 'state', 'scan-runs.jsonl'),
    scanLock: path.join(workDir, 'state', 'scan.lock'),
    events: path.join(workDir, 'state', 'events.jsonl'),
    interactions: path.join(workDir, 'state', 'interactions.jsonl'),
    liveGaps: path.join(workDir, 'state', 'gaps-live.json'),
    summary: path.join(workDir, 'state', 'summary.json'),
    usersFile: path.join(workDir, 'state', 'users.json'),
    scanCheckpoints: path.join(workDir, 'state', 'scan-checkpoints.json'),
    notifications: path.join(workDir, 'state', 'notifications.jsonl'),
    materialRequests: path.join(workDir, 'state', 'material-requests.json'),
    decisionWindow: path.join(workDir, 'state', 'decision-window.json'),
    // v1.0 阶段 A1：进化账本与认证地基（默认不创建，仅显式启用或写入时使用）。
    evolutionDir: path.join(workDir, 'evolution'),
    evolutionRecords: path.join(workDir, 'evolution', 'records'),
    evolutionExperiments: path.join(workDir, 'evolution', 'experiments'),
    evolutionLedger: path.join(workDir, 'state', 'evolution-ledger.jsonl'),
    evolutionLedgerLock: path.join(workDir, 'state', 'evolution-ledger.lock'),
    evolutionLock: path.join(workDir, 'state', 'evolution.lock'),
    evolutionConfig: path.join(workDir, 'state', 'evolution-config.json'),
    evolutionGrants: path.join(workDir, 'state', 'evolution-grants.json'),
    selfManifest: path.join(workDir, 'state', 'self-manifest.json'),
    metaDir: path.join(workDir, 'meta'),
    metaRules: path.join(workDir, 'meta', 'rules.json'),
    metaEvents: path.join(workDir, 'meta', 'meta-events.jsonl'),
    authConfig: path.join(workDir, 'state', 'auth.json'),
    uploads: path.join(workDir, 'uploads'),
    jointQueries: path.join(workDir, 'state', 'joint-queries.jsonl'),
    ragSources: path.join(workDir, 'state', 'rag-sources.json'),
    log: path.join(workDir, 'wiki', 'log.md'),
    indexPath: path.join(workDir, 'wiki', 'index.md'),
    gitDir: path.join(workDir, '.git'),
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function ensureWork(workDir = DEFAULT_WORK, { reset = false } = {}) {
  if (!gitAvailable()) throw new Error('需要 Git 才能运行审计/回滚演示，请先安装 Git');
  if (reset && fs.existsSync(workDir)) {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  if (!fs.existsSync(workDir)) {
    fs.mkdirSync(workDir, { recursive: true });
    fs.cpSync(FIXTURES, workDir, { recursive: true });
  }
  const p = workPaths(workDir);
  for (const dir of [p.staging, p.reviews, p.reports, p.state, p.batches, p.claimsDir]) ensureDir(dir);
  if (!fs.existsSync(p.events)) fs.writeFileSync(p.events, '', 'utf8');
  if (!fs.existsSync(p.claimsFile)) writeJson(p.claimsFile, { version: 1, updated_at: null, claims: [] });
  if (!fs.existsSync(p.decisions)) fs.writeFileSync(p.decisions, '', 'utf8');
  if (!fs.existsSync(p.ingestState)) writeJson(p.ingestState, { version: 1, docs: {} });
  if (!fs.existsSync(p.policy)) {
    writeJson(p.policy, {
      regression: {
        enabled: true,
        metrics: ['query_hit_rate', 'repair_rate'],
        tolerance: 0,
        require_baseline: true,
        directions: {
          false_positives: 'lower',
          coverage_gaps: 'lower',
          pending_count: 'lower',
        },
      },
    });
  }
  if (!fs.existsSync(p.schedule)) {
    writeJson(p.schedule, { schedule: DEFAULT_SCHEDULE });
  } else {
    // v0.9 迁移：为已有工作区的 schedule.json 补上 full_scan 每日任务（mode 不变）。
    const existing = readJson(p.schedule, null);
    if (existing?.schedule && existing.schedule.full_scan === undefined) {
      writeJson(p.schedule, {
        schedule: { ...existing.schedule, full_scan: DEFAULT_SCHEDULE.full_scan },
      });
    }
  }
  ensurePolicyWorkspace(workDir);
  // v0.9 双角色配置：默认 role = system，保持 v0.1–v0.8 既有行为不变。
  if (!fs.existsSync(p.usersFile)) writeJson(p.usersFile, DEFAULT_USERS);
  if (!fs.existsSync(path.join(p.gitDir))) {
    initRepo(workDir);
    commitAll(workDir, 'fixture: 冻结基线（预埋缺陷）');
  }
  return p;
}

export function resetWork(workDir = DEFAULT_WORK) {
  return ensureWork(workDir, { reset: true });
}

export function readJson(file, fallback = null) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function appendEvent(workDir, event) {
  const p = workPaths(workDir);
  ensureDir(path.dirname(p.events));
  fs.appendFileSync(p.events, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8');
}

export function readEvents(workDir) {
  const p = workPaths(workDir);
  if (!fs.existsSync(p.events)) return [];
  return fs.readFileSync(p.events, 'utf8').split('\n').filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

export function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function todayISO() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}
