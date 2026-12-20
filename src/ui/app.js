const TYPE_LABELS = {
  broken_link: '断链',
  alias_missing: '缺少别名',
  stale_content: '来源过期',
  entity_missing: '术语缺页',
  cross_page_conflict: '跨页冲突',
  coverage_gap: '覆盖不足',
  engineer_note: '工程师备注',
};

const OP_LABELS = {
  ADD_ALIAS: '新增别名',
  REPLACE_LINK: '替换链接',
  UPDATE_SOURCE: '更新来源',
  MARK_STALE: '标记过期',
  ADD_CONFLICT: '标记冲突',
  CREATE_PAGE: '新建页面',
  APPEND_SECTION: '追加章节',
};

const RISK_LABELS = {
  high: '高风险',
  medium: '中风险',
  low: '低风险',
};

const GAP_STATUS_LABELS = {
  open: '待补',
  pending: '已挂候选',
  applied: '已写入',
  rejected: '候选已驳回',
};

const SEVERITY_LABELS = { high: '高严重度', medium: '中严重度', low: '低严重度' };

const INTERACTION_LABELS = { query: '提问', followup: '追问', note: '备注' };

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
  note_content: '备注内容',
  note_duplicate: '备注去重',
};

const EVIDENCE_LABELS = {
  source: '来源',
  page: '页面',
  query: '查询',
  glossary: '术语',
  interaction: '交互',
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

const VIEWS = new Set(['review', 'atlas', 'evolution', 'gaps', 'decision']);
const NAV_DEFS = {
  'overview-all': { view: 'review', overview: true, group: '知识库盘点', label: '全局盘点与漏斗', queueFilter: 'pending' },
  'layer-moc': { view: 'review', overview: true, group: '知识库盘点', label: 'MOC 总索引', layer: 'moc', queueFilter: 'all' },
  'layer-playbooks': { view: 'review', overview: true, group: '知识库盘点', label: 'Playbooks 规范', layer: 'playbooks', queueFilter: 'all' },
  'layer-domains': { view: 'review', overview: true, group: '知识库盘点', label: 'Domains 领域', layer: 'domains', queueFilter: 'all' },
  'review-all': { view: 'review', overview: true, group: '治理工作台', label: '全部待审提案', queueFilter: 'pending' },
  'review-conflict': { view: 'review', overview: true, group: '治理工作台', label: '规则冲突', opFilter: ['ADD_CONFLICT'], queueFilter: 'all' },
  'review-expired': { view: 'review', overview: true, group: '治理工作台', label: '信息过期', opFilter: ['MARK_STALE', 'UPDATE_SOURCE'], queueFilter: 'all' },
  'review-staging': { view: 'review', overview: true, group: '治理工作台', label: '暂存晋升', opFilter: ['CREATE_PAGE'], queueFilter: 'all' },
  'decision-window': { view: 'decision', overview: false, group: '治理工作台', label: '决策窗口', queueFilter: 'all' },
  'tree-browse': { view: 'atlas', overview: false, group: '知识资产树', label: '目录与正文预览' },
  'gaps-report': { view: 'gaps', overview: false, group: '缺口与交互', label: '知识缺口报告' },
  interactions: { view: 'gaps', overview: false, group: '缺口与交互', label: '工程师交互' },
  'history-git': { view: 'evolution', overview: false, group: '演进与评测', label: 'Git 提交与回滚' },
  'history-schedule': { view: 'evolution', overview: false, group: '演进与评测', label: '扫描与体检策略' },
};
const LEGACY_VIEW_NAV = { review: 'overview-all', atlas: 'tree-browse', gaps: 'gaps-report', evolution: 'history-git' };
const initialHash = location.hash.slice(1);
const initialNav = NAV_DEFS[initialHash] ? initialHash : LEGACY_VIEW_NAV[initialHash] ?? 'overview-all';
const initialNavDef = NAV_DEFS[initialNav];
const app = {
  data: null,
  schedule: null,
  nav: initialNav,
  view: initialNavDef.view,
  layer: initialNavDef.layer ?? null,
  opFilter: initialNavDef.opFilter ?? null,
  queueFilter: initialNavDef.queueFilter ?? 'pending',
  selectedCandidate: null,
  diff: null,
  selectedPage: 'index',
  atlasQuery: '',
  queryText: '',
  queryResult: null,
  lastQueryInteractionId: null,
  gapFilter: 'all',
  selectedGap: null,
  decision: null,
  decisionFilter: 'manual_decision_required',
  selectedDecision: null,
  decisionReason: '',
  notePageId: '',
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

function gapReports() {
  return app.data?.gap_report ?? [];
}

function interactions() {
  return app.data?.interactions ?? [];
}

function latestQueryInteraction() {
  return interactions().find((item) => item.type === 'query' || item.type === 'followup') ?? null;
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
    `<span class="pill">交互 <strong>${app.data.counts?.interactions ?? 0}</strong></span>`,
    '<span class="pill sandbox">沙箱模式 · Git 可回滚</span>',
    next
      ? `<span class="pill">体检 <strong>${esc(next)}</strong></span>`
      : `<span class="pill">扫描计划 <strong>${mode === 'active' ? '已激活' : '手动'}</strong></span>`,
  ].join('');
  $('#approved-count').textContent = String(approved);
  $('#apply-btn').disabled = approved === 0;
  $('#footer-time').textContent = `更新 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  renderNav();
}

function setNavCount(id, value) {
  const node = $(`#${id}`);
  if (node) node.textContent = String(value);
}

function layerPageCount(layerId) {
  return pages().filter((page) => pageLayer(page) === layerId).length;
}

function candidatesByOps(ops) {
  return candidates().filter((candidate) => ops.includes(candidate.operation));
}

function renderNav() {
  if (!app.data) return;
  const score = healthScore();
  const pending = candidates().filter((candidate) => candidate.status === 'pending' || candidate.status === 'approved').length;
  const head = String(app.data.git?.head ?? '—').slice(0, 7);
  const mode = app.schedule?.schedule?.mode === 'active' ? '已激活' : '手动';
  setNavCount('nav-health', score === null ? '—' : `${score}分`);
  setNavCount('nav-moc', layerPageCount('moc'));
  setNavCount('nav-playbooks', layerPageCount('playbooks'));
  setNavCount('nav-domains', layerPageCount('domains'));
  setNavCount('nav-pending', pending);
  setNavCount('nav-conflict', candidatesByOps(['ADD_CONFLICT']).length);
  setNavCount('nav-expired', candidatesByOps(['MARK_STALE', 'UPDATE_SOURCE']).length);
  setNavCount('nav-staging', candidatesByOps(['CREATE_PAGE']).length);
  setNavCount('nav-pages', pages().length);
  setNavCount('nav-gaps', gapReports().length);
  setNavCount('nav-interactions', interactions().length);
  setNavCount('nav-git-head', head);
  setNavCount('nav-mode', mode);
  const decisionCountsNow = decisionCounts();
  setNavCount('nav-decision', (decisionCountsNow.manual_decision_required ?? 0) + (decisionCountsNow.still_missing ?? 0));
  $$('.submenu-item[data-nav]').forEach((item) => item.classList.toggle('active', item.dataset.nav === app.nav));
}

function navGroupRoot(navKey) {
  const def = NAV_DEFS[navKey];
  if (!def) return 'overview-all';
  if (def.group === '知识库盘点') return 'overview-all';
  if (def.group === '治理工作台') return 'review-all';
  if (def.group === '知识资产树') return 'tree-browse';
  if (def.group === '缺口与交互') return 'gaps-report';
  if (def.group === '演进与评测') return 'history-git';
  return 'overview-all';
}

function crumbLink(navKey, label) {
  return `<button class="crumb-link" type="button" data-nav="${esc(navKey)}">${esc(label)}</button>`;
}

function breadcrumbContext() {
  if (app.view === 'review') {
    if (app.nav === 'overview-all') return '';
    const candidate = candidateById(app.selectedCandidate);
    return candidate ? pagePath(targetId(candidate)) : '';
  }
  if (app.view === 'atlas') {
    const page = pageById(app.selectedPage);
    return page ? pagePath(page.id) : '';
  }
  if (app.nav === 'gaps-report' && app.selectedGap) {
    return app.selectedGap;
  }
  return '';
}

function renderBreadcrumb() {
  const root = $('#breadcrumb');
  if (!root) return;
  if (!app.data) {
    root.innerHTML = '<span class="crumb-current">Wiki RSI</span>';
    return;
  }
  const def = NAV_DEFS[app.nav] ?? NAV_DEFS['overview-all'];
  const groupRoot = navGroupRoot(app.nav);
  const groupLabel = def.group;
  const groupCrumb = groupRoot === app.nav
    ? `<span class="crumb-current">${esc(groupLabel)}</span>`
    : crumbLink(groupRoot, groupLabel);
  const context = breadcrumbContext();
  const parts = [
    crumbLink('overview-all', 'Wiki RSI'),
    '<span class="crumb-sep">›</span>',
    groupCrumb,
    '<span class="crumb-sep">›</span>',
    `<span class="crumb-current">${esc(def.label)}</span>`,
  ];
  if (context) {
    parts.push('<span class="crumb-sep">›</span>', `<span class="crumb-current">${esc(context)}</span>`);
  }
  root.innerHTML = parts.join('');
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
    live_gaps: app.data?.counts?.live_gaps ?? 0,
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
    <span class="branch-item"><span class="branch-dot" style="background:var(--amber)"></span>实时缺口 ${counts.live_gaps}</span>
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
  if (app.opFilter) list = list.filter((candidate) => app.opFilter.includes(candidate.operation));
  return list;
}

function queueBaseCandidates() {
  let list = candidates();
  if (app.layer) list = list.filter((candidate) => candidateLayer(candidate) === app.layer);
  if (app.opFilter) list = list.filter((candidate) => app.opFilter.includes(candidate.operation));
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
  const base = queueBaseCandidates();
  const filters = [
    { key: 'pending', label: '待处理' },
    { key: 'applied', label: '自动' },
    { key: 'rejected', label: '驳回' },
    { key: 'all', label: '全部' },
  ];
  const scope = app.opFilter ? ` · ${NAV_DEFS[app.nav]?.label ?? '分类筛选'}` : '';
  $('#queue-count').textContent = `${list.length} 条${app.layer ? ` · ${layerDef(app.layer).name}` : ''}${scope}`;
  $('#queue-filters').innerHTML = filters.map((filter) => {
    const count = base.filter((candidate) => {
      if (filter.key === 'pending') return candidate.status === 'pending' || candidate.status === 'approved';
      if (filter.key === 'applied') return candidate.status === 'applied';
      if (filter.key === 'rejected') return candidate.status === 'rejected';
      return true;
    }).length;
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

function gapFilteredList() {
  const all = gapReports();
  if (app.gapFilter === 'open') return all.filter((gap) => gap.status === 'open');
  if (app.gapFilter === 'pending') return all.filter((gap) => gap.status === 'pending');
  if (app.gapFilter === 'applied') return all.filter((gap) => gap.status === 'applied');
  if (app.gapFilter === 'interaction') return all.filter((gap) => gap.source === 'interaction');
  if (app.gapFilter === 'scan') return all.filter((gap) => gap.source === 'scan');
  return all;
}

function gapItem(gap) {
  const selected = gap.gap_id === app.selectedGap;
  const source = gap.source === 'interaction'
    ? (gap.gap_type === 'engineer_note' ? '备注捕获' : '实时提问')
    : '扫描';
  return `
    <button type="button" class="gap-item ${selected ? 'selected' : ''}" data-gap="${esc(gap.gap_id)}">
      <div class="gap-item-top">
        <span class="badge ${typeTone(gap.gap_type)}">${esc(TYPE_LABELS[gap.gap_type] ?? gap.gap_type)}</span>
        <span class="gap-source">${esc(source)}</span>
      </div>
      <div class="gap-item-what">${esc(gap.what ?? gap.target ?? gap.gap_id)}</div>
      <div class="gap-item-meta">
        <span class="badge ${gap.status === 'open' ? 'badge-amber' : gap.status === 'applied' ? 'badge-green' : 'badge-blue'}">${esc(GAP_STATUS_LABELS[gap.status] ?? gap.status)}</span>
        <span>${esc(SEVERITY_LABELS[gap.severity] ?? '')}${gap.candidate_ids?.length ? ` · 候选 ${gap.candidate_ids.length}` : ''}</span>
      </div>
    </button>
  `;
}

function gapDetail(gap) {
  if (!gap) return '<div class="gap-detail-empty">选择左侧缺口查看“缺什么 / 为何缺 / 建议从何补全”。</div>';
  const evidence = (gap.evidence ?? []).map((item) => `
    <div class="evidence-row"><span class="evidence-kind">${esc(EVIDENCE_LABELS[item.kind] ?? item.kind ?? '证据')}</span><span>${esc(item.text ?? item.locator ?? '')}</span></div>
  `).join('');
  const candidates = (gap.candidate_ids ?? []).map((candidateId) => {
    const candidate = candidateById(candidateId);
    const status = candidate ? CANDIDATE_STATUS_LABELS[candidate.status] ?? candidate.status : '已归档';
    return `<button type="button" class="btn sm" data-candidate="${esc(candidateId)}">${esc(candidateId)} · ${esc(status)}</button>`;
  }).join('');
  const contextBits = [];
  if (gap.context?.confidence !== undefined) contextBits.push(`综合置信度 ${pct(gap.context.confidence)}`);
  if (gap.context?.evidence_score !== undefined) contextBits.push(`证据覆盖 ${pct(gap.context.evidence_score)}`);
  if (gap.occurrences > 1) contextBits.push(`重复出现 ${gap.occurrences} 次`);
  if (gap.interaction_id) contextBits.push(`交互 ${gap.interaction_id}`);
  return `
    <div class="gap-detail-head">
      <div>
        <div class="detail-title">${esc(TYPE_LABELS[gap.gap_type] ?? '知识缺口')}诊断</div>
        <div class="detail-sub">${esc(gap.gap_id)} · ${esc(gap.target ?? '')}</div>
      </div>
      <div class="detail-badges">
        <span class="badge ${typeTone(gap.gap_type)}">${esc(TYPE_LABELS[gap.gap_type] ?? gap.gap_type)}</span>
        <span class="badge ${gap.status === 'open' ? 'badge-amber' : 'badge-blue'}">${esc(GAP_STATUS_LABELS[gap.status] ?? gap.status)}</span>
      </div>
    </div>
    <div class="gap-three">
      <div class="gap-section"><div class="gap-section-label">缺什么</div><p>${esc(gap.what ?? '—')}</p></div>
      <div class="gap-section"><div class="gap-section-label">为何缺</div><p>${esc(gap.why ?? '—')}</p></div>
      <div class="gap-section"><div class="gap-section-label">建议从何补全</div><p>${esc(gap.suggestion ?? '—')}</p></div>
    </div>
    ${contextBits.length ? `<div class="gap-context">${contextBits.map((bit) => `<span class="badge badge-muted">${esc(bit)}</span>`).join('')}</div>` : ''}
    <div class="gap-evidence"><div class="gap-section-label">证据</div>${evidence || '<div class="muted">暂无结构化证据。</div>'}</div>
    <div class="gap-candidates">
      <div class="gap-section-label">关联候选</div>
      <div class="gap-candidate-actions">${candidates || '<span class="muted">尚未生成候选；可在本页下方用工程师备注生成草稿。</span>'}</div>
    </div>
    <div class="gap-detail-foot">最近观测 ${esc(fmtTime(gap.last_seen_at ?? gap.created_at))} · 来源 ${esc(gap.source ?? 'scan')}</div>
  `;
}

function renderNotePageOptions() {
  const select = $('#note-page');
  if (!select) return;
  const current = app.notePageId || select.value;
  const options = pages()
    .filter((page) => page.type !== 'index')
    .map((page) => `<option value="${esc(page.id)}">${esc(page.title)}${page.status !== 'active' ? ` · ${esc(STATUS_LABELS[page.status] ?? page.status)}` : ''}</option>`)
    .join('');
  select.innerHTML = `<option value="">新建页面草稿</option>${options}`;
  if (current && pages().some((page) => page.id === current)) select.value = current;
  else select.value = '';
}

function renderInteractionLog() {
  const logs = interactions().slice(0, 12);
  $('#interaction-count').textContent = `${interactions().length} 条`;
  if (!logs.length) {
    $('#interaction-log').innerHTML = '<div class="queue-empty">还没有工程师交互。上方提问或写下备注后，记录会出现在这里。</div>';
    return;
  }
  $('#interaction-log').innerHTML = logs.map((item) => {
    const kind = item.type === 'note' ? '备注' : item.type === 'followup' ? '追问' : '提问';
    const confidence = item.result?.confidence;
    const gapButton = item.gap_id ? `<button type="button" class="badge badge-amber gap-jump" data-gap="${esc(item.gap_id)}">查看缺口</button>` : '';
    const candidateButton = item.capture_candidate_id ? `<button type="button" class="badge badge-blue gap-jump" data-candidate="${esc(item.capture_candidate_id)}">查看候选</button>` : '';
    return `
      <div class="interaction-row">
        <div class="interaction-row-top">
          <span class="badge ${item.type === 'note' ? 'badge-blue' : item.type === 'followup' ? 'badge-amber' : 'badge-muted'}">${esc(INTERACTION_LABELS[item.type] ?? kind)}</span>
          <span class="interaction-actor">${esc(item.actor ?? '工程师')}</span>
          <span class="muted">${esc(fmtTime(item.at))}</span>
        </div>
        <div class="interaction-row-text">${esc(item.title ? `${item.title} · ${item.text}` : item.text)}</div>
        <div class="interaction-row-meta">
          ${confidence !== undefined ? `<span>置信 ${pct(confidence)}</span>` : ''}
          ${item.result?.coverage_gap ? '<span class="badge badge-amber">覆盖不足</span>' : ''}
          ${gapButton}${candidateButton}
        </div>
      </div>
    `;
  }).join('');
}

function renderGapReport() {
  if (!app.data) return;
  const all = gapReports();
  const filtered = gapFilteredList();
  const counts = {
    open: all.filter((gap) => gap.status === 'open').length,
    pending: all.filter((gap) => gap.status === 'pending').length,
    applied: all.filter((gap) => gap.status === 'applied').length,
    interaction: all.filter((gap) => gap.source === 'interaction').length,
  };
  $('#gap-stats').innerHTML = `
    <div class="gap-stat"><strong>${all.length}</strong><span>总缺口</span></div>
    <div class="gap-stat"><strong>${counts.open}</strong><span>待补</span></div>
    <div class="gap-stat"><strong>${counts.pending}</strong><span>已挂候选</span></div>
    <div class="gap-stat"><strong>${counts.applied}</strong><span>已写入</span></div>
    <div class="gap-stat"><strong>${counts.interaction}</strong><span>来自交互</span></div>
  `;
  const filters = [
    { key: 'all', label: '全部' },
    { key: 'open', label: '待补' },
    { key: 'pending', label: '已挂候选' },
    { key: 'applied', label: '已写入' },
    { key: 'interaction', label: '实时缺口' },
    { key: 'scan', label: '扫描缺口' },
  ];
  $('#gap-filters').innerHTML = filters.map((filter) => {
    const count = filter.key === 'all' ? all.length : gapReports().filter((gap) => {
      if (filter.key === 'open') return gap.status === 'open';
      if (filter.key === 'pending') return gap.status === 'pending';
      if (filter.key === 'applied') return gap.status === 'applied';
      if (filter.key === 'interaction') return gap.source === 'interaction';
      return gap.source === 'scan';
    }).length;
    return `<button type="button" class="queue-filter ${app.gapFilter === filter.key ? 'active' : ''}" data-gap-filter="${filter.key}">${filter.label} ${count}</button>`;
  }).join('');
  if (!filtered.length) {
    app.selectedGap = null;
    $('#gap-list').innerHTML = '<div class="queue-empty">当前筛选下没有缺口。</div>';
    $('#gap-detail').innerHTML = gapDetail(null);
  } else {
    if (!filtered.some((gap) => gap.gap_id === app.selectedGap)) app.selectedGap = filtered[0].gap_id;
    const selected = filtered.find((gap) => gap.gap_id === app.selectedGap) ?? filtered[0];
    $('#gap-list').innerHTML = filtered.map(gapItem).join('');
    $('#gap-detail').innerHTML = gapDetail(selected);
  }
  renderNotePageOptions();
  renderInteractionLog();
}

function decisionItems() {
  return app.decision?.items ?? [];
}

function decisionCounts() {
  return app.decision?.counts ?? { auto_updated: 0, manual_decision_required: 0, still_missing: 0 };
}

const DECISION_STATE_META = {
  auto_updated: { label: '已自动更新', badge: 'badge-green', hint: '已自动写入，此条仅告知；如不同意可驳回并回滚' },
  manual_decision_required: { label: '待你决策', badge: 'badge-amber', hint: '门禁或置信度未达自动更新条件，需要你决定是否替换' },
  still_missing: { label: '仍缺资料', badge: 'badge-red', hint: '缺口尚未消除，建议发起资料补充请求' },
};

function decisionStateMeta(state) {
  return DECISION_STATE_META[state] ?? { label: state, badge: 'badge-amber', hint: '' };
}

function decisionItemRow(item) {
  const meta = decisionStateMeta(item.state);
  const selected = item.id === app.selectedDecision;
  const overdue = item.sla?.overdue ? '<span class="badge badge-red">超时</span>' : '';
  const escalated = item.sla?.escalated ? '<span class="badge badge-amber">已升级</span>' : '';
  return `
    <div class="queue-item ${selected ? 'selected' : ''}" data-decision="${esc(item.id)}" role="button" tabindex="0" aria-pressed="${selected}">
      <div class="queue-item-top">
        <span class="badge ${meta.badge}">${esc(meta.label)}</span>
        ${overdue}${escalated}
        <span class="pill">${esc(item.kind === 'candidate' ? '修订提案' : '知识缺口')}</span>
      </div>
      <div class="queue-item-title">${esc(item.title || item.id)}</div>
      <div class="queue-item-sub">${esc(item.summary || item.page_id || '')}</div>
    </div>
  `;
}

function decisionDetailHtml(item) {
  if (!item) {
    return `
      <div class="card-header">
        <div>
          <div class="card-title">决策详情</div>
          <div class="card-subtitle">选择左侧条目查看处理方式</div>
        </div>
      </div>
      <div class="queue-empty">暂无待决策条目。运行一次全量扫描或发起资料补充后可在此查看。</div>
    `;
  }
  const meta = decisionStateMeta(item.state);
  const actions = Array.isArray(item.actions) ? item.actions : [];
  const actionLabel = {
    approve: '同意并替换',
    reject: '驳回（需填写原因）',
    modify: '修改后处理',
    'request-material': '发起资料补充',
    ignore: '暂不处理',
  };
  const sla = item.sla ?? {};
  const decision = item.decision;
  const decisionLine = decision && decision.status
    ? `<div class="detail-row"><span class="detail-label">已处理</span><span class="detail-value">${esc(decision.status)}${decision.actor ? ` · ${esc(decision.actor)}` : ''}${decision.reason ? ` · ${esc(decision.reason)}` : ''}</span></div>`
    : '';
  const materialLine = item.material_request_id
    ? `<div class="detail-row"><span class="detail-label">资料请求</span><span class="detail-value">${esc(item.material_request_id)}${item.material_request_status ? ` · ${esc(item.material_request_status)}` : ''}</span></div>`
    : '';
  const batchLine = item.batch_id
    ? `<div class="detail-row"><span class="detail-label">更新批次</span><span class="detail-value">${esc(item.batch_id)}${item.commit ? ` · ${esc(String(item.commit).slice(0, 8))}` : ''}${item.rollback_available ? ' · 可回滚' : ''}</span></div>`
    : '';
  const rollbackButton = item.batch_id && item.rollback_available
    ? `<button type="button" class="btn sm reject" data-act="rollback" data-batch="${esc(item.batch_id)}">回滚这次更新</button>`
    : '';
  return `
    <div class="card-header">
      <div>
        <div class="card-title">${esc(item.title || item.id)}</div>
        <div class="card-subtitle">${esc(meta.hint)}</div>
      </div>
      <span class="badge ${meta.badge}">${esc(meta.label)}</span>
    </div>
    <div class="detail-rows">
      <div class="detail-row"><span class="detail-label">条目</span><span class="detail-value">${esc(item.id)}</span></div>
      <div class="detail-row"><span class="detail-label">对象页面</span><span class="detail-value">${esc(item.page_id || '—')}</span></div>
      <div class="detail-row"><span class="detail-label">置信度</span><span class="detail-value">${item.confidence === null || item.confidence === undefined ? '—' : `${Math.round(Number(item.confidence) * 100)}%`}</span></div>
      <div class="detail-row"><span class="detail-label">门禁</span><span class="detail-value">${esc(item.gate?.decision ?? '—')}</span></div>
      <div class="detail-row"><span class="detail-label">处理时限</span><span class="detail-value">${esc(sla.due_at ?? '—')}${sla.hours_pending !== undefined ? ` · 已等待 ${Math.round(Number(sla.hours_pending))} 小时` : ''}</span></div>
      ${batchLine}
      ${materialLine}
      ${decisionLine}
    </div>
    <div class="detail-impact">${esc(item.summary || '')}</div>
    <div class="decision-reason-wrap">
      <label for="decision-reason">处理说明 / 驳回原因</label>
      <textarea id="decision-reason" rows="2" placeholder="驳回时必须填写原因；同意时选填"></textarea>
    </div>
    <div class="decision-actions">
      ${actions.map((act) => `<button type="button" class="btn ${act === 'approve' ? 'approve' : act === 'reject' ? 'reject' : 'ghost'}" data-decision-act="${esc(act)}" data-decision-id="${esc(item.id)}">${esc(actionLabel[act] ?? act)}</button>`).join('')}
      ${rollbackButton}
    </div>
  `;
}

function renderDecisionWindow() {
  if (!app.data) return;
  const counts = decisionCounts();
  const all = decisionItems();
  const statCards = [
    { key: 'manual_decision_required', label: '待你决策' },
    { key: 'auto_updated', label: '已自动更新（仅告知）' },
    { key: 'still_missing', label: '仍缺资料' },
  ];
  $('#decision-stats').innerHTML = statCards.map((card) => `
    <div class="gap-stat"><strong>${counts[card.key] ?? 0}</strong><span>${card.label}</span></div>
  `).join('') + `<div class="gap-stat"><strong>${all.filter((item) => item.sla?.overdue).length}</strong><span>已超时</span></div>`;

  const filters = [
    { key: 'all', label: '全部' },
    { key: 'manual_decision_required', label: '待你决策' },
    { key: 'auto_updated', label: '已自动更新' },
    { key: 'still_missing', label: '仍缺资料' },
  ];
  const diff = app.decision.gap_diff ?? null;
  const notified = Array.isArray(app.decision.notifications) ? app.decision.notifications : [];
  const autoItems = all.filter((item) => item.state === 'auto_updated');
  const notifiedKeys = new Set(notified.filter((entry) => entry.kind === 'auto_updated').map((entry) => entry.object));
  const pendingNotify = autoItems.filter((item) => !notifiedKeys.has(`auto:${item.id}:${item.batch_id ?? 'no-batch'}`)).length;
  const diffText = diff
    ? `本轮全量扫描：新增缺口 ${diff.new} · 持续 ${diff.persistent} · 已消除 ${diff.resolved}${diff.truncated ? '（本轮未扫完）' : ''}`
    : '还没有全量扫描的差异记录，先跑一次「scan -- full」就能看到这轮缺口变化。';
  const deprecations = Array.isArray(app.decision.rag_deprecations) ? app.decision.rag_deprecations : [];
  const deprecationHint = deprecations.length
    ? ` · 远程来源废止 ${deprecations.length} 条（建议按建议重跑 scan / ingest）`
    : '';
  $('#decision-gapdiff').innerHTML = [
    `<span class="decision-diff">${esc(diffText + deprecationHint)}</span>`,
    `<span class="decision-notify-badge">自动更新告知：已发 ${notified.filter((entry) => entry.kind === 'auto_updated').length} 条`,
    pendingNotify ? ` · 待告知 ${pendingNotify}` : '',
    '</span>',
  ].join('');
  $('#decision-filters').innerHTML = filters.map((filter) => {
    const count = filter.key === 'all' ? all.length : all.filter((item) => item.state === filter.key).length;
    return `<button type="button" class="queue-filter ${app.decisionFilter === filter.key ? 'active' : ''}" data-decision-filter="${filter.key}">${filter.label} ${count}</button>`;
  }).join('');

  const filtered = app.decisionFilter === 'all' ? all : all.filter((item) => item.state === app.decisionFilter);
  if (!filtered.length) {
    app.selectedDecision = null;
    $('#decision-list').innerHTML = '<div class="queue-empty">当前筛选下没有条目。</div>';
    $('#decision-detail').innerHTML = decisionDetailHtml(null);
    return;
  }
  if (!filtered.some((item) => item.id === app.selectedDecision)) app.selectedDecision = filtered[0].id;
  const selected = filtered.find((item) => item.id === app.selectedDecision) ?? filtered[0];
  $('#decision-list').innerHTML = filtered.map(decisionItemRow).join('');
  $('#decision-detail').innerHTML = decisionDetailHtml(selected);
}

async function refreshDecisionWindow() {
  try {
    app.decision = await api('/api/decision-window');
  } catch {
    app.decision = null;
  }
  renderDecisionWindow();
  renderNav();
}

async function actOnDecision(itemId, action) {
  const reasonNode = $('#decision-reason');
  const reason = reasonNode ? reasonNode.value.trim() : '';
  if (action === 'reject' && !reason) {
    toast('驳回必须填写原因', 'err');
    reasonNode?.focus();
    return;
  }
  try {
    const result = await api(`/api/decision-window/items/${encodeURIComponent(itemId)}/action`, {
      method: 'POST',
      body: JSON.stringify({ action, reason: reason || null }),
    });
    const effect = result?.effect ?? {};
    const extra = effect.material_request_id
      ? `，资料请求 ${effect.material_request_id}`
      : effect.batch_id
        ? `，批次 ${effect.batch_id}`
        : '';
    toast(`已处理：${itemId}${extra}`);
    app.decisionReason = '';
    await refreshDecisionWindow();
  } catch (error) {
    toast(`处理失败：${error.message}`, 'err');
  }
}

async function notifyAutoUpdatesFromUi() {
  try {
    const result = await api('/api/decision-window/notify-auto-updates', { method: 'POST', body: JSON.stringify({}) });
    const count = Array.isArray(result?.notified) ? result.notified.length : 0;
    toast(count ? `已告知 ${count} 条自动更新` : '没有新的自动更新需要告知');
    await refreshDecisionWindow();
  } catch (error) {
    toast(`告知失败：${error.message}`, 'err');
  }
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
        ${result.interaction_id ? '<span class="badge badge-blue">已记录交互</span>' : ''}
        ${result.gap_id ? `<button class="badge badge-amber gap-jump" data-gap="${esc(result.gap_id)}">查看实时缺口</button>` : ''}
        <div style="margin-top:5px">${inlineMarkdown(result.answer ?? '暂无回答')}</div>
        <div class="query-top3">Top-3：${esc(top3)}</div>
      </div>
    `;
  }
  $('#query-card').innerHTML = `
    <div class="card-header">
      <div><div class="card-title">检索验证</div><div class="card-subtitle">用冻结问题检查当前知识库</div></div>
      <span class="badge badge-blue">/api/interactions</span>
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
    const navLabel = NAV_DEFS[app.nav]?.label;
    if (navLabel && (app.opFilter || app.layer)) labels.push(navLabel);
    if (app.layer) labels.push(`目录：${layerDef(app.layer).name}`);
    if (app.opFilter) labels.push(app.opFilter.map((op) => OP_LABELS[op] ?? op).join(' / '));
    labels.push({ pending: '待处理提案', applied: '自动通过记录', rejected: '已驳回记录', all: '全部提案' }[app.queueFilter] ?? '全部提案');
    const clear = app.layer || app.opFilter ? '<button class="filter-clear" data-act="clear-filters">清除分类筛选</button>' : '';
    return `<span>当前筛选：${esc(labels.join(' / '))}</span>${clear}`;
  }
  if (app.view === 'atlas') return '<span>按资产角色浏览 · 点击页面查看体检档案</span>';
  if (app.view === 'gaps') {
    const labels = { all: '全部缺口', open: '待补缺口', pending: '已挂候选', applied: '已写入', interaction: '实时缺口', scan: '扫描缺口' };
    return `<span>当前筛选：${esc(labels[app.gapFilter] ?? '全部缺口')} · 缺口报告与工程师交互</span>`;
  }
  return `<span>基线 ${esc(app.data?.summary?.baseline_commit ?? '—')} → 终态 ${esc(app.data?.summary?.final_commit ?? '—')} · 可回滚最新批次</span>`;
}

function applyView() {
  const showOverview = NAV_DEFS[app.nav]?.overview !== false;
  $('#overviewSection')?.classList.toggle('hidden', !showOverview);
  $$('.workspace-view').forEach((view) => view.classList.add('hidden'));
  $(`#view-${app.view}`)?.classList.remove('hidden');
  $$('.submenu-item[data-nav]').forEach((item) => {
    const active = item.dataset.nav === app.nav;
    item.classList.toggle('active', active);
    item.setAttribute('aria-current', active ? 'page' : 'false');
  });
  $('#filter-hint').innerHTML = filterHintHtml();
  renderBreadcrumb();
}

function switchView(view, navKey = null) {
  if (!VIEWS.has(view)) return;
  app.view = view;
  let filterReset = false;
  if (navKey && NAV_DEFS[navKey]) {
    app.nav = navKey;
  } else if (view === 'review' && !['overview-all', 'layer-moc', 'layer-playbooks', 'layer-domains', 'review-all', 'review-conflict', 'review-expired', 'review-staging'].includes(app.nav)) {
    app.nav = app.layer ? `layer-${app.layer}` : 'review-all';
    filterReset = true;
  } else if (view === 'atlas' && app.nav !== 'tree-browse') {
    app.nav = 'tree-browse';
  } else if (view === 'gaps' && !['gaps-report', 'interactions'].includes(app.nav)) {
    app.nav = 'gaps-report';
    filterReset = true;
  } else if (view === 'evolution' && !['history-git', 'history-schedule'].includes(app.nav)) {
    app.nav = 'history-git';
  } else if (view === 'decision' && app.nav !== 'decision-window') {
    app.nav = 'decision-window';
  }
  if (filterReset || navKey === 'gaps-report') {
    app.opFilter = null;
  }
  history.replaceState(null, '', `#${app.nav}`);
  applyView();
}

function navigateTo(navKey) {
  const def = NAV_DEFS[navKey];
  if (!def) return;
  app.nav = navKey;
  app.view = def.view;
  app.layer = def.layer ?? null;
  app.opFilter = def.opFilter ?? null;
  if (def.queueFilter) app.queueFilter = def.queueFilter;
  history.replaceState(null, '', `#${navKey}`);
  renderQueue();
  renderFunnel();
  renderAtlas();
  renderGapReport();
  renderDecisionWindow();
  renderNav();
  applyView();
  $('#sidebar')?.classList.remove('open');
  if (navKey === 'interactions') {
    requestAnimationFrame(() => $('#interaction-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  } else {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function renderAll() {
  if (!app.data) return;
  renderTop();
  renderInventory();
  renderFunnel();
  renderQueue();
  renderAtlas();
  renderEvolution();
  renderGapReport();
  renderDecisionWindow();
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
    app.decision = await api('/api/decision-window').catch(() => null);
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
    const response = await api('/api/interactions', {
      method: 'POST',
      body: JSON.stringify({ type: 'query', text, actor: 'ui:engineer' }),
    });
    app.queryResult = {
      ...response.result,
      interaction_id: response.interaction.interaction_id,
      gap_id: response.gap?.gap_id ?? null,
    };
    app.lastQueryInteractionId = response.interaction.interaction_id;
    if (response.gap) toast(`已记录提问；覆盖不足，已生成实时缺口 ${response.gap.gap_id}`, 'warn');
    await refresh();
  } catch (error) {
    app.queryResult = { answer: `查询失败：${error.message}`, top3: '', citations: [], coverage_gap: true };
    renderQueryCard();
  }
}

async function runInteractionQuery(question, type = 'query') {
  const text = String(question ?? '').trim();
  if (!text) {
    toast('请输入问题或追问', 'warn');
    return;
  }
  const parent = type === 'followup' ? latestQueryInteraction() : null;
  if (type === 'followup' && !parent) {
    toast('还没有可追问的提问，请先记录一条提问', 'warn');
    return;
  }
  app.queryText = text;
  try {
    const response = await api('/api/interactions', {
      method: 'POST',
      body: JSON.stringify({
        type,
        text,
        parent_id: parent?.interaction_id ?? null,
        actor: 'ui:engineer',
      }),
    });
    app.lastQueryInteractionId = response.interaction.interaction_id;
    app.queryResult = {
      ...response.result,
      interaction_id: response.interaction.interaction_id,
      gap_id: response.gap?.gap_id ?? null,
    };
    if (response.gap) {
      app.selectedGap = response.gap.gap_id;
      toast(`交互已记录；覆盖不足，实时缺口 ${response.gap.gap_id} 已进入报告`, 'warn');
    } else {
      toast(type === 'followup' ? '追问已记录，父问题已作为上下文' : '提问已记录，当前覆盖充足');
    }
    await refresh();
    switchView('gaps');
    renderGapReport();
  } catch (error) {
    toast(`记录失败：${error.message}`, 'err');
  }
}

async function captureNoteFromUi() {
  const text = String($('#note-text')?.value ?? '').trim();
  if (text.length < 8) {
    toast('备注至少需要 8 个字符', 'warn');
    return;
  }
  const title = String($('#note-title')?.value ?? '').trim();
  const pageId = String($('#note-page')?.value ?? '').trim();
  try {
    const response = await api('/api/interactions', {
      method: 'POST',
      body: JSON.stringify({
        type: 'note',
        text,
        title: title || null,
        page_id: pageId || null,
        actor: 'ui:engineer',
      }),
    });
    app.notePageId = '';
    app.selectedGap = response.gap.gap_id;
    $('#note-text').value = '';
    $('#note-title').value = '';
    await refresh();
    switchView('gaps');
    renderGapReport();
    toast(`备注已捕获为候选 ${response.candidate.candidate_id}；审核通过后才会写入 Git`);
  } catch (error) {
    toast(`捕获失败：${error.message}`, 'err');
  }
}

function toggleLayer(layerId) {
  if (layerId === 'archive') {
    navigateTo('history-git');
    return;
  }
  const navKey = app.layer === layerId ? 'overview-all' : `layer-${layerId}`;
  if (!NAV_DEFS[navKey]) {
    navigateTo('overview-all');
    return;
  }
  navigateTo(navKey);
}

function filterProposals(filter) {
  app.queueFilter = filter;
  app.opFilter = null;
  app.nav = app.layer ? `layer-${app.layer}` : 'review-all';
  history.replaceState(null, '', `#${app.nav}`);
  renderQueue();
  renderFunnel();
  applyView();
}

document.addEventListener('click', async (event) => {
  const navNode = event.target.closest('[data-nav]');
  if (navNode) {
    navigateTo(navNode.dataset.nav);
    return;
  }
  const groupToggle = event.target.closest('[data-group-toggle]');
  if (groupToggle) {
    const group = groupToggle.closest('.nav-group');
    group?.classList.toggle('collapsed');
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
  const gapFilterNode = event.target.closest('[data-gap-filter]');
  if (gapFilterNode) {
    app.gapFilter = gapFilterNode.dataset.gapFilter;
    renderGapReport();
    applyView();
    return;
  }
  const gapNode = event.target.closest('[data-gap]');
  if (gapNode) {
    app.selectedGap = gapNode.dataset.gap;
    if (app.view !== 'gaps') switchView('gaps', 'gaps-report');
    renderGapReport();
    return;
  }
  const decisionFilterNode = event.target.closest('[data-decision-filter]');
  if (decisionFilterNode) {
    app.decisionFilter = decisionFilterNode.dataset.decisionFilter;
    renderDecisionWindow();
    applyView();
    return;
  }
  const decisionNode = event.target.closest('[data-decision]');
  if (decisionNode) {
    app.selectedDecision = decisionNode.dataset.decision;
    if (app.view !== 'decision') {
      app.nav = 'decision-window';
      app.view = 'decision';
      history.replaceState(null, '', '#decision-window');
    }
    renderDecisionWindow();
    applyView();
    return;
  }
  const decisionActNode = event.target.closest('[data-decision-act]');
  if (decisionActNode) {
    const act = decisionActNode.dataset.decisionAct;
    const id = decisionActNode.dataset.decisionId;
    if (act === 'modify') {
      const candidate = candidateById(id);
      if (!candidate) {
        toast('该条目无法直接修改，请改选其它处理方式', 'warn');
        return;
      }
      openModify(candidate);
      return;
    }
    await actOnDecision(id, act);
    return;
  }
  const queueItemNode = event.target.closest('[data-candidate]');
  if (queueItemNode) {
    app.selectedCandidate = queueItemNode.dataset.candidate;
    const selected = candidateById(app.selectedCandidate);
    if (app.view !== 'review') {
      app.queueFilter = selected && ['pending', 'approved'].includes(selected.status) ? 'pending' : 'all';
      switchView('review');
    }
    renderQueue();
    renderFunnel();
    applyView();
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
    if (act === 'open-evolution') navigateTo('history-git');
    if (act === 'clear-filters') {
      app.layer = null;
      app.opFilter = null;
      app.queueFilter = 'pending';
      app.nav = 'overview-all';
      history.replaceState(null, '', '#overview-all');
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
  if (event.target.id === 'query-form') {
    event.preventDefault();
    await runQuery($('#query-input')?.value ?? '');
    return;
  }
  if (event.target.id === 'interaction-query-form') {
    event.preventDefault();
    const mode = $('#interaction-mode')?.value === 'followup' ? 'followup' : 'query';
    const input = $('#interaction-input');
    await runInteractionQuery(input?.value ?? '', mode);
    if (input && !app.queryResult?.loading) input.value = '';
    return;
  }
  if (event.target.id === 'note-form') {
    event.preventDefault();
    await captureNoteFromUi();
  }
});

$('#atlas-search')?.addEventListener('input', (event) => {
  app.atlasQuery = event.target.value;
  renderAtlas();
});

$('#note-page')?.addEventListener('change', (event) => {
  app.notePageId = event.target.value;
});

$('#refresh-btn')?.addEventListener('click', () => refresh());
$('#apply-btn')?.addEventListener('click', () => writeApproved());
  $('#scan-btn')?.addEventListener('click', () => runScan());
  $('#decision-notify-btn')?.addEventListener('click', () => notifyAutoUpdatesFromUi());
  $('#modify-cancel')?.addEventListener('click', () => $('#modify-dialog').close());
$('#modify-save')?.addEventListener('click', () => saveModified());
$('#mobile-menu-btn')?.addEventListener('click', () => $('#sidebar')?.classList.toggle('open'));

window.addEventListener('hashchange', () => {
  const key = location.hash.slice(1);
  if (NAV_DEFS[key]) navigateTo(key);
  else if (VIEWS.has(key)) switchView(key);
});

refresh();
