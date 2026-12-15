import fs from 'node:fs';
import path from 'node:path';
import { WikiStore, normalizePage, validatePage, serializePageObject, writePage, rebuildIndexFile } from './store.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { readCandidates, updateCandidate } from './candidates.mjs';
import { gateCandidates } from './gates.mjs';
import { workPaths, appendEvent, readJson, writeJson, nowStamp, todayISO } from './state.mjs';
import * as git from './git.mjs';

const clone = (value) => JSON.parse(JSON.stringify(value));

export function appendChangelog(body, line) {
  const trimmed = body.trimEnd();
  if (trimmed.includes('## 变更记录')) {
    return `${trimmed}\n- ${line}\n`;
  }
  return `${trimmed}\n\n## 变更记录\n- ${line}\n`;
}

function appendSectionBeforeChangelog(body, section, note) {
  const marker = '## 变更记录';
  const block = `## ${section}\n\n${note}`;
  const index = body.indexOf(marker);
  if (index === -1) return `${body.trimEnd()}\n\n${block}\n`;
  return `${body.slice(0, index).trimEnd()}\n\n${block}\n\n${body.slice(index)}`;
}

export function applyOperations(store, candidates, glossary, workDir) {
  const pages = new Map();
  for (const [id, page] of store.pages) pages.set(id, clone(page));
  const changed = new Set();
  const applied = [];
  const today = todayISO();

  for (const candidate of candidates) {
    const value = candidate.proposed_value ?? {};
    if (candidate.operation === 'CREATE_PAGE') {
      const data = value.page;
      if (!data) throw new Error(`候选 ${candidate.candidate_id} 缺少页面数据`);
      if (pages.has(data.id)) throw new Error(`页面已存在: ${data.id}`);
      const normalized = normalizePage(data, path.join(workDir, 'wiki', `${data.id}.md`));
      normalized.body = data.body ?? `# ${normalized.title}\n`;
      pages.set(normalized.id, normalized);
      changed.add(normalized.id);
      applied.push(candidate);
      continue;
    }

    const page = pages.get(candidate.page_id);
    if (!page) throw new Error(`目标页面不存在: ${candidate.page_id}`);

    if (candidate.operation === 'APPEND_SECTION') {
      const note = String(value.body ?? '').trim();
      if (!note) throw new Error('缺少工程师备注内容');
      if (page.body.includes(note)) throw new Error('页面中已存在相同备注');
      const section = String(value.section ?? '工程师备注').trim() || '工程师备注';
      page.body = appendSectionBeforeChangelog(page.body, section, note);
      page.body = appendChangelog(page.body, `${today} 追加工程师备注（交互 ${value.interaction_id ?? candidate.candidate_id}，候选 ${candidate.candidate_id}）`);
    } else if (candidate.operation === 'ADD_ALIAS') {
      const alias = value.alias;
      if (!alias) throw new Error('缺少 alias');
      if (!page.aliases.includes(alias)) page.aliases.push(alias);
      page.body = appendChangelog(page.body, `${today} 新增别名「${alias}」（候选 ${candidate.candidate_id}）`);
    } else if (candidate.operation === 'REPLACE_LINK') {
      const from = value.from;
      const to = value.to;
      if (!from || !to) throw new Error('缺少链接替换的 from/to');
      page.body = page.body.split(`[[${from}]]`).join(`[[${to}]]`);
      page.body = appendChangelog(page.body, `${today} 断链 ${from} 修正为 ${to}（候选 ${candidate.candidate_id}）`);
    } else if (candidate.operation === 'UPDATE_SOURCE') {
      const source = page.sources.find((s) => s.doc_id === value.doc_id);
      if (!source) throw new Error(`页面没有来源 ${value.doc_id}`);
      const entry = glossary.getVersion(value.doc_id, value.to_version);
      source.version = value.to_version;
      source.status = entry?.status ?? source.status;
      source.effective = entry?.effective ?? source.effective;
      page.body = appendChangelog(page.body, `${today} 来源 ${value.doc_id} 更新至 ${value.to_version}（候选 ${candidate.candidate_id}）`);
    } else if (candidate.operation === 'MARK_STALE') {
      page.status = 'stale';
      page.valid_to = today;
      page.body = appendChangelog(page.body, `${today} 来源 ${value.doc_id} 已更新至 ${value.to_version}，页面标记过期，待人工复核正文（候选 ${candidate.candidate_id}）`);
    } else if (candidate.operation === 'ADD_CONFLICT') {
      page.conflicts.push({
        key: value.key,
        scope: value.scope,
        value: value.value,
        other_page: value.other_page,
        other_value: value.other_value,
        marked_at: today,
        candidate_id: candidate.candidate_id,
      });
      page.status = 'disputed';
      page.body = appendChangelog(page.body, `${today} 标记属性「${value.key}」与 ${value.other_page} 取值冲突（${value.value} vs ${value.other_value}），待裁决（候选 ${candidate.candidate_id}）`);
    } else {
      throw new Error(`未支持的操作: ${candidate.operation}`);
    }
    page.updated_at = today;
    changed.add(page.id);
    applied.push(candidate);
  }

  const errors = [];
  for (const page of pages.values()) {
    errors.push(...validatePage(page).map((e) => `${page.id}: ${e}`));
  }
  if (errors.length) throw new Error(`页面 schema 校验失败: ${errors.join('；')}`);

  const tempStore = new WikiStore(workDir);
  tempStore.pages = pages;
  tempStore.rebuildDerived();
  if (tempStore.unresolved.length > store.unresolved.length) {
    throw new Error('回归门禁失败：应用后会新增死链');
  }

  return { pages, changed: [...changed], tempStore, applied };
}

function backupPages(workDir, store) {
  const p = workPaths(workDir);
  const backups = new Map();
  for (const [id, page] of store.pages) {
    backups.set(id, fs.existsSync(path.join(p.wiki, `${id}.md`))
      ? fs.readFileSync(path.join(p.wiki, `${id}.md`), 'utf8')
      : null);
  }
  return backups;
}

function restorePages(workDir, backups, indexHtml, logText) {
  const p = workPaths(workDir);
  for (const [id, text] of backups) {
    const file = path.join(p.wiki, `${id}.md`);
    if (text === null) {
      if (fs.existsSync(file)) fs.rmSync(file);
    } else {
      fs.writeFileSync(file, text, 'utf8');
    }
  }
  fs.writeFileSync(p.indexPath, indexHtml, 'utf8');
  fs.writeFileSync(p.log, logText, 'utf8');
}

export function applyApprovedBatch(workDir, { reviewer = 'ui:local', batchId = null, regression = null } = {}) {
  const p = workPaths(workDir);
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const approved = readCandidates(workDir).filter((c) => c.status === 'approved');
  if (!approved.length) throw new Error('没有已通过审核的候选');

  const gates = gateCandidates(approved, { store, glossary });
  const failed = gates.filter((g) => !g.passed);
  if (failed.length) {
    throw new Error(`批次门禁未通过: ${failed.map((g) => g.failed_rules.join('/')).join('；')}`);
  }
  approved.forEach((candidate, i) => { candidate.gate = gates[i]; });

  const result = applyOperations(store, approved, glossary, workDir);
  const id = batchId ?? `batch-${nowStamp()}`;
  const backups = backupPages(workDir, store);
  const indexText = fs.readFileSync(p.indexPath, 'utf8');
  const logText = fs.readFileSync(p.log, 'utf8');
  const changedFiles = result.changed.map((pageId) => `wiki/${pageId}.md`);

  try {
    for (const pageId of result.changed) {
      writePage(workDir, result.pages.get(pageId));
    }
    rebuildIndexFile(workDir, result.tempStore);
    const logLine = `- ${new Date().toISOString()} 批次 ${id} 应用 ${approved.length} 条候选（审核人 ${reviewer}）：${approved.map((c) => c.candidate_id).join(', ')}`;
    fs.writeFileSync(p.log, `${logText.trimEnd()}\n${logLine}\n`, 'utf8');
    const commit = git.commitPaths(workDir, [...changedFiles, 'wiki/index.md', 'wiki/log.md'], `apply(${id}): ${approved.length} 条候选`);
    const record = {
      batch_id: id,
      applied_at: new Date().toISOString(),
      reviewer,
      candidate_ids: approved.map((c) => c.candidate_id),
      changed_pages: result.changed,
      commit,
      gate: { total: gates.length, passed: gates.length, failed: 0 },
      regression,
      rolled_back: null,
    };
    writeJson(path.join(p.batches, `${id}.json`), record);
    for (const candidate of approved) {
      updateCandidate(workDir, {
        ...candidate,
        status: 'applied',
        gate: candidate.gate,
        applied_batch: id,
        applied_commit: commit,
        rolled_back_from: null,
      });
    }
    appendEvent(workDir, {
      type: 'apply', batch_id: id, commit, candidates: approved.map((c) => c.candidate_id),
      changed_pages: result.changed, reviewer,
    });
    return record;
  } catch (error) {
    restorePages(workDir, backups, indexText, logText);
    throw error;
  }
}

export function rollbackBatch(workDir, batchId, { reviewer = 'ui:local', reason = '演示回滚' } = {}) {
  const p = workPaths(workDir);
  const file = path.join(p.batches, `${batchId}.json`);
  if (!fs.existsSync(file)) throw new Error(`批次不存在: ${batchId}`);
  const record = readJson(file);
  if (record.rolled_back) throw new Error(`批次已回滚: ${batchId}`);
  const latestActive = readBatches(workDir).filter((batch) => !batch.rolled_back).at(-1);
  if (latestActive && latestActive.batch_id !== batchId) {
    throw new Error(`只能从最新批次开始回滚；请先回滚批次 ${latestActive.batch_id}`);
  }
  const revertCommit = git.revert(workDir, record.commit);
  const logLine = `- ${new Date().toISOString()} 批次 ${batchId} 回滚（审核人 ${reviewer}，原因：${reason}）提交 ${revertCommit}`;
  fs.appendFileSync(p.log, `${logLine}\n`, 'utf8');
  const commit = git.amendPaths(workDir, [p.log], `revert(${batchId}): 回滚并记录日志`);
  const updated = {
    ...record,
    rolled_back: { at: new Date().toISOString(), reviewer, reason, commit },
  };
  writeJson(file, updated);
  for (const candidate of readCandidates(workDir)) {
    if (!record.candidate_ids.includes(candidate.candidate_id)) continue;
    updateCandidate(workDir, {
      ...candidate,
      status: 'approved',
      applied_batch: null,
      applied_commit: null,
      rolled_back_from: batchId,
    });
  }
  appendEvent(workDir, { type: 'rollback', batch_id: batchId, commit, reason, reviewer });
  return updated;
}

export function readBatches(workDir) {
  const p = workPaths(workDir);
  if (!fs.existsSync(p.batches)) return [];
  return fs.readdirSync(p.batches).filter((f) => f.endsWith('.json')).sort().map((f) => readJson(path.join(p.batches, f))).filter(Boolean);
}

export { serializePageObject };
