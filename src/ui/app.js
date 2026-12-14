const TYPE_LABELS = {
  broken_link: '断链',
  alias_missing: '缺少别名',
  stale_content: '来源过期',
  entity_missing: '术语缺页',
  cross_page_conflict: '跨页冲突',
  coverage_gap: '覆盖不足',
};

const OP_LABELS = {
  ADD_ALIAS: '新增别名',
  REPLACE_LINK: '替换链接',
  UPDATE_SOURCE: '更新来源',
  MARK_STALE: '标记过期',
  ADD_CONFLICT: '标记冲突',
  CREATE_PAGE: '新建页面',
};

const VERDICT_LABELS = { approve: '通过', reject: '驳回', modify: '修改后通过' };
const REJECT_REASONS = {
  insufficient_evidence: '证据不足',
  attribute_mismatch: '属性错配',
  redundant_wording: '表述冗余',
  duplicate: '重复提案',
  gate_failed: '门禁未通过',
  other: '其他',
};
const METRIC_LABELS = {
  gap_recall: '缺口召回率',
  gap_precision: '缺口精确率',
  adoption_rate: '候选采纳率',
  stale_detected: '过期缺口检出数',
  stale_marked: '过期页面已标记数',
  repair_rate: '缺陷修复率',
  query_hit_rate: '查询 Top-3 命中率',
  citation_coverage: '回答引用覆盖率',
  coverage_gaps: '未覆盖查询数',
  pending_count: '未决候选数',
  false_positives: '非真值提案数',
};
const RATE_KEYS = new Set(['gap_recall', 'gap_precision', 'adoption_rate', 'repair_rate', 'query_hit_rate', 'citation_coverage']);
const GATE_LABELS = {
  whitelist: '白名单', schema: '结构完整性', create: '新页面合法性', source: '来源校验', target: '目标页存在',
  protected: '保护页', link: '链接校验', monotonic: '版本单调', effective: '生效日期', conflict: '冲突属性',
  alias: '别名去重', rate: '频率限制',
};
const EVIDENCE_LABELS = { source: '来源', page: '页面', query: '查询', glossary: '术语' };

const app = {
  data: null,
  schedule: null,
  tab: ['review', 'gaps', 'wiki', 'history', 'report', 'schedule'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'review',
  gapFilter: 'all',
  modifyId: null,
  lastQuery: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pct(value) {
  if (typeof value !== 'number') return '—';
  return `${(value * 100).toFixed(1)}%`;
}

function fmtTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function toast(message, kind = 'ok') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 3600);
}

function fmtMetricValue(name, value) {
  if (typeof value !== 'number') return '—';
  return RATE_KEYS.has(name) ? pct(value) : String(value);
}

function regressionMetrics(metrics) {
  return (metrics ?? [])
    .map((metric) => `${METRIC_LABELS[metric.name] ?? metric.name} ${fmtMetricValue(metric.name, metric.before)} → ${fmtMetricValue(metric.name, metric.after)}`)
    .join('，');
}

function regressionMessage(regression) {
  const items = regressionMetrics(regression.regressions ?? regression.metrics);
  return `回归预检未通过：${items || '指标下降'}；补丁未写入，候选仍保持待应用`;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const data = await response.json().catch(() => ({ error: '响应不是 JSON' }));
  if (!response.ok) {
    const error = new Error(data.error ?? `请求失败: ${response.status}`);
    error.details = data;
    throw error;
  }
  return data;
}

async function refresh() {
  try {
    app.data = await api('/api/state');
    app.schedule = await api('/api/schedule').catch(() => null);
    renderAll();
  } catch (error) {
    $('#panel-review').innerHTML = `<div class="card empty">还没有演示数据：${esc(error.message)}。请先在项目目录运行 <code>npm run demo</code>。</div>`;
  }
}

function renderAll() {
  if (!app.data) return;
  const { counts, git, summary } = app.data;
  $('#top-meta').innerHTML = [
    `<span class="chip">HEAD <strong>${esc(git.head ?? '无')}</strong></span>`,
    `<span class="chip">页面 <strong>${counts.pages}</strong></span>`,
    `<span class="chip">缺口 <strong>${counts.gaps}</strong></span>`,
    `<span class="chip">待审 <strong>${counts.pending}</strong></span>`,
    `<span class="chip">批次 <strong>${counts.batches}</strong></span>`,
  ].join('');
  $('#footer-time').textContent = `更新于 ${fmtTime(app.data.generated_at)}`;
  $('#apply-btn').disabled = (app.data.counts.approved ?? 0) === 0;
  applyTab();
  renderKpis();
  renderReview();
  renderGaps();
  renderWiki();
  renderHistory();
  renderReport();
  renderSchedule();
}

function applyTab() {
  $$('.tab').forEach((node) => node.classList.toggle('active', node.dataset.tab === app.tab));
  for (const name of ['review', 'gaps', 'wiki', 'history', 'report', 'schedule']) {
    $(`#panel-${name}`).classList.toggle('hidden', name !== app.tab);
  }
}

function renderKpis() {
  const { counts, summary } = app.data;
  const compare = summary?.metrics?.compare?.rows ?? {};
  const finalMetrics = summary?.metrics?.final ?? {};
  const hit = compare.query_hit_rate;
  const repair = compare.repair_rate;
  const kpis = [
    {
      label: '查询命中率',
      value: hit ? `${pct(hit.before)} → ${pct(hit.after)}` : pct(finalMetrics.query_hit_rate),
      hint: 'Top-3 页面是否包含期望页面',
      cls: 'good',
    },
    {
      label: '缺陷修复率',
      value: repair ? pct(repair.after) : pct(finalMetrics.repair_rate),
      hint: '应用后复检不再命中的真值缺陷',
      cls: 'good',
    },
    {
      label: '过期页面已标记',
      value: `${finalMetrics.stale_marked ?? 0} 个`,
      hint: '只标记、不改正文；正文修订仍留给人工',
      cls: 'warn',
    },
    {
      label: '待人工审核',
      value: `${counts.pending} 条`,
      hint: '高风险或无来源的提案不会自动应用',
      cls: counts.pending ? 'warn' : 'good',
    },
    {
      label: '提案精确率',
      value: pct(finalMetrics.gap_precision),
      hint: '匹配冻结真值的提案比例',
      cls: 'good',
    },
  ];
  $('#kpis').innerHTML = kpis.map((kpi) => `
    <div class="card kpi">
      <p class="label">${esc(kpi.label)}</p>
      <p class="value ${kpi.cls}">${esc(kpi.value)}</p>
      <p class="hint">${esc(kpi.hint)}</p>
    </div>
  `).join('');
}

function confidenceBar(value) {
  const level = value >= 0.70 ? '' : value >= 0.50 ? 'mid' : 'low';
  return `<div class="bar"><span class="${level}" style="width:${Math.max(2, Math.round(value * 100))}%"></span></div>`;
}

function candidateCard(candidate) {
  const pending = candidate.status === 'pending';
  const gatePassed = candidate.gate?.passed !== false;
  const evidence = (candidate.evidence ?? []).map((item) => {
    const kind = EVIDENCE_LABELS[item.kind] ?? '证据';
    const where = item.doc_id ?? item.page_id
      ?? (item.locator ?? '').replace(/^(query|entity):/, '');
    return `<p><strong>${esc(kind)}${where ? ` · ${esc(where)}` : ''}</strong>：${esc(item.text)}</p>`;
  }).join('');
  const gate = candidate.gate
    ? `<div class="gate-list">${candidate.gate.checks.map((check) => `
        <span class="${check.passed ? 'pass' : 'fail'}">${check.passed ? '✓' : '✕'} ${esc(GATE_LABELS[check.rule] ?? check.rule)}：${esc(check.detail)}</span>
      `).join('')}</div>`
    : '';
  const statusBadge = `<span class="badge ${candidate.status}">${esc(candidate.status === 'applied' ? '已应用' : candidate.status === 'approved' ? '已通过' : candidate.status === 'pending' ? '待审核' : '已驳回')}</span>`;
  const rolledBackBadge = candidate.status === 'approved' && candidate.rolled_back_from
    ? '<span class="badge rejected">批次已回滚，待重新应用</span>'
    : '';
  const riskBadge = `<span class="badge ${candidate.risk}">风险 ${esc(candidate.risk)}</span>`;
  const typeBadge = `<span class="badge type">${esc(TYPE_LABELS[candidate.gap_type] ?? candidate.gap_type)}</span>`;
  const opBadge = `<span class="badge type">${esc(OP_LABELS[candidate.operation] ?? candidate.operation)}</span>`;
  const reasonSelect = pending
    ? `<select class="reason-select" data-reason-for="${esc(candidate.candidate_id)}">
        <option value="insufficient_evidence">驳回原因：证据不足</option>
        ${Object.entries(REJECT_REASONS).filter(([key]) => key !== 'insufficient_evidence').map(([key, label]) => `<option value="${key}">驳回原因：${esc(label)}</option>`).join('')}
      </select>`
    : '';
  const actions = pending
    ? `<div class="actions">
        <button class="btn primary sm" data-act="approve" data-id="${esc(candidate.candidate_id)}">通过</button>
        <button class="btn danger sm" data-act="reject" data-id="${esc(candidate.candidate_id)}">驳回</button>
        <button class="btn ghost sm" data-act="modify" data-id="${esc(candidate.candidate_id)}">修改后通过</button>
        ${reasonSelect}
      </div>`
    : '';
  const preview = JSON.stringify(candidate.proposed_value, null, 2);
  return `
    <article class="card candidate">
      <div class="candidate-head">
        <p class="candidate-title">${esc(candidate.candidate_id)} · ${esc(candidate.summary)}</p>
        ${typeBadge}${opBadge}${riskBadge}${statusBadge}${rolledBackBadge}
        ${candidate.status === 'applied' ? '<span class="badge auto">auto-demo 或人工通过</span>' : ''}
      </div>
      <div class="confidence-row">
        ${confidenceBar(candidate.confidence ?? 0)}
        <span class="confidence-num">${pct(candidate.confidence)}</span>
      </div>
      ${evidence ? `<div class="evidence">${evidence}</div>` : ''}
      ${gate}
      <details>
        <summary class="muted">查看候选操作内容（JSON）</summary>
        <div class="diff"><pre>${esc(preview)}</pre><pre>${esc(candidate.why ?? '操作由缺口证据与白名单模板生成；不含自由改写。')}</pre></div>
      </details>
      ${actions}
    </article>
  `;
}

function renderReview() {
  const candidates = app.data.candidates ?? [];
  const pending = candidates.filter((c) => c.status === 'pending');
  const approved = candidates.filter((c) => c.status === 'approved');
  const applied = candidates.filter((c) => c.status === 'applied');
  const rejected = candidates.filter((c) => c.status === 'rejected');
  const banner = `
    <div class="card candidate" style="border-left:4px solid ${approved.length ? 'var(--teal)' : 'var(--line)'}">
      <div class="candidate-head">
        <p class="candidate-title">已应用 ${applied.length} 条 · 待审核 ${pending.length} 条 · 已驳回 ${rejected.length} 条${approved.length ? ` · 待应用 ${approved.length} 条` : ''}</p>
      </div>
      <p class="muted">演示策略：门禁失败直接驳回；高风险（无来源新建页）留人工；其余低/中风险且置信度 ≥ 70% 自动通过。
      自动通过仅用于演示闭环，真实环境应逐条人工确认。</p>
      ${pending.length === 0 && approved.length ? '<div class="actions"><button class="btn primary sm" data-act="apply">现在应用这批候选</button></div>' : ''}
    </div>`;
  const pendingHtml = pending.length
    ? pending.map(candidateCard).join('')
    : '<div class="card empty">没有待审核候选。若已全部通过，点击“应用已通过的候选”写入知识库。</div>';
  const done = [...applied, ...rejected, ...approved.filter((c) => c.status !== 'applied')];
  const doneHtml = done.length
    ? `<div class="section-head"><h3>处理记录</h3><span class="muted">${done.length} 条</span></div><div class="list">${done.map((c) => candidateCard({ ...c, status: c.status === 'approved' ? 'approved' : c.status })).join('')}</div>`
    : '';
  $('#panel-review').innerHTML = `
    ${banner}
    <div class="section-head"><h3>待人工审核</h3><span class="muted">高风险 / 证据不足的候选不会自动应用</span></div>
    <div class="list">${pendingHtml}</div>
    ${doneHtml}
  `;
}

function renderGaps() {
  const gaps = app.data.gaps ?? [];
  const types = ['all', ...Object.keys(TYPE_LABELS)];
  const filtered = app.gapFilter === 'all' ? gaps : gaps.filter((g) => g.gap_type === app.gapFilter);
  const chips = types.map((type) => {
    const count = type === 'all' ? gaps.length : gaps.filter((g) => g.gap_type === type).length;
    return `<button class="filter ${app.gapFilter === type ? 'active' : ''}" data-filter="${type}">${type === 'all' ? '全部' : esc(TYPE_LABELS[type] ?? type)} ${count}</button>`;
  }).join('');
  const items = filtered.map((gap) => {
    const truth = gap.truth
      ? `<span class="badge truth">真值 ${esc(gap.truth.defect_id)}</span>`
      : `<span class="badge fp">非真值提醒</span>`;
    const page = gap.page_id
      ? `<button class="btn ghost sm" data-act="open-page" data-id="${esc(gap.page_id)}">${esc(gap.page_id)}</button>`
      : '（由查询触发）';
    const evidence = (gap.evidence ?? []).map((e) => e.text).join('；');
    return `
      <div class="card gap-item">
        <div class="gap-head">
          <p class="gap-title">${esc(TYPE_LABELS[gap.gap_type] ?? gap.gap_type)} · ${esc(gap.target)}</p>
          ${truth}
        </div>
        <p class="gap-meta">页面：${page} ${gap.query ? `· 查询：${esc(gap.query)}` : ''} ${gap.stale_kind ? `· ${esc(gap.stale_kind)}` : ''}</p>
        <p class="gap-evidence">${esc(evidence)}</p>
      </div>`;
  }).join('');
  $('#panel-gaps').innerHTML = `
    <div class="section-head"><h3>缺口地图</h3><span class="muted">蓝标 = 命中冻结真值；灰标 = 检出的非真值提醒</span></div>
    <div class="filter-row">${chips}</div>
    <div class="list">${items || '<div class="card empty">当前筛选下没有缺口。</div>'}</div>
  `;
}

function renderWiki() {
  const pages = (app.data.pages ?? []).filter((page) => page.type !== 'index');
  const titles = new Map((app.data.pages ?? []).map((page) => [page.id, page.title]));
  const readableAnswer = (text) => esc(text).replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, id, label) => label ?? titles.get(id) ?? id);
  const samples = ['颠簸路面底盘异响怎么排查？', '电池热失控预警阈值是多少？', 'OTA 升级失败怎么回滚？', '12V 蓄电池亏电怎么排查？', '电子助力器故障怎么处理？'];
  const rows = pages.map((page) => `
    <div class="page-row ${app.pageId === page.id ? 'active' : ''}" data-act="open-page" data-id="${esc(page.id)}">
      <span>
        <span class="t">${esc(page.title)}</span><br />
        <span class="s">${esc(page.id)} · ${esc(page.status)} · v${page.doc_version}</span>
      </span>
      <span class="s">${page.sources.length} 来源</span>
    </div>`).join('');
  const answer = app.lastQuery;
  const relevantCandidates = (answer?.pages ?? []).filter((page) => page.evidence_score > 0);
  const answerHtml = answer
    ? `<div class="card answer-card">
        <p class="answer-text"><strong>回答：</strong>${readableAnswer(answer.answer)}</p>
        ${answer.coverage_gap
          ? `<div class="warn-box">证据覆盖 ${pct(answer.evidence_score)}，低于回答阈值。系统选择“不知道”，而不是编造答案。</div>`
          : `<p class="citations">引用：${answer.citations.map((c) => `${esc(c.page_id)}（${esc(c.source_doc_ids.join(', ') || '无来源')}）`).join('；')}</p>`}
        <p class="citations">候选页面：${relevantCandidates.length ? relevantCandidates.map((p) => `${esc(p.id)}（证据 ${pct(p.evidence_score)}）`).join('；') : '无'}</p>
      </div>`
    : '';
  $('#panel-wiki').innerHTML = `
    <div class="section-head"><h3>知识库问答</h3><span class="muted">中文 bigram BM25；回答必须带引用，证据不足时明确说不知道</span></div>
    <form id="query-form" class="query-box">
      <input id="query-input" placeholder="输入问题，例如：颠簸路面底盘异响怎么排查？" autocomplete="off" />
      <button class="btn primary" type="submit">提问</button>
    </form>
    <div class="sample-row">${samples.map((q) => `<button class="sample" data-act="sample" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
    <div id="answer-slot" style="margin:12px 0">${answerHtml}</div>
    <div class="wiki-layout">
      <div class="card page-list">${rows}</div>
      <div class="card answer-card">
        <h3 style="margin:0 0 8px">页面库 ${pages.length} 个</h3>
        <p class="muted">点击左侧页面可查看正文、来源与属性。应用候选后，页面状态会变为 stale / disputed 以提示人工复核。</p>
        <p class="muted">当前存在跨页冲突的页面会用 disputed 状态标出；被标记过期的页面会显示 stale。</p>
      </div>
    </div>
  `;
  $('#query-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    await runQuery($('#query-input').value.trim());
  });
}

async function runQuery(question) {
  if (!question) return;
  try {
    const result = await api(`/api/query?q=${encodeURIComponent(question)}`);
    app.lastQuery = result;
    renderWiki();
    $('#answer-slot')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (error) {
    toast(error.message, 'err');
  }
}

function renderHistory() {
  const batches = (app.data.batches ?? []).slice().reverse();
  const latestActive = batches.find((batch) => !batch.rolled_back);
  const events = app.data.events ?? [];
  const gitlog = app.data.git?.log ?? [];
  const batchCards = batches.map((batch) => {
    const rolled = Boolean(batch.rolled_back);
    const rollbackAllowed = !rolled && latestActive?.batch_id === batch.batch_id;
    return `
      <div class="card batch">
        <div class="batch-head">
          <p class="batch-title">${esc(batch.batch_id)} ${rolled ? '<span class="badge rejected">已回滚</span>' : '<span class="badge applied">已应用</span>'}</p>
          <button class="btn ${rolled ? '' : 'danger'} sm" data-act="rollback" data-batch="${esc(batch.batch_id)}" ${rollbackAllowed ? '' : 'disabled'} title="${rollbackAllowed ? '按 git revert 撤销本批次' : '只能从最新未回滚的批次开始倒序回滚'}">回滚此批次</button>
        </div>
        <div class="kv">
          <span>Git 提交 <code>${esc(batch.commit)}</code></span>
          <span>审核人 ${esc(batch.reviewer)}</span>
          <span>${batch.candidate_ids.length} 条候选</span>
          <span>${esc(fmtTime(batch.applied_at))}</span>
        </div>
        <p class="gap-meta">变更页面：${batch.changed_pages.map((id) => `<code>${esc(id)}</code>`).join('、')}</p>
        ${batch.regression
          ? batch.regression.checked
            ? `<p class="gap-meta">回归预检通过：${esc(regressionMetrics(batch.regression.metrics))}</p>`
            : `<p class="gap-meta muted">回归预检：${esc(batch.regression.reason ?? '未启用')}</p>`
          : '<p class="gap-meta muted">回归预检：未记录（v0.1 旧批次）</p>'}
        ${rolled ? `<p class="gap-meta">回滚：${esc(batch.rolled_back.commit)} · ${esc(batch.rolled_back.reason)}</p>` : ''}
      </div>`;
  }).join('');
  const eventRows = events.slice(0, 40).map((event) => `
    <div class="event-row">
      <span class="time">${esc(fmtTime(event.at))}</span>
      <span class="type">${esc(event.type)}</span>
      <span>${esc(JSON.stringify(Object.fromEntries(Object.entries(event).filter(([key]) => !['at', 'type'].includes(key)))).slice(0, 220))}</span>
    </div>`).join('');
  const logRows = gitlog.map((row) => `
    <tr><td>${esc(row.hash)}</td><td>${esc(row.date)}</td><td>${esc(row.subject)}</td></tr>`).join('');
  $('#panel-history').innerHTML = `
    <div class="section-head"><h3>变更历史</h3><span class="muted">每批一个 Git 提交；回滚 = git revert，可继续审计</span></div>
    <div class="timeline">${batchCards || '<div class="card empty">还没有应用批次。</div>'}</div>
    <div class="card gitlog">
      <h3 style="margin:0 0 8px">Git 提交</h3>
      <table>${logRows || '<tr><td>暂无提交</td></tr>'}</table>
    </div>
    <div class="card events" style="margin-top:14px">
      <h3 style="margin:0 0 8px">事件流</h3>
      ${eventRows || '<p class="muted">暂无事件。</p>'}
    </div>
  `;
}

function renderReport() {
  const { summary, reports } = app.data;
  const compare = reports?.compare ?? summary?.metrics?.compare;
  if (!compare) {
    $('#panel-report').innerHTML = '<div class="card empty">还没有评测报告，先运行 npm run demo。</div>';
    return;
  }
  const rows = Object.entries(compare.rows).map(([key, row]) => {
    const format = (value) => RATE_KEYS.has(key) ? pct(value) : String(value ?? '—');
    const delta = row.delta === null || row.delta === undefined
      ? '—'
      : `<span class="delta ${row.delta > 0 ? 'pos' : row.delta < 0 ? 'neg' : ''}">${row.delta > 0 ? '+' : ''}${RATE_KEYS.has(key) ? (row.delta * 100).toFixed(1) + 'pp' : row.delta}</span>`;
    return `<tr><td>${esc(METRIC_LABELS[key] ?? key)}</td><td class="num">${format(row.before)}</td><td class="num">${format(row.after)}</td><td class="num">${delta}</td></tr>`;
  }).join('');
  const finalMetrics = summary?.metrics?.final ?? {};
  $('#panel-report').innerHTML = `
    <div class="section-head"><h3>评测报告</h3><span class="muted">冻结真值 ${app.data.summary?.truth?.total ?? 14} 条 · 校验和 ${esc((app.data.summary?.truth?.checksum ?? '').slice(0, 25))}…</span></div>
    <div class="report-grid">
      <div class="card candidate">
        <h3 style="margin:0">前后对比</h3>
        <table class="report-table">
          <thead><tr><th>指标</th><th class="num">基线</th><th class="num">终态</th><th class="num">变化</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <p class="muted" style="margin:10px 0 0">命中率与引用覆盖率来自 24 条冻结查询；修复率来自终态复检，不把“标记过期”算作修复。</p>
      </div>
      <div class="card candidate">
        <h3 style="margin:0">结论摘要</h3>
        <p class="muted">当前终态：已应用 ${finalMetrics.applied_count ?? 0} 条候选；${finalMetrics.stale_marked ?? 0} 个来源过期页面已标记但未改正文；${finalMetrics.pending_count ?? 0} 条候选待人工审核。</p>
        <div class="kv">
          <span>提案 ${finalMetrics.proposal_count ?? '—'} 条</span>
          <span>真值命中 ${finalMetrics.matched_truth ?? '—'}/${finalMetrics.truth_total ?? '14'}</span>
          <span>误报 ${finalMetrics.false_positives ?? '—'} 条</span>
          <span>已应用 ${finalMetrics.applied_count ?? '—'} 条</span>
        </div>
        <p class="muted" style="margin-top:10px">报告原文位于 <code>.work/reports/summary.md</code>。</p>
      </div>
    </div>
    <div class="card summary-md" style="margin-top:14px">${esc(reports?.summary ?? '暂无 summary.md')}</div>
  `;
}

function renderSchedule() {
  const panel = $('#panel-schedule');
  if (!panel) return;
  const payload = app.schedule;
  if (!payload) {
    panel.innerHTML = '<div class="card empty">还没有扫描计划数据。</div>';
    return;
  }
  const { schedule, plan, runtime, runs } = payload;
  const active = schedule.mode === 'active';
  const mode = active
    ? '<span class="badge applied">已激活，按计划运行</span>'
    : '<span class="badge pending">手动模式，不自动运行</span>';
  const timer = runtime?.timerRunning
    ? '<span class="badge auto">执行计时器运行中</span>'
    : '<span class="badge auto">无执行计时器</span>';
  const triggerLabels = { daily: '每日', weekly: '每周', on_change: '按变更触发' };
  const rows = (plan?.jobs ?? []).map((job) => `
    <tr>
      <td>${esc(job.id)}</td>
      <td>${esc(triggerLabels[job.trigger] ?? job.trigger)}</td>
      <td>${esc(job.next_run ? fmtTime(job.next_run) : '由变更事件触发')}</td>
      <td>${esc(job.budget?.max_pages ?? '—')} 页 / ${esc(job.budget?.max_minutes ?? '—')} 分钟</td>
      <td>${esc(job.requires_llm ? '是' : '否')}</td>
    </tr>
  `).join('');
  const runRows = (runs ?? []).map((run) => `
    <tr>
      <td>${esc(run.run_id)}</td>
      <td>${esc(run.tier)}</td>
      <td>${esc(run.status)}</td>
      <td>${esc(run.pages_scanned ?? 0)} 页</td>
      <td>${esc(run.candidates_created ?? 0)} 条</td>
      <td>${esc(run.truncated ? '已截断' : '完整')}</td>
      <td>${esc(fmtTime(run.started_at))}</td>
    </tr>
  `).join('');
  panel.innerHTML = `
    <div class="card">
      <div class="section-head">
        <h3>扫描计划</h3>
        <div>${mode} ${timer}</div>
      </div>
      <p class="muted">
        当前时区 ${esc(schedule.timezone)}。计划页只读；修改 <code>state/schedule.json</code> 的
        <code>mode</code> 为 <code>active</code> 后，运行中的控制台会自动重载并开始调度，无需重启。
        默认 <code>manual</code> 不会自动扫描。
      </p>
      <table class="report-table">
        <thead><tr><th>任务</th><th>触发</th><th>下一次</th><th>预算</th><th>需要 LLM</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5">没有启用中的计划任务</td></tr>'}</tbody>
      </table>
    </div>
    <div class="card" style="margin-top:14px">
      <div class="section-head"><h3>最近运行</h3><span class="muted">${(runs ?? []).length} 条</span></div>
      <table class="report-table">
        <thead><tr><th>运行</th><th>层级</th><th>状态</th><th>扫描</th><th>新候选</th><th>预算</th><th>开始</th></tr></thead>
        <tbody>${runRows || '<tr><td colspan="7">还没有扫描运行记录</td></tr>'}</tbody>
      </table>
    </div>
  `;
}

function openCandidateModify(candidate) {
  app.modifyId = candidate.candidate_id;
  $('#modify-text').value = JSON.stringify(candidate.proposed_value, null, 2);
  $('#modify-dialog').showModal();
}

async function postReview(candidateId, verdict, reason = null, modifiedValue = null) {
  try {
    await api('/api/review', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId, verdict, reason, modified_value: modifiedValue, reviewer: 'ui:local' }),
    });
    toast(`已${VERDICT_LABELS[verdict]} ${candidateId}`);
    await refresh();
  } catch (error) {
    toast(error.message, 'err');
  }
}

async function postApply() {
  try {
    const result = await api('/api/apply', { method: 'POST', body: JSON.stringify({ reviewer: 'ui:local' }) });
    const regression = result.batch.regression?.checked
      ? `；回归预检通过（${regressionMetrics(result.batch.regression.metrics)}）`
      : '';
    toast(`批次 ${result.batch.batch_id} 已应用，提交 ${result.batch.commit}${regression}`);
    await refresh();
  } catch (error) {
    toast(error.details?.regression ? regressionMessage(error.details.regression) : error.message, 'err');
  }
}

async function postRollback(batchId) {
  if (!window.confirm(`回滚批次 ${batchId}？这会用 git revert 生成一个反向提交。`)) return;
  try {
    await api('/api/rollback', { method: 'POST', body: JSON.stringify({ batch_id: batchId, reviewer: 'ui:local', reason: 'UI 回滚' }) });
    toast(`批次 ${batchId} 已回滚`);
    await refresh();
  } catch (error) {
    toast(error.message, 'err');
  }
}

function openPage(pageId) {
  const page = (app.data.pages ?? []).find((item) => item.id === pageId);
  if (!page) {
    toast(`页面不存在: ${pageId}`, 'err');
    return;
  }
  $('#page-dialog-title').textContent = `${page.title}（${page.id}）`;
  $('#page-dialog-meta').textContent = `状态 ${page.status} · 版本 v${page.doc_version} · 来源 ${page.sources.map((s) => `${s.doc_id}@${s.version}`).join(', ') || '无'} · 属性 ${page.attributes.length} · 冲突 ${page.conflicts.length}`;
  $('#page-dialog-body').textContent = page.body;
  $('#page-dialog').showModal();
}

document.addEventListener('click', async (event) => {
  const tab = event.target.closest('.tab');
  if (tab) {
    app.tab = tab.dataset.tab;
    history.replaceState(null, '', `#${app.tab}`);
    applyTab();
    return;
  }
  const filter = event.target.closest('.filter');
  if (filter) {
    app.gapFilter = filter.dataset.filter;
    renderGaps();
    return;
  }
  const action = event.target.closest('[data-act]');
  if (!action) return;
  const act = action.dataset.act;
  try {
    if (act === 'refresh') await refresh();
    if (act === 'apply') await postApply();
    if (act === 'approve') await postReview(action.dataset.id, 'approve');
    if (act === 'reject') {
      const candidate = app.data.candidates.find((item) => item.candidate_id === action.dataset.id);
      const select = document.querySelector(`[data-reason-for="${action.dataset.id}"]`);
      const reason = select?.value ?? 'insufficient_evidence';
      await postReview(candidate.candidate_id, 'reject', reason);
    }
    if (act === 'modify') {
      const candidate = app.data.candidates.find((item) => item.candidate_id === action.dataset.id);
      openCandidateModify(candidate);
    }
    if (act === 'open-page') openPage(action.dataset.id);
    if (act === 'rollback') await postRollback(action.dataset.batch);
    if (act === 'sample') {
      $('#query-input').value = action.dataset.q;
      await runQuery(action.dataset.q);
    }
  } catch (error) {
    toast(error.message, 'err');
  }
});

$('#refresh-btn')?.addEventListener('click', () => refresh());
$('#apply-btn')?.addEventListener('click', () => postApply());
$('#modify-cancel')?.addEventListener('click', () => $('#modify-dialog').close());
$('#modify-save')?.addEventListener('click', async () => {
  try {
    const parsed = JSON.parse($('#modify-text').value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('修改内容必须是 JSON 对象');
    $('#modify-dialog').close();
    await postReview(app.modifyId, 'modify', null, parsed);
  } catch (error) {
    toast(`修改内容无效：${error.message}`, 'err');
  }
});
$('#page-dialog-close')?.addEventListener('click', () => $('#page-dialog').close());

refresh();
