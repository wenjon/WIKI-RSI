import { OPERATIONS } from './candidates.mjs';
import { loadActivePolicyConfig } from './policy-config.mjs';

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/i;

export function parseVersion(version) {
  const m = String(version ?? '').trim().match(VERSION_RE);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

export function compareVersion(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

function check(rule, passed, detail) {
  return { rule, passed, detail };
}

function pageData(candidate) {
  return candidate.proposed_value?.page ?? null;
}

export function gateCandidate(candidate, { store, glossary, today = new Date().toISOString().slice(0, 10), policyConfig = null }) {
  const config = policyConfig ?? loadActivePolicyConfig(store.workDir);
  const noteMinLength = config.gates.note_min_length;
  const checks = [];

  checks.push(check('whitelist', OPERATIONS.includes(candidate.operation),
    OPERATIONS.includes(candidate.operation) ? '操作在白名单内' : `非法操作: ${candidate.operation}`));

  const schemaOk = Boolean(candidate.candidate_id && candidate.operation && (candidate.page_id || pageData(candidate)));
  checks.push(check('schema', schemaOk, schemaOk ? '候选字段齐全' : '候选缺少 candidate_id/operation/page_id'));

  if (candidate.operation === 'CREATE_PAGE') {
    const page = pageData(candidate);
    const errors = [];
    if (!page) errors.push('缺少页面数据');
    else {
      if (!page.id) errors.push('缺少 id');
      if (!page.title) errors.push('缺少 title');
      if (!['concept', 'entity', 'rule'].includes(page.type)) errors.push('非法页面 type');
      if (!['active', 'draft', 'stale', 'disputed'].includes(page.status)) errors.push('非法页面 status');
      if (page.id && store.get(page.id)) errors.push(`页面 ${page.id} 已存在`);
    }
    checks.push(check('create', errors.length === 0, errors.join('；') || '新页面字段合法'));
    const sourceIds = (page?.sources ?? []).map((s) => s.doc_id);
    const missing = sourceIds.filter((id) => !glossary.getDoc(id));
    checks.push(check('source', missing.length === 0, missing.length ? `来源不存在: ${missing.join(', ')}` : '新页面来源合法或为空'));
  } else {
    const page = candidate.page_id ? store.get(candidate.page_id) : null;
    checks.push(check('target', Boolean(page), page ? `目标页面存在: ${page.id}` : `目标页面不存在: ${candidate.page_id}`));
    checks.push(check('protected', !(page?.protected ?? false),
      page?.protected ? '保护页禁止自动应用，需人工处理' : '非保护页'));
  }

  if (candidate.operation === 'REPLACE_LINK') {
    const page = store.get(candidate.page_id);
    const from = candidate.proposed_value?.from;
    const to = candidate.proposed_value?.to;
    const fromPresent = page ? page.body.includes(`[[${from}]]`) : false;
    const toExists = Boolean(store.resolve(to));
    checks.push(check('link', fromPresent && toExists,
      `${fromPresent ? '源链接存在' : '源链接不存在'}；${toExists ? '目标页面存在' : '目标页面不存在'}`));
  }

  if (candidate.operation === 'UPDATE_SOURCE') {
    const docId = candidate.proposed_value?.doc_id;
    const fromVersion = candidate.proposed_value?.from_version;
    const toVersion = candidate.proposed_value?.to_version;
    const doc = glossary.getDoc(docId);
    const toEntry = glossary.getVersion(docId, toVersion);
    checks.push(check('source', Boolean(doc && toEntry),
      doc ? (toEntry ? `来源 ${docId} 版本 ${toVersion} 存在` : `来源 ${docId} 没有版本 ${toVersion}`) : `来源不存在: ${docId}`));
    const cmp = compareVersion(toVersion, fromVersion);
    checks.push(check('monotonic', cmp !== null && cmp >= 0,
      cmp === null ? '版本号不可比较' : (cmp >= 0 ? '版本单调不降' : `版本回退: ${fromVersion} → ${toVersion}`)));
    const effective = candidate.proposed_value?.effective ?? toEntry?.effective;
    checks.push(check('effective', !(effective && effective > today),
      effective && effective > today ? `新版本生效日期 ${effective} 尚未到达（今天 ${today}）` : `版本已生效（${effective ?? '无日期'}）`));
  }

  if (candidate.operation === 'ADD_CONFLICT') {
    const page = store.get(candidate.page_id);
    const key = candidate.proposed_value?.key;
    const attr = page?.attributes.find((a) => a.key === key);
    checks.push(check('conflict', Boolean(attr), attr ? `属性 ${key} 存在` : `属性 ${key} 不存在`));
  }

  if (candidate.operation === 'ADD_ALIAS') {
    const page = store.get(candidate.page_id);
    const alias = candidate.proposed_value?.alias;
    const exists = page?.aliases.some((a) => a === alias) || page?.title === alias || page?.id === alias;
    checks.push(check('alias', Boolean(alias) && !exists, exists ? `别名已存在: ${alias}` : `别名可新增: ${alias}`));
  }

  if (candidate.operation === 'APPEND_SECTION') {
    const page = store.get(candidate.page_id);
    const body = String(candidate.proposed_value?.body ?? '').trim();
    const duplicate = Boolean(page && body && page.body.includes(body));
    checks.push(check('note_content', body.length >= noteMinLength,
      body.length >= noteMinLength ? '备注内容有效' : `备注内容为空或过短（至少 ${noteMinLength} 字符）`));
    checks.push(check('note_duplicate', !duplicate,
      duplicate ? '页面中已存在相同备注' : '备注内容未重复'));
  }

  const failed = checks.filter((c) => !c.passed).map((c) => c.rule);
  return {
    passed: failed.length === 0,
    requires_review: failed.includes('protected'),
    failed_rules: failed,
    checks,
    checked_at: new Date().toISOString(),
  };
}

export function gateCandidates(candidates, { store, glossary, policyConfig = null, maxPerPage = undefined, maxBatch = undefined } = {}) {
  const config = policyConfig ?? loadActivePolicyConfig(store.workDir);
  const perPageLimit = typeof maxPerPage === 'number' ? maxPerPage : config.gates.max_per_page;
  const batchLimit = typeof maxBatch === 'number' ? maxBatch : config.gates.max_batch;
  const perPage = new Map();
  const results = [];
  let batchCount = 0;
  for (const candidate of candidates) {
    batchCount++;
    const gate = gateCandidate(candidate, { store, glossary, policyConfig: config });
    if (gate.passed) {
      const pageKey = candidate.page_id ?? pageData(candidate)?.id ?? '';
      perPage.set(pageKey, (perPage.get(pageKey) ?? 0) + 1);
      if (perPage.get(pageKey) > perPageLimit) {
        gate.passed = false;
        gate.failed_rules.push('rate');
        gate.checks.push(check('rate', false, `单页候选超过 ${perPageLimit} 条: ${pageKey}`));
      }
    }
    if (batchCount > batchLimit) {
      gate.passed = false;
      gate.failed_rules.push('rate');
      gate.checks.push(check('rate', false, `单批候选超过 ${batchLimit} 条`));
    }
    results.push(gate);
  }
  return results;
}

export function summarizeGates(gates) {
  const failed = gates.filter((g) => !g.passed);
  return {
    total: gates.length,
    passed: gates.length - failed.length,
    failed: failed.length,
    failed_rules: failed.map((g) => g.failed_rules).flat(),
  };
}
