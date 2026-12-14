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

const RISK_LABELS = {
  high: '高风险',
  medium: '中风险',
  low: '低风险',
};

const STATUS_LABELS = {
  active: '正常',
  stale: '过期',
  disputed: '冲突',
  draft: '暂存',
};

const STATUS_TONES = {
  active: 'dot-ok',
  stale: 'dot-warn',
  disputed: 'dot-err',
  draft: 'dot-muted',
};

const CANDIDATE_STATUS_LABELS = {
  pending: '待审核',
  approved: '已通过 · 待写入',
  applied: '已写入',
  rejected: '已驳回',
};

const GATE_LABELS = {
  whitelist: '白名单',
  schema: '结构完整性',
  create: '新页面合法性',
  source: '来源校验',
  target: '目标页存在',
  protected: '保护页',
  link: '链接校验',
  monotonic: '版本单调',
  effective: '生效日期',
  conflict: '冲突属性',
  alias: '别名去重',
  rate: '频率限制',
};

const EVIDENCE_LABELS = {
  source: '来源',
  page: '页面',
  query: '查询',
  glossary: '术语',
};

const REJECT_REASONS = {
  insufficient_evidence: '证据不足',
  attribute_mismatch: '属性错配',
  redundant_wording: '表述冗余',
  duplicate: '重复提案',
  gate_failed: '门禁未通过',
  other: '其他',
};

const LAYER_DEFS = [
  { id: 'moc', name: 'MOC / 总索引', desc: '路由地图与检索入口' },
  { id: 'playbooks', name: 'Playbooks / 规范', desc: '操作守则与避坑策略' },
  { id: 'domains', name: 'Domains / 领域', desc: '核心实体与依赖说明' },
  { id: 'staging', name: '_staging / 暂存', desc: '待准入评估的观察草稿' },
  { id: 'archive', name: '_archive / 归档', desc: '历史快照与回退入口' },
];

const VIEWS = new Set(['review', 'atlas', 'evolution']);
const app = {
  data: null,
  schedule: null,
  view: VIEWS.has(location.hash.slice(1)) ? location.hash.slice(1) : 'review',
  layer: null,
  queueFilter: 'pending',
  selectedCandidate: null,
  diff: null,
  selectedPage: 'index',
  atlasQuery: '',
  queryText: '',
  queryResult: null,
  modifyId: null,
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pct(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).replace(/\//g, '-');
}

function fmtShort(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).replace(/\//g, '-');
}

function fmtNextRun(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (sameDay) return `今日 ${time}`;
  if (date.getFullYear() === tomorrow.getFullYear() && date.getMonth() === tomorrow.getMonth() && date.getDate() === tomorrow.getDate()) return `明日 ${time}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function toast(message, kind = 'ok') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  document.body.append(node);
  requestAnimationFrame(() => node.classList.add('show'));
  setTimeout(() => {
    node.classList.remove('show');
    setTimeout(() => node.remove(), 220);
  }, 3200);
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

function pages() {
  return app.data?.pages ?? [];
}

function candidates() {
  return app.data?.candidates ?? [];
}

function batches() {
  return app.data?.batches ?? [];
}

function pageById(pageId) {
  return pages().find((page) => page.id === pageId) ?? null;
}

function candidateById(candidateId) {
  return candidates().find((candidate) => candidate.candidate_id === candidateId) ?? null;
}

function targetId(candidate) {
  return candidate.operation === 'CREATE_PAGE'
    ? candidate.proposed_value?.page?.id ?? candidate.page_id
    : candidate.page_id;
}

function targetPage(candidate) {
  return pageById(targetId(candidate));
}

function pagePath(pageId) {
  return pageId ? `wiki/${pageId}.md` : '';
}

function pageLayer(page) {
  if (!page) return 'domains';
  if (page.type === 'index') return 'moc';
  if (page.status === 'draft') return 'staging';
  if (page.type === 'rule') return 'playbooks';
  return 'domains';
}

function candidateLayer(candidate) {
  const page = targetPage(candidate);
  if (page) return pageLayer(page);
  return candidate.operation === 'CREATE_PAGE' ? 'staging' : 'domains';
}

function layerDef(layerId) {
  return LAYER_DEFS.find((layer) => layer.id === layerId) ?? LAYER_DEFS[2];
}

function riskTone(risk) {
  if (risk === 'high') return 'badge-red';
  if (risk === 'medium') return 'badge-amber';
  return 'badge-green';
}

function typeTone(gapType) {
  if (['broken_link', 'cross_page_conflict', 'entity_missing'].includes(gapType)) return 'badge-red';
  if (['stale_content', 'coverage_gap'].includes(gapType)) return 'badge-amber';
  return 'badge-blue';
}

function candidateStatusTone(status) {
  if (status === 'pending') return 'badge-amber';
  if (status === 'approved') return 'badge-blue';
  if (status === 'applied') return 'badge-green';
  return 'badge-muted';
}

function phaseMetrics(phase) {
  return app.data?.reports?.[phase] ?? app.data?.summary?.metrics?.[phase] ?? {};
}

function finalMetrics() {
  return phaseMetrics('final');
}

function baselineMetrics() {
  return phaseMetrics('baseline');
}

function metricValue(phase, name) {
  const value = phaseMetrics(phase)?.[name];
  return typeof value === 'number' ? value : null;
}

function healthScore() {
  const final = finalMetrics();
  const hit = final.query_hit_rate;
  const repair = final.repair_rate;
  const precision = final.gap_precision;
  if (![hit, repair, precision].every((value) => typeof value === 'number')) return null;
  return Math.round((hit * 0.4 + repair * 0.3 + precision * 0.3) * 100);
}

function backlinks(pageId) {
  if (!pageId) return [];
  return pages().filter((page) => {
    if (page.id === pageId) return false;
    return page.body.includes(`[[${pageId}]]`) || page.body.includes(`[[${pageId}|`);
  });
}

function queryHits(pageId) {
  const evalQueries = app.data?.reports?.final?.query_eval ?? [];
  return evalQueries.filter((entry) => {
    const top3 = String(entry.top3 ?? '').split(/\s+/);
    const expected = String(entry.expected_pages ?? '').split(/\s+/);
    return top3.includes(pageId) || expected.includes(pageId);
  }).length;
}

function lastCommitForPage(pageId) {
  const batch = batches().find((item) => item.changed_pages?.includes(pageId));
  if (batch) return `${batch.commit} · ${batch.batch_id}`;
  const commit = app.data?.git?.log?.[0];
  if (commit) return `${commit.hash} · ${commit.subject}`;
  return '—';
}

function splitLines(text) {
  if (text === null || text === undefined) return [];
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lineDiff(before, after) {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  if (before === null || before === undefined) {
    return newLines.map((text) => ({ type: 'add', text }));
  }
  if (after === null || after === undefined) {
    return oldLines.map((text) => ({ type: 'del', text }));
  }
  const n = oldLines.length;
  const m = newLines.length;
  if (n * m > 250000) {
    return [
      ...oldLines.map((text) => ({ type: 'del', text })),
      ...newLines.map((text) => ({ type: 'add', text })),
    ];
  }
  const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i][j] = oldLines[i - 1] === newLines[j - 1]
        ? dp[i - 1][j - 1] + 1
        : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      ops.unshift({ type: 'ctx', text: oldLines[i - 1] });
      i -= 1;
      j -= 1;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      ops.unshift({ type: 'add', text: newLines[j - 1] });
      j -= 1;
    } else {
      ops.unshift({ type: 'del', text: oldLines[i - 1] });
      i -= 1;
    }
  }
  return ops;
}

function renderTop() {
  if (!app.data) return;
  const head = app.data.git?.head ?? '无';
  const approved = app.data.counts?.approved ?? 0;
  const nightly = app.schedule?.plan?.jobs?.find((job) => job.trigger === 'daily');
  const next = nightly?.next_run ? fmtNextRun(nightly.next_run) : '';
  const mode = app.schedule?.schedule?.mode;
  $('#top-meta').innerHTML = [
    '<span class="pill">repo <strong>wiki-rsi</strong></span>',
    `<span class="pill">HEAD <strong>${esc(head)}</strong></span>`,
    '<span class="pill sandbox">沙箱模式 · Git 可回滚</span>',
    next
      ? `<span class="pill">体检 <strong>${esc(next)}</strong></span>`
      : `<span class="pill">扫描计划 <strong>${mode === 'active' ? '已激活' : '手动'}</strong></span>`,
  ].join('');
  $('#approved-count').textContent = String(approved);
  $('#apply-btn').disabled = approved === 0;
}

function statusStats(group) {
  return {
    active: group.filter((page) => page.status === 'active').length,
    stale: group.filter((page) => page.status === 'stale').length,
    disputed: group.filter((page) => page.status === 'disputed').length,
    draft: group.filter((page) => page.status === 'draft').length,
  };
}

function statusSegments(stats) {
  return ['active', 'stale', 'disputed', 'draft']
    .map((status) => {
      const tone = { active: 'seg-ok', stale: 'seg-warn', disputed: 'seg-err', draft: 'seg-muted' }[status];
      const width = stats[status] ?? 0;
      return width > 0 ? `<div class="seg ${tone}" style="width:${(width / Math.max(1, stats.total)) * 100}%"></div>` : '';
    })
    .join('');
}

function statusDetail(stats) {
  return ['active', 'stale', 'disputed', 'draft']
    .filter((status) => stats[status] > 0)
    .map((status) => `${stats[status]} ${STATUS_LABELS[status]}`)
    .join(' · ');
}

function renderInventory() {
  const final = finalMetrics();
  const baseline = baselineMetrics();
  const score = healthScore();
  $('#health-score').textContent = score === null ? '健康度 —' : `健康度 ${score}/100`;

  const activeCount = app.data?.counts?.pages ?? pages().filter((page) => page.type !== 'index').length;
  const total = pages().length;
  const hitBefore = baseline.query_hit_rate;
  const hitAfter = final.query_hit_rate;
  const hitDelta = typeof hitBefore === 'number' && typeof hitAfter === 'number' ? (hitAfter - hitBefore) * 100 : null;
  const rep = final.repair_rate;
  const precision = final.gap_precision;

  $('#inventory-kpis').innerHTML = `
    <div class="kpi-box">
      <div class="kpi-label">活跃知识页</div>
      <div class="kpi-value">${esc(activeCount)} 页</div>
      <div class="kpi-delta">+1 总索引 · ${esc(total)} 个资产</div>
    </div>
    <div class="kpi-box">
      <div class="kpi-label">Top-3 命中率</div>
      <div class="kpi-value">${pct(hitAfter)}</div>
      <div class="kpi-delta ${hitDelta > 0 ? 'up' : ''}">基线 ${pct(hitBefore)}${hitDelta === null ? '' : ` (${hitDelta > 0 ? '+' : ''}${hitDelta.toFixed(1)}pp)`}</div>
    </div>
    <div class="kpi-box">
      <div class="kpi-label">缺陷修复率</div>
      <div class="kpi-value">${pct(rep)}</div>
      <div class="kpi-delta">复检不再命中真值缺口</div>
    </div>
    <div class="kpi-box">
      <div class="kpi-label">提案精确率</div>
      <div class="kpi-value">${pct(precision)}</div>
      <div class="kpi-delta">匹配冻结真值比例</div>
    </div>
  `;

  const groups = Object.fromEntries(LAYER_DEFS.map((layer) => [layer.id, []]));
  for (const page of pages()) groups[pageLayer(page)].push(page);
  const allStats = { ...statusStats(pages()), total };
  const segments = statusSegments(allStats);
  $('#inventory-bar').innerHTML = `
    <div class="inventory-bar">${segments}</div>
    <div class="legend">
      <span class="legend-item"><span class="legend-dot" style="background:var(--green)"></span>正常 ${allStats.active}</span>
      <span class="legend-item"><span class="legend-dot" style="background:var(--amber)"></span>过期 ${allStats.stale}</span>
      <span class="legend-item"><span class="legend-dot" style="background:var(--red)"></span>冲突 ${allStats.disputed}</span>
      <span class="legend-item"><span class="legend-dot" style="background:#94a3b8"></span>暂存 ${allStats.draft}</span>
    </div>
  `;

  const versions = app.data?.git?.log?.length ?? 0;
  $('#layer-list').innerHTML = LAYER_DEFS.map((layer) => {
    const group = groups[layer.id];
    const stats = { ...statusStats(group), total: group.length };
    const detail = layer.id === 'archive'
      ? `历史 ${versions} 次提交`
      : (statusDetail(stats) || '暂无页面');
    return `
      <button class="layer-row ${app.layer === layer.id ? 'active' : ''}" data-layer="${layer.id}">
        <div>
          <div class="layer-name">${esc(layer.name)}</div>
          <span class="layer-desc">${esc(layer.desc)}</span>
        </div>
        <div class="stacked-bar" title="${esc(statusDetail(stats))}">${layer.id === 'archive' ? '' : statusSegments(stats)}</div>
        <div class="layer-stats">
          <strong>${group.length} 页</strong>
          <span class="stats-detail">${esc(detail)}</span>
        </div>
      </button>
    `;
  }).join('');
}

function funnelCounts() {
  return {
    gaps: app.data?.counts?.gaps ?? app.data?.gaps?.length ?? 0,
    candidates: app.data?.counts?.candidates ?? candidates().length,
    applied: app.data?.counts?.applied ?? 0,
    pending: app.data?.counts?.pending ?? 0,
    rejected: app.data?.counts?.rejected ?? 0,
    passed: app.data?.summary?.gate_summary?.passed ?? 0,
    failed: app.data?.summary?.gate_summary?.failed ?? 0,
  };
}

function renderScheduleBar() {
  const plan = app.schedule?.plan;
  const mode = app.schedule?.schedule?.mode;
  if (!plan) {
    $('#schedule-bar').innerHTML = '<span>扫描计划未加载</span>';
    return;
  }
  const incremental = plan.jobs?.find((job) => job.trigger === 'on_change');
  const nightly = plan.jobs?.find((job) => job.trigger === 'daily');
  const incText = incremental
    ? `增量扫描：监听变更 · ${incremental.budget?.max_pages ?? 50} 页 / ${incremental.budget?.max_minutes ?? 5} 分`
    : '增量扫描：监听变更中';
  const nightText = nightly?.next_run
    ? `全量体检：${fmtNextRun(nightly.next_run)}`
    : '全量体检：等待计划';
  $('#schedule-bar').innerHTML = `
    <span>${esc(incText)}</span>
    <span>${esc(nightText)}</span>
    <span class="schedule-mode">${mode === 'active' ? '自动调度激活' : '手动调度模式'}</span>
  `;
}

function renderFunnel() {
  if (!app.data) return;
  const counts = funnelCounts();
  const final = finalMetrics();
  const pendingBadge = counts.pending;
  $('#pending-badge').textContent = pendingBadge ? `待人工审核 ${pendingBadge}` : '没有待审提案';
  const steps = [
    { key: 'gaps', value: counts.gaps, label: '扫描发现缺口', tone: '', filter: 'all' },
    { key: 'candidates', value: counts.candidates, label: '生成修订候选', tone: '', filter: 'all' },
    { key: 'auto', value: counts.applied, label: '低风险自动通过', tone: 'color:var(--green-text)', filter: 'applied' },
    { key: 'pending', value: counts.pending, label: '待人工审核', tone: 'color:var(--amber-text)', filter: 'pending' },
  ];
  $('#funnel-steps').innerHTML = steps.map((step) => `
    <button class="funnel-step ${app.queueFilter === step.filter ? 'active' : ''}" data-funnel="${step.key}" data-filter-value="${step.filter}">
      <div class="funnel-num" style="${step.tone}">${step.value}</div>
      <div class="funnel-label">${step.label}</div>
    </button>
  `).join('');
  $('#funnel-branch').innerHTML = `
    <span class="branch-item"><span class="branch-dot" style="background:var(--green)"></span>自动写入 ${counts.applied}</span>
    <span class="branch-item"><span class="branch-dot" style="background:var(--amber)"></span>人工待审 ${counts.pending}</span>
    <span class="branch-item"><span class="branch-dot" style="background:var(--red)"></span>门禁拦截 ${counts.failed || counts.rejected}</span>
    <span class="branch-item"><span class="branch-dot" style="background:#94a3b8"></span>已驳回 ${counts.rejected}</span>
  `;
  const hitCount = typeof final.query_hits === 'number' ? final.query_hits : (typeof final.query_hit_rate === 'number' ? Math.round(final.query_hit_rate * 24) : 0);
  const queryTotal = typeof final.query_total === 'number' ? final.query_total : 24;
  const uncovered = typeof final.coverage_gaps === 'number' ? final.coverage_gaps : Math.max(0, queryTotal - hitCount);
  $('#funnel-outcome').innerHTML = `
    <div class="outcome-box"><div class="outcome-label">复检命中</div><div class="outcome-value up">${hitCount} / ${queryTotal}</div></div>
    <div class="outcome-box"><div class="outcome-label">仍未覆盖查询</div><div class="outcome-value ${uncovered ? 'down' : ''}">${uncovered} 条</div></div>
    <div class="outcome-box"><div class="outcome-label">门禁通过</div><div class="outcome-value">${counts.passed} / ${counts.gaps}</div></div>
    <div class="outcome-box"><div class="outcome-label">候选采纳率</div><div class="outcome-value up">${pct(final.adoption_rate)}</div></div>
  `;
  renderScheduleBar();
}

function getQueueCandidates() {
  const all = candidates();
  let list = all;
  if (app.queueFilter === 'pending') list = all.filter((candidate) => candidate.status === 'pending' || candidate.status === 'approved');
  if (app.queueFilter === 'applied') list = all.filter((candidate) => candidate.status === 'applied');
  if (app.queueFilter === 'rejected') list = all.filter((candidate) => candidate.status === 'rejected');
  if (app.layer) list = list.filter((candidate) => candidateLayer(candidate) === app.layer);
  return list;
}

function queueGroups(list) {
  const groups = [
    { key: 'high', label: '高风险 · 需人工裁决', items: [] },
    { key: 'stale', label: '过期修订 · 需核对来源', items: [] },
    { key: 'staging', label: '暂存转正 · 先补来源与证据', items: [] },
    { key: 'normal', label: '常规修订', items: [] },
    { key: 'done', label: '已处理记录', items: [] },
  ];
  for (const candidate of list) {
    let key = 'normal';
    if (candidate.status === 'applied' || candidate.status === 'rejected') key = 'done';
    else if (candidate.risk === 'high') key = 'high';
    else if (candidate.gap_type === 'stale_content') key = 'stale';
    else if (candidate.operation === 'CREATE_PAGE') key = 'staging';
    const group = groups.find((item) => item.key === key);
    if (group) group.items.push(candidate);
  }
  return groups.filter((group) => group.items.length > 0);
}

function queueItem(candidate) {
  const path = pagePath(targetId(candidate));
  const type = TYPE_LABELS[candidate.gap_type] ?? candidate.gap_type;
  const selected = candidate.candidate_id === app.selectedCandidate;
  return `
    <button class="queue-item ${selected ? 'selected' : ''}" data-candidate="${esc(candidate.candidate_id)}">
      <div class="queue-top">
        <span class="file-path">${esc(path)}</span>
        <span class="badge ${typeTone(candidate.gap_type)}">${esc(type)}</span>
      </div>
      <div class="queue-title">${esc(candidate.summary)}</div>
      <div class="queue-foot">
        <span>${esc(RISK_LABELS[candidate.risk] ?? candidate.risk)} · 置信 ${pct(candidate.confidence)}</span>
        <span class="badge ${candidateStatusTone(candidate.status)}">${esc(CANDIDATE_STATUS_LABELS[candidate.status] ?? candidate.status)}</span>
      </div>
    </button>
  `;
}

function renderQueue() {
  if (!app.data) return;
  const list = getQueueCandidates();
  const filters = [
    { key: 'pending', label: '待处理' },
    { key: 'applied', label: '自动' },
    { key: 'rejected', label: '驳回' },
    { key: 'all', label: '全部' },
  ];
  $('#queue-count').textContent = `${list.length} 条${app.layer ? ` · ${layerDef(app.layer).name}` : ''}`;
  $('#queue-filters').innerHTML = filters.map((filter) => {
    const count = candidates().filter((candidate) => {
      if (filter.key === 'pending') return candidate.status === 'pending' || candidate.status === 'approved';
      if (filter.key === 'applied') return candidate.status === 'applied';
      if (filter.key === 'rejected') return candidate.status === 'rejected';
      return true;
    }).filter((candidate) => !app.layer || candidateLayer(candidate) === app.layer).length;
    return `<button class="queue-filter ${app.queueFilter === filter.key ? 'active' : ''}" data-queue-filter="${filter.key}">${filter.label} ${count}</button>`;
  }).join('');

  if (!list.length) {
    app.selectedCandidate = null;
    $('#queue-list').innerHTML = `<div class="queue-empty">当前筛选下没有提案。<br />可清空目录筛选，或点击右上角“立即扫描”。</div>`;
    renderDetail();
    return;
  }

  if (!list.some((candidate) => candidate.candidate_id === app.selectedCandidate)) {
    app.selectedCandidate = list[0].candidate_id;
  }

  const groups = queueGroups(list);
  $('#queue-list').innerHTML = groups.map((group) => `
    <div class="queue-group-title">${esc(group.label)} · ${group.items.length}</div>
    ${group.items.map(queueItem).join('')}
  `).join('');
  renderDetail();
}

function ensureDiff(candidate) {
  if (!candidate) return;
  const key = `${candidate.candidate_id}:${candidate.status}`;
  if (app.diff?.key === key) return;
  app.diff = { key, id: candidate.candidate_id, loading: true };
  api(`/api/candidate-diff?id=${encodeURIComponent(candidate.candidate_id)}`)
    .then((data) => {
      if (app.diff?.key === key) app.diff = { key, id: candidate.candidate_id, data };
      if (app.selectedCandidate === candidate.candidate_id) renderDetail();
    })
    .catch((error) => {
      if (app.diff?.key === key) app.diff = { key, id: candidate.candidate_id, error: error.message };
      if (app.selectedCandidate === candidate.candidate_id) renderDetail();
    });
}

function diffHtml(candidate) {
  const state = app.diff;
  if (!state || state.id !== candidate.candidate_id) return '<div class="diff-box"><div class="diff-loading">正在读取 Git 预览…</div></div>';
  if (state.loading) return '<div class="diff-box"><div class="diff-loading">正在读取 Git 预览…</div></div>';
  if (state.error) return `<div class="diff-box"><div class="diff-note">预览不可用：${esc(state.error)}</div></div>`;
  const data = state.data;
  if (data.note) return `<div class="diff-box"><div class="diff-note">${esc(data.note)}</div></div>`;
  const ops = lineDiff(data.before, data.after);
  const addCount = ops.filter((op) => op.type === 'add').length;
  const delCount = ops.filter((op) => op.type === 'del').length;
  let oldNo = 0;
  let newNo = 0;
  const lines = ops.map((op) => {
    if (op.type === 'ctx') {
      oldNo += 1;
      newNo += 1;
      return `<div class="diff-line diff-ctx"><span class="ln">${oldNo}</span><span class="ln">${newNo}</span><span class="mark"> </span><span class="content">${esc(op.text)}</span></div>`;
    }
    if (op.type === 'del') {
      oldNo += 1;
      return `<div class="diff-line diff-del"><span class="ln">${oldNo}</span><span class="ln"></span><span class="mark">-</span><span class="content">${esc(op.text)}</span></div>`;
    }
    newNo += 1;
    return `<div class="diff-line diff-add"><span class="ln"></span><span class="ln">${newNo}</span><span class="mark">+</span><span class="content">${esc(op.text)}</span></div>`;
  }).join('');
  return `
    <div class="diff-toolbar">
      <span class="diff-file">${esc(data.file ?? '')}${data.commit ? ` · commit ${esc(data.commit)}` : ''}</span>
      <span class="diff-stat"><span class="diff-add-stat">+${addCount}</span><span class="diff-del-stat">-${delCount}</span></span>
    </div>
    <div class="diff-box">${lines || '<div class="diff-note">没有可展示的变更行。</div>'}</div>
  `;
}

function impactHtml(candidate) {
  const pageId = targetId(candidate);
  const refs = backlinks(pageId);
  const queryEvidence = (candidate.evidence ?? []).filter((item) => item.kind === 'query');
  const isNew = candidate.operation === 'CREATE_PAGE' && !targetPage(candidate);
  const text = isNew
    ? `新页面尚未写入；批准后会进入总索引，影响下一次全量体检与引用图。`
    : `修改此页将影响 ${refs.length} 个关联页面和 ${queryEvidence.length} 条检索查询。`;
  const refText = refs.length
    ? `关联页面：${refs.map((page) => page.title).join('、')}`
    : '关联页面：暂无直接引用';
  return `
    <div class="impact-box">
      <div class="impact-title">引用影响面</div>
      <div class="impact-line">${esc(text)}</div>
      <div class="impact-refs">${esc(refText)}</div>
    </div>
  `;
}

function gateHtml(candidate) {
  const checks = candidate.gate?.checks ?? [];
  if (!checks.length) return '<span class="badge badge-muted">尚未运行门禁</span>';
  return checks.map((check) => `<span class="badge ${check.passed ? 'badge-green' : 'badge-red'}">${esc(GATE_LABELS[check.rule] ?? check.rule)} ${check.passed ? '✓' : '✗'}</span>`).join('');
}

function renderDetail() {
  if (!app.data) return;
  const candidate = candidateById(app.selectedCandidate);
  if (!candidate) {
    $('#review-detail').innerHTML = '<div class="queue-empty">选择左侧提案查看证据、Diff 与影响面。</div>';
    return;
  }
  ensureDiff(candidate);
  const path = pagePath(targetId(candidate));
  const page = targetPage(candidate);
  const isPending = candidate.status === 'pending';
  const isApproved = candidate.status === 'approved';
  const gateFailed = candidate.gate?.passed === false;
  const evidence = (candidate.evidence ?? []).map((item) => `
    <div class="evidence-row"><span class="evidence-kind">${esc(EVIDENCE_LABELS[item.kind] ?? item.kind ?? '证据')}</span><span>${esc(item.text ?? item.locator)}</span></div>
  `).join('');
  const reason = candidate.review?.reason;
  const title = candidate.summary ?? `${TYPE_LABELS[candidate.gap_type] ?? candidate.gap_type} 修订`;
  const targetStatus = page
    ? `<span class="badge ${page.status === 'active' ? 'badge-green' : page.status === 'stale' ? 'badge-amber' : page.status === 'disputed' ? 'badge-red' : 'badge-muted'}">${esc(STATUS_LABELS[page.status] ?? page.status)}</span>`
    : '<span class="badge badge-muted">未写入</span>';

  let footer = '';
  if (isPending) {
    footer = `
      <div class="review-footer">
        <span class="review-hint">${gateFailed ? '门禁未通过，该候选只能驳回。' : '批准后先进入已通过队列，再生成 Git 提交；所有写入均可回滚。'}</span>
        <div class="review-actions">
          <select class="reason-select" data-reason-for="${esc(candidate.candidate_id)}">
            ${Object.entries(REJECT_REASONS).map(([key, label], index) => `<option value="${key}" ${index === 0 ? 'selected' : ''}>驳回原因：${esc(label)}</option>`).join('')}
          </select>
          <button class="btn reject" data-act="reject" data-id="${esc(candidate.candidate_id)}">驳回并归档</button>
          <button class="btn" data-act="modify" data-id="${esc(candidate.candidate_id)}">修改后通过</button>
          <button class="btn approve" data-act="approve-write" data-id="${esc(candidate.candidate_id)}" ${gateFailed ? 'disabled' : ''}>批准并写入 Git</button>
        </div>
      </div>
    `;
  } else if (isApproved) {
    footer = `
      <div class="review-footer">
        <span class="review-hint">已通过审核，等待写入 Git。</span>
        <div class="review-actions">
          <button class="btn approve" data-act="write-approved">写入 Git</button>
        </div>
      </div>
    `;
  } else if (candidate.status === 'applied') {
    footer = `
      <div class="review-footer">
        <span class="review-hint">已写入 ${esc(candidate.applied_batch ?? '批次')} · 提交 <code>${esc(candidate.applied_commit ?? '—')}</code>。可在演进视图回滚最新批次。</span>
        <div class="review-actions"><button class="btn" data-act="open-evolution">查看演进</button></div>
      </div>
    `;
  } else {
    footer = `
      <div class="review-footer">
        <span class="review-hint">候选已驳回${reason ? `：${esc(REJECT_REASONS[reason] ?? reason)}` : ''}，未写入知识库。</span>
        <div class="review-actions"><button class="btn" data-act="open-evolution">查看归档记录</button></div>
      </div>
    `;
  }

  $('#review-detail').innerHTML = `
    <div class="detail-head">
      <div>
        <div class="detail-title">${esc(title)}</div>
        <div class="detail-sub">${esc(candidate.candidate_id)} · ${esc(path)}</div>
      </div>
      <div class="detail-badges">
        <span class="badge ${typeTone(candidate.gap_type)}">${esc(TYPE_LABELS[candidate.gap_type] ?? candidate.gap_type)}</span>
        <span class="badge badge-blue">${esc(OP_LABELS[candidate.operation] ?? candidate.operation)}</span>
        <span class="badge ${riskTone(candidate.risk)}">${esc(RISK_LABELS[candidate.risk] ?? candidate.risk)}</span>
        <span class="badge ${candidateStatusTone(candidate.status)}">${esc(CANDIDATE_STATUS_LABELS[candidate.status] ?? candidate.status)}</span>
      </div>
    </div>

    <div class="meta-grid">
      <div class="meta-box"><strong>目标页面</strong>${targetStatus}<span class="mono"> ${esc(path)}</span></div>
      <div class="meta-box"><strong>门禁结果</strong>${candidate.gate?.passed ? '<span class="badge badge-green">通过</span>' : '<span class="badge badge-red">未通过</span>'}<span class="mono"> ${gateFailed ? esc((candidate.gate?.failed_rules ?? []).join(' / ')) : '可进入写入队列'}</span></div>
      <div class="meta-box"><strong>风险与置信度</strong>${esc(RISK_LABELS[candidate.risk] ?? candidate.risk)} · ${pct(candidate.confidence)}</div>
      <div class="meta-box"><strong>操作类型</strong><span class="mono">${esc(candidate.operation)}</span></div>
    </div>

    <div class="confidence-row">
      <span class="confidence-track"><span class="confidence-fill" style="width:${Math.max(0, Math.min(1, candidate.confidence ?? 0)) * 100}%"></span></span>
      <span class="confidence-num">置信度 ${pct(candidate.confidence)}</span>
    </div>
    <div class="gate-row">${gateHtml(candidate)}</div>

    <div class="meta-grid">
      <div class="meta-box"><strong>触发证据</strong><div class="evidence-list">${evidence || '<span class="muted">无结构化证据</span>'}</div></div>
      <div class="meta-box"><strong>生成说明</strong>${esc(candidate.why ?? '操作由缺口证据与白名单模板生成；不含自由改写。')}</div>
    </div>

    <div class="section-title" style="margin-bottom:6px">Markdown Diff 预览</div>
    ${diffHtml(candidate)}

    ${impactHtml(candidate)}
    ${footer}
  `;
}

function renderMarkdown(body) {
  const lines = splitLines(body);
  let html = '';
  let inList = false;
  const closeList = () => {
    if (inList) {
      html += '</ul>';
      inList = false;
    }
  };
  for (const line of lines) {
    if (/^###\s+/.test(line)) {
      closeList();
      html += `<h3>${inlineMarkdown(line.replace(/^###\s+/, ''))}</h3>`;
    } else if (/^##\s+/.test(line)) {
      closeList();
      html += `<h2>${inlineMarkdown(line.replace(/^##\s+/, ''))}</h2>`;
    } else if (/^#\s+/.test(line)) {
      closeList();
      html += `<h1>${inlineMarkdown(line.replace(/^#\s+/, ''))}</h1>`;
    } else if (/^-\s+/.test(line)) {
      if (!inList) {
        html += '<ul>';
        inList = true;
      }
      html += `<li>${inlineMarkdown(line.replace(/^-\s+/, ''))}</li>`;
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      html += `<p>${inlineMarkdown(line)}</p>`;
    }
  }
  closeList();
  return html || '<p class="muted">暂无正文。</p>';
}

function inlineMarkdown(text) {
  return esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, id, label) => `<button class="wiki-link" data-page="${id}">${label ?? id}</button>`);
}

function renderAtlas() {
  if (!app.data) return;
  const query = app.atlasQuery.trim().toLowerCase();
  const filtered = pages().filter((page) => {
    if (!query) return true;
    return [page.id, page.title, ...(page.aliases ?? []), ...(page.tags ?? [])].join(' ').toLowerCase().includes(query);
  });
  const groups = Object.fromEntries(LAYER_DEFS.map((layer) => [layer.id, []]));
  for (const page of filtered) groups[pageLayer(page)].push(page);
  const groupHtml = LAYER_DEFS.filter((layer) => layer.id !== 'archive').map((layer) => {
    const group = groups[layer.id];
    if (!group.length) return '';
    return `
      <div class="tree-group">
        <div class="tree-group-head"><span>${esc(layer.name)}</span><span>${group.length}</span></div>
        ${group.sort((a, b) => a.id.localeCompare(b.id)).map((page) => `
          <button class="tree-item ${page.id === app.selectedPage ? 'active' : ''}" data-page="${esc(page.id)}" title="${esc(page.title)}">
            <span class="tree-left"><span class="dot ${STATUS_TONES[page.status] ?? 'dot-muted'}"></span><span class="tree-name">${esc(page.id)}.md</span></span>
            <span class="tree-status">${esc(STATUS_LABELS[page.status] ?? page.status)}</span>
          </button>
        `).join('')}
      </div>
    `;
  }).join('');
  const versions = app.data?.git?.log?.length ?? 0;
  $('#atlas-tree').innerHTML = `${groupHtml || '<div class="tree-empty">没有匹配的页面。</div>'}<button class="archive-link" data-act="open-evolution">_archive / 历史归档 · ${versions} 个快照</button>`;
  $('#tree-count').textContent = `${filtered.length} 个页面${query ? ' · 搜索结果' : ' · 按资产角色分组'}`;

  const page = pageById(app.selectedPage) ?? filtered[0];
  if (!page) {
    $('#atlas-document').innerHTML = '<div class="doc-empty">没有可展示的页面。</div>';
    return;
  }
  const refs = backlinks(page.id);
  const hits = queryHits(page.id);
  const evalQueries = app.data?.reports?.final?.query_eval ?? [];
  $('#atlas-document').innerHTML = `
    <div class="doc-head">
      <div>
        <div class="doc-title">${esc(page.title)}</div>
        <div class="doc-path">${esc(pagePath(page.id))} · ${esc(STATUS_LABELS[page.status] ?? page.status)}</div>
      </div>
      <div class="doc-badges">
        <span class="badge badge-blue">${esc(page.type)}</span>
        <span class="badge ${page.status === 'active' ? 'badge-green' : page.status === 'stale' ? 'badge-amber' : page.status === 'disputed' ? 'badge-red' : 'badge-muted'}">${esc(STATUS_LABELS[page.status] ?? page.status)}</span>
      </div>
    </div>
    <div class="profile-grid">
      <div class="profile-box"><div class="profile-label">最近更新</div><div class="profile-value mono">${esc(page.updated_at ?? '—')}</div></div>
      <div class="profile-box"><div class="profile-label">文档版本</div><div class="profile-value">v${esc(page.doc_version ?? '—')}</div></div>
      <div class="profile-box"><div class="profile-label">被引用次数</div><div class="profile-value">${refs.length} 个页面</div></div>
      <div class="profile-box"><div class="profile-label">检索命中</div><div class="profile-value">${hits} / ${evalQueries.length} 条冻结点</div></div>
      <div class="profile-box"><div class="profile-label">来源与属性</div><div class="profile-value">${(page.sources ?? []).length} 来源 · ${(page.attributes ?? []).length} 属性</div></div>
      <div class="profile-box"><div class="profile-label">最近修订</div><div class="profile-value mono">${esc(lastCommitForPage(page.id))}</div></div>
    </div>
    <div class="doc-body">${renderMarkdown(page.body)}</div>
    ${page.unresolved?.length ? `<div class="unresolved-row">未解析链接：${esc(page.unresolved.join('、'))}</div>` : ''}
  `;
}

function renderMetricsCard() {
  const final = finalMetrics();
  if (!Object.keys(final).length) {
    $('#evolution-metrics').innerHTML = '<div class="card-header"><div><div class="card-title">迭代评测对比</div><div class="card-subtitle">暂无评测快照</div></div></div><div class="queue-empty">还没有 baseline / final 评测结果。</div>';
    return;
  }
  const metrics = [
    { name: 'query_hit_rate', label: 'Top-3 查询命中率' },
    { name: 'repair_rate', label: '缺陷修复率' },
    { name: 'gap_precision', label: '提案精确率' },
    { name: 'adoption_rate', label: '候选采纳率' },
  ];
  const rows = metrics.map((metric) => {
    const before = metricValue('baseline', metric.name);
    const after = metricValue('final', metric.name);
    const afterValue = typeof after === 'number' ? after : 0;
    const beforeValue = typeof before === 'number' ? before : 0;
    const delta = typeof before === 'number' && typeof after === 'number' ? (after - before) * 100 : null;
    return `
      <div class="metric-row">
        <div class="metric-head"><span class="metric-name">${metric.label}</span><span class="metric-value">${pct(after)}</span></div>
        <div class="metric-track">
          <div class="metric-fill green" style="width:${Math.max(0, Math.min(1, afterValue)) * 100}%"></div>
          <div class="metric-baseline" style="left:${Math.max(0, Math.min(1, beforeValue)) * 100}%"></div>
        </div>
        <div class="metric-foot"><span>基线 ${pct(before)}</span><span class="${delta > 0 ? 'metric-positive' : 'metric-neutral'}">${delta === null ? '—' : `${delta > 0 ? '+' : ''}${delta.toFixed(1)}pp`}</span></div>
      </div>
    `;
  }).join('');
  $('#evolution-metrics').innerHTML = `
    <div class="card-header">
      <div><div class="card-title">迭代评测对比</div><div class="card-subtitle">基线 ${esc(app.data?.summary?.baseline_commit ?? '—')} → 终态 ${esc(app.data?.summary?.final_commit ?? '—')}</div></div>
      <span class="badge badge-green">冻结真值 14 条</span>
    </div>
    ${rows}
    <div class="schedule-note">命中率与采纳率来自 24 条冻结查询；修复率按终态复检计算，不把“标记过期”算作修复。</div>
  `;
}

function renderHistory() {
  const commits = app.data?.git?.log ?? [];
  if (!commits.length) {
    $('#history-list').innerHTML = '<div class="history-empty">暂无 Git 提交。</div>';
    return;
  }
  const latestActive = batches().filter((batch) => !batch.rolled_back).at(-1) ?? null;
  $('#history-list').innerHTML = commits.map((commit, index) => {
    const batch = batches().find((item) => item.commit === commit.hash);
    const isActiveRollbackTarget = latestActive?.batch_id === batch?.batch_id;
    return `
      <div class="history-item ${index === 0 ? 'latest' : ''}">
        <span class="commit-dot ${index === 0 ? '' : 'muted-dot'}"></span>
        <div class="history-main">
          <div class="history-top"><span class="history-hash">${esc(commit.hash)}</span><span class="history-time">${esc(fmtShort(commit.date))}</span></div>
          <div class="history-subject">${esc(commit.subject)}</div>
          <div class="history-meta">
            ${batch ? `<span class="badge badge-green">${batch.candidate_ids?.length ?? 0} 条候选</span><span class="badge badge-muted">${batch.changed_pages?.length ?? 0} 页变更</span>` : '<span class="badge badge-muted">基线快照</span>'}
            ${batch?.rolled_back ? '<span class="badge badge-amber">已回滚</span>' : ''}
            ${isActiveRollbackTarget ? `<button class="btn sm reject" data-act="rollback" data-batch="${esc(batch.batch_id)}">回滚最新批次</button>` : ''}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function renderScheduleDetail() {
  const plan = app.schedule?.plan;
  if (!plan) {
    $('#schedule-detail').innerHTML = '<div class="card-header"><div><div class="card-title">扫描计划</div><div class="card-subtitle">只读预览</div></div></div><div class="queue-empty">扫描计划未加载。</div>';
    return;
  }
  const mode = app.schedule?.schedule?.mode;
  const triggerLabels = { daily: '每日', weekly: '每周', on_change: '按变更触发' };
  const jobs = plan.jobs ?? [];
  const runs = (app.schedule?.runs ?? []).slice(0, 3);
  $('#schedule-detail').innerHTML = `
    <div class="card-header">
      <div><div class="card-title">扫描计划</div><div class="card-subtitle">配置热加载 · 修改 state/schedule.json</div></div>
      <span class="badge ${mode === 'active' ? 'badge-green' : 'badge-amber'}">${mode === 'active' ? '自动调度激活' : '手动模式'}</span>
    </div>
    <table class="schedule-table">
      <thead><tr><th>任务</th><th>触发</th><th>下一次</th><th>预算</th></tr></thead>
      <tbody>${jobs.length ? jobs.map((job) => `
        <tr><td class="mono">${esc(job.id)}</td><td>${esc(triggerLabels[job.trigger] ?? job.trigger)}</td><td>${esc(job.next_run ? fmtNextRun(job.next_run) : '由变更触发')}</td><td>${esc(job.budget?.max_pages ?? '—')} 页 / ${esc(job.budget?.max_minutes ?? '—')} 分</td></tr>
      `).join('') : '<tr><td colspan="4">没有启用中的计划任务</td></tr>'}</tbody>
    </table>
    <div class="schedule-note">最近运行：${runs.length ? runs.map((run) => `${esc(run.tier)} · ${esc(run.status)} · ${esc(run.pages_scanned ?? 0)} 页`).join('；') : '还没有扫描运行记录'}</div>
  `;
}

function renderQueryCard() {
  const result = app.queryResult;
  let body = '<div class="schedule-note">在沙箱里验证检索效果；命中率来自 24 条冻结查询。</div>';
  if (result?.loading) body = '<div class="query-answer"><div class="skeleton-line"></div><div class="skeleton-line" style="width:80%"></div></div>';
  else if (result) {
    const pages = Array.isArray(result.pages) ? result.pages : [];
    const top3 = Array.isArray(result.top3)
      ? result.top3.join(' · ')
      : (pages.length ? pages.slice(0, 3).map((page) => page.id).join(' · ') : '—');
    body = `
      <div class="query-answer">
        <span class="badge ${result.coverage_gap ? 'badge-amber' : 'badge-green'}">${result.coverage_gap ? '覆盖不足' : '已覆盖'}</span>
        <span class="badge badge-muted">${(result.citations ?? []).length} 条引用</span>
        <div style="margin-top:5px">${inlineMarkdown(result.answer ?? '暂无回答')}</div>
        <div class="query-top3">Top-3：${esc(top3)}</div>
      </div>
    `;
  }
  $('#query-card').innerHTML = `
    <div class="card-header">
      <div><div class="card-title">检索验证</div><div class="card-subtitle">用冻结问题检查当前知识库</div></div>
      <span class="badge badge-blue">/api/query</span>
    </div>
    <form class="query-form" id="query-form">
      <input id="query-input" name="q" type="search" value="${esc(app.queryText)}" placeholder="例如：颠簸路面底盘异响怎么排查？" autocomplete="off" />
      <button class="btn" type="submit">查询</button>
    </form>
    <div class="query-samples" style="margin-top:5px;display:flex;gap:4px;flex-wrap:wrap">
      <button class="btn sm ghost" data-query="颠簸路面底盘异响怎么排查？">底盘异响</button>
      <button class="btn sm ghost" data-query="12V 蓄电池亏电怎么排查">蓄电池亏电</button>
    </div>
    ${body}
  `;
}

function renderEvolution() {
  if (!app.data) return;
  renderHistory();
  renderMetricsCard();
  renderScheduleDetail();
  renderQueryCard();
}

function filterHintHtml() {
  if (app.view === 'review') {
    const labels = [];
    if (app.layer) labels.push(`目录：${layerDef(app.layer).name}`);
    labels.push({ pending: '待处理提案', applied: '自动通过记录', rejected: '已驳回记录', all: '全部提案' }[app.queueFilter] ?? '全部提案');
    const clear = app.layer ? '<button class="filter-clear" data-act="clear-filters">清除目录筛选</button>' : '';
    return `<span>当前筛选：${esc(labels.join(' / '))}</span>${clear}`;
  }
  if (app.view === 'atlas') return '<span>按资产角色浏览 · 点击页面查看体检档案</span>';
  return `<span>基线 ${esc(app.data?.summary?.baseline_commit ?? '—')} → 终态 ${esc(app.data?.summary?.final_commit ?? '—')} · 可回滚最新批次</span>`;
}

function applyView() {
  $$('.view-tab').forEach((tab) => {
    const active = tab.dataset.view === app.view;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  $$('.workspace-view').forEach((view) => view.classList.add('hidden'));
  $(`#view-${app.view}`)?.classList.remove('hidden');
  $('#filter-hint').innerHTML = filterHintHtml();
}

function switchView(view) {
  if (!VIEWS.has(view)) return;
  app.view = view;
  history.replaceState(null, '', `#${view}`);
  applyView();
}

function renderAll() {
  if (!app.data) return;
  renderTop();
  renderInventory();
  renderFunnel();
  renderQueue();
  renderAtlas();
  renderEvolution();
  applyView();
}

async function refresh() {
  try {
    const [data, schedule] = await Promise.all([
      api('/api/state'),
      api('/api/schedule').catch(() => null),
    ]);
    app.data = data;
    app.schedule = schedule;
    renderAll();
  } catch (error) {
    toast(`刷新失败：${error.message}`, 'err');
    if (!app.data) $('#review-detail').innerHTML = `<div class="queue-empty">无法读取演示数据：${esc(error.message)}。请先在项目目录运行 <code>npm run demo</code>。</div>`;
  }
}

function openModify(candidate) {
  app.modifyId = candidate.candidate_id;
  $('#modify-text').value = JSON.stringify(candidate.proposed_value, null, 2);
  $('#modify-dialog').showModal();
}

async function postReview(candidateId, verdict, reason = null, modifiedValue = null) {
  return api('/api/review', {
    method: 'POST',
    body: JSON.stringify({ candidate_id: candidateId, verdict, reason, modified_value: modifiedValue, reviewer: 'ui:local' }),
  });
}

async function postApply() {
  return api('/api/apply', { method: 'POST', body: JSON.stringify({ reviewer: 'ui:local' }) });
}

function applyResultMessage(result) {
  const regression = result.batch?.regression?.checked
    ? `；回归预检通过（${(result.batch.regression.metrics ?? []).map((metric) => `${metric.name} ${pct(metric.before)}→${pct(metric.after)}`).join('，')}）`
    : '';
  return `批次 ${result.batch.batch_id} 已写入，提交 ${result.batch.commit}${regression}`;
}

async function writeApproved() {
  if (!confirm('将当前已通过候选写入知识库并生成 Git 提交？')) return;
  try {
    const result = await postApply();
    toast(applyResultMessage(result));
  } catch (error) {
    const regression = error.details?.regression;
    const detail = regression
      ? `回归预检未通过：${(regression.metrics ?? regression.regressions ?? []).map((metric) => `${metric.name} ${pct(metric.before)}→${pct(metric.after)}`).join('，')}；候选仍保持待应用`
      : error.message;
    toast(detail, 'err');
  }
  await refresh();
}

async function approveAndWrite(candidateId) {
  if (!confirm('批准该候选并立即写入 Git？写入后可通过演进视图回滚。')) return;
  try {
    await postReview(candidateId, 'approve');
    const result = await postApply();
    toast(applyResultMessage(result));
  } catch (error) {
    toast(error.message, 'err');
  }
  await refresh();
}

async function rejectCandidate(candidateId) {
  const select = $(`select[data-reason-for="${candidateId}"]`);
  const reason = select?.value ?? 'insufficient_evidence';
  try {
    await postReview(candidateId, 'reject', reason);
    toast(`已驳回 ${candidateId}（${REJECT_REASONS[reason]}）`);
  } catch (error) {
    toast(error.message, 'err');
  }
  await refresh();
}

async function saveModified() {
  let parsed;
  try {
    parsed = JSON.parse($('#modify-text').value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('修改内容必须是 JSON 对象');
  } catch (error) {
    toast(`修改内容无效：${error.message}`, 'err');
    return;
  }
  $('#modify-dialog').close();
  try {
    await postReview(app.modifyId, 'modify', null, parsed);
    const result = await postApply();
    toast(`已修改并写入：${applyResultMessage(result)}`);
  } catch (error) {
    toast(error.message, 'err');
  }
  await refresh();
}

async function runScan() {
  const button = $('#scan-btn');
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = '扫描中…';
  try {
    const result = await api('/api/scan', {
      method: 'POST',
      body: JSON.stringify({ tier: 'nightly', trigger: 'manual' }),
    });
    toast(result.ok ? `扫描完成：${result.record.pages_scanned ?? 0} 页，生成 ${result.record.candidates_created ?? 0} 条候选` : `扫描结束：${result.record.status}`);
  } catch (error) {
    toast(`扫描失败：${error.message}`, 'err');
  } finally {
    button.disabled = false;
    button.textContent = '立即扫描';
    await refresh();
  }
}

async function rollbackBatch(batchId) {
  if (!confirm(`回滚批次 ${batchId}？这会用 git revert 生成一个反向提交。`)) return;
  try {
    await api('/api/rollback', { method: 'POST', body: JSON.stringify({ batch_id: batchId, reviewer: 'ui:local', reason: 'UI 回滚' }) });
    toast(`批次 ${batchId} 已回滚`);
  } catch (error) {
    toast(error.message, 'err');
  }
  await refresh();
}

async function runQuery(question) {
  const text = String(question ?? '').trim();
  if (!text) {
    toast('请输入检索问题', 'warn');
    return;
  }
  app.queryText = text;
  app.queryResult = { loading: true };
  renderQueryCard();
  try {
    app.queryResult = await api(`/api/query?q=${encodeURIComponent(text)}`);
  } catch (error) {
    app.queryResult = { answer: `查询失败：${error.message}`, top3: '', citations: [], coverage_gap: true };
  }
  renderQueryCard();
}

function toggleLayer(layerId) {
  if (layerId === 'archive') {
    switchView('evolution');
    return;
  }
  if (app.layer === layerId) {
    app.layer = null;
    app.queueFilter = 'pending';
  } else {
    app.layer = layerId;
    app.queueFilter = 'all';
  }
  switchView('review');
  renderInventory();
  renderQueue();
  renderFunnel();
  applyView();
}

function filterProposals(filter) {
  app.queueFilter = filter;
  switchView('review');
  renderQueue();
  renderFunnel();
  applyView();
}

document.addEventListener('click', async (event) => {
  const viewTab = event.target.closest('.view-tab');
  if (viewTab) {
    switchView(viewTab.dataset.view);
    return;
  }
  const layerRow = event.target.closest('[data-layer]');
  if (layerRow) {
    toggleLayer(layerRow.dataset.layer);
    return;
  }
  const funnel = event.target.closest('[data-funnel]');
  if (funnel) {
    filterProposals(funnel.dataset.filterValue || 'all');
    return;
  }
  const queueFilter = event.target.closest('[data-queue-filter]');
  if (queueFilter) {
    app.queueFilter = queueFilter.dataset.queueFilter;
    renderQueue();
    renderFunnel();
    applyView();
    return;
  }
  const queueItemNode = event.target.closest('[data-candidate]');
  if (queueItemNode) {
    app.selectedCandidate = queueItemNode.dataset.candidate;
    renderQueue();
    return;
  }
  const pageButton = event.target.closest('[data-page]');
  if (pageButton) {
    const page = pageById(pageButton.dataset.page);
    if (!page) {
      toast(`页面尚未写入：${pageButton.dataset.page}`, 'warn');
      return;
    }
    app.selectedPage = page.id;
    switchView('atlas');
    renderAtlas();
    return;
  }
  const sample = event.target.closest('[data-query]');
  if (sample) {
    await runQuery(sample.dataset.query);
    return;
  }
  const action = event.target.closest('[data-act]');
  if (!action) return;
  const act = action.dataset.act;
  try {
    if (act === 'refresh') await refresh();
    if (act === 'open-evolution') switchView('evolution');
    if (act === 'clear-filters') {
      app.layer = null;
      app.queueFilter = 'pending';
      renderInventory();
      renderQueue();
      renderFunnel();
      applyView();
    }
    if (act === 'write-approved') await writeApproved();
    if (act === 'approve-write') await approveAndWrite(action.dataset.id);
    if (act === 'reject') await rejectCandidate(action.dataset.id);
    if (act === 'modify') {
      const candidate = candidateById(action.dataset.id);
      if (candidate) openModify(candidate);
    }
    if (act === 'rollback') await rollbackBatch(action.dataset.batch);
  } catch (error) {
    toast(error.message, 'err');
  }
});

document.addEventListener('submit', async (event) => {
  if (event.target.id !== 'query-form') return;
  event.preventDefault();
  await runQuery($('#query-input')?.value ?? '');
});

$('#atlas-search')?.addEventListener('input', (event) => {
  app.atlasQuery = event.target.value;
  renderAtlas();
});

$('#refresh-btn')?.addEventListener('click', () => refresh());
$('#apply-btn')?.addEventListener('click', () => writeApproved());
$('#scan-btn')?.addEventListener('click', () => runScan());
$('#modify-cancel')?.addEventListener('click', () => $('#modify-dialog').close());
$('#modify-save')?.addEventListener('click', () => saveModified());

window.addEventListener('hashchange', () => {
  const view = location.hash.slice(1);
  if (VIEWS.has(view)) {
    app.view = view;
    applyView();
  }
});

refresh();
