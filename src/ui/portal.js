'use strict';

/**
 * 业务用户查询门户（v0.9）。
 * 只做三件事：查全部知识内容、发起资料补充请求、上传资料文件。
 * 所有渲染都走 textContent / createElement，避免把服务端文本当成 HTML。
 */

const API = {
  whoami: '/api/whoami',
  queryAgent: '/api/query/agent',
  interactions: '/api/interactions',
  materialRequests: '/api/material-requests',
};

const ROLE_LABELS = {
  business: '知识 Owner',
  system: '系统用户',
};

const STATE_LABELS = {
  requested: '已发起',
  notified: '已通知',
  uploaded: '已上传',
  validating: '校验中',
  linked: '已关联',
  closed: '已关闭',
  cancelled: '已取消',
};

const ALLOWED_EXTENSIONS = ['docx', 'md', 'pptx', 'pdf', 'xlsx'];
const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20MB 上限
const MAX_FILE_SIZE_LABEL = '20MB';

const state = {
  identity: null,
  actorFromUrl: readActorFromUrl(),
  lastQuery: null,
  lastResult: null,
  currentRequestId: null,
  querying: false,
  uploading: false,
  history: [],
};

const HISTORY_KEY = 'wiki-rsi-portal-history';
const HISTORY_LIMIT = 10;

const els = {};

function readActorFromUrl() {
  try {
    return new URLSearchParams(window.location.search).get('actor') || null;
  } catch (error) {
    return null;
  }
}

function $(id) {
  return document.getElementById(id);
}

function cacheElements() {
  const ids = [
    'identity-name', 'identity-role', 'identity-switch', 'identity-select',
    'query-form', 'question-input', 'query-button', 'query-status',
    'result-card', 'result-heading', 'result-confidence', 'gap-note', 'answer-text',
    'citations', 'citation-list', 'citation-empty', 'supplement-button',
    'supplement-card', 'supplement-sub', 'supplement-form',
    'request-title', 'request-description', 'request-submit', 'request-cancel', 'request-status',
    'upload-panel', 'request-id-value', 'file-input', 'upload-button', 'upload-status', 'upload-checks',
    'requests-status', 'request-list', 'requests-refresh',
    'feedback', 'feedback-helpful', 'feedback-not-helpful', 'feedback-status',
    'history-card', 'history-list', 'history-clear',
  ];
  for (const id of ids) els[toCamel(id)] = $(id);
}

function toCamel(id) {
  return id.replace(/-([a-z])/g, (match, letter) => letter.toUpperCase());
}

function currentActor() {
  if (state.identity && typeof state.identity.actor === 'string' && state.identity.actor) {
    return state.identity.actor;
  }
  return state.actorFromUrl || '';
}

function roleOf(identity) {
  return identity && identity.role === 'system' ? 'system' : 'business';
}

function setStatus(element, message, kind) {
  if (!element) return;
  element.textContent = message || '';
  element.classList.toggle('is-error', kind === 'error');
  element.classList.toggle('is-success', kind === 'success');
  element.classList.toggle('is-loading', kind === 'loading');
  element.hidden = !message;
}

function setBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  if (busy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function reveal(element, focusTarget) {
  if (element && typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
  }
  if (focusTarget && typeof focusTarget.focus === 'function') {
    focusTarget.focus({ preventScroll: true });
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${Math.ceil(bytes / 1024)}KB`;
}

async function requestJson(path, options = {}) {
  const headers = Object.assign({ Accept: 'application/json' }, options.headers || {});
  const actor = currentActor();
  if (actor) headers['X-Wiki-Actor'] = actor;
  if (options.body) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, Object.assign({}, options, { headers }));
  let data = null;
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : null;
  } catch (error) {
    data = null;
  }

  if (!response.ok) {
    const payload = data && typeof data === 'object' ? data : {};
    const message = payload.error || payload.message || `请求失败（状态码 ${response.status}）`;
    const error = new Error(String(message));
    error.status = response.status;
    error.code = payload.code || null;
    throw error;
  }
  return data || {};
}

/* ------------------------------- 身份识别 ------------------------------- */

async function loadIdentity() {
  try {
    const suffix = state.actorFromUrl ? `?actor=${encodeURIComponent(state.actorFromUrl)}` : '';
    const data = await requestJson(API.whoami + suffix);
    const users = Array.isArray(data.users)
      ? data.users.filter((user) => user && typeof user.id === 'string')
      : [];
    state.identity = {
      actor: String(data.actor || state.actorFromUrl || ''),
      role: data.role === 'system' ? 'system' : 'business',
      name: typeof data.name === 'string' ? data.name : '',
      known: data.known !== false,
      users,
    };
    renderIdentity();
  } catch (error) {
    state.identity = {
      actor: state.actorFromUrl || '',
      role: 'business',
      name: '',
      known: false,
      users: [],
    };
    renderIdentity();
    setStatus(els.queryStatus, '暂时没有识别到身份，仍然可以查询全部知识内容。', 'error');
  }
}

function renderIdentity() {
  const identity = state.identity;
  if (!identity) return;
  const role = roleOf(identity);
  const roleLabel = ROLE_LABELS[role];
  const rawName = identity.name && identity.name !== 'business' && identity.name !== 'system'
    ? identity.name
    : '';
  const displayName = rawName || roleLabel;

  if (els.identityName) els.identityName.textContent = displayName;
  if (els.identityRole) {
    els.identityRole.textContent = roleLabel;
    els.identityRole.classList.toggle('role-business', role === 'business');
    els.identityRole.classList.toggle('role-system', role === 'system');
  }

  if (els.identitySwitch && els.identitySelect) {
    const users = identity.users || [];
    if (users.length >= 2) {
      els.identitySelect.replaceChildren();
      let matched = false;
      if (identity.actor && !users.some((user) => user.id === identity.actor)) {
        const current = document.createElement('option');
        current.value = identity.actor;
        current.textContent = `${displayName}（当前身份）`;
        current.selected = true;
        els.identitySelect.append(current);
        matched = true;
      }
      for (const user of users) {
        const option = document.createElement('option');
        option.value = user.id;
        option.textContent = `${user.name || user.id}（${ROLE_LABELS[user.role] || ROLE_LABELS.business}）`;
        if (user.id === identity.actor) {
          option.selected = true;
          matched = true;
        }
        els.identitySelect.append(option);
      }
      if (!matched && els.identitySelect.options.length > 0) {
        els.identitySelect.selectedIndex = 0;
      }
      els.identitySwitch.hidden = false;
    } else {
      els.identitySwitch.hidden = true;
    }
  }

  if (els.supplementSub) {
    els.supplementSub.textContent = role === 'system'
      ? '写下缺的是哪份资料；系统用户代业务同事补充时，会留下代办记录。'
      : '写下缺的是哪份资料，提交后可以马上上传文件。';
  }
}

function onIdentityChange() {
  state.actorFromUrl = els.identitySelect.value || null;
  state.identity = null;
  if (els.identityName) els.identityName.textContent = '正在识别…';
  loadIdentity().then(() => loadRequests());
}

/* -------------------------------- 查询流程 -------------------------------- */

async function runQuery(event) {
  if (event) event.preventDefault();
  if (state.querying) return;

  const question = els.questionInput ? els.questionInput.value.trim() : '';
  if (!question) {
    setStatus(els.queryStatus, '先写下你想查的问题，再点查询。', 'error');
    if (els.questionInput) els.questionInput.focus();
    return;
  }

  state.querying = true;
  setBusy(els.queryButton, true);
  setStatus(els.queryStatus, '正在查询，请稍等…', 'loading');
  if (els.feedback) els.feedback.hidden = true;

  try {
    const suffix = `?q=${encodeURIComponent(question)}&llm=0`;
    const data = await requestJson(API.queryAgent + suffix);
    state.lastQuery = question;
    state.lastResult = data;
    renderAnswer(data, question);
    pushHistory(question);
    setStatus(els.queryStatus, '', null);
    recordQuery(question, data);
  } catch (error) {
    setStatus(els.queryStatus, `查询没有完成：${error.message}`, 'error');
  } finally {
    state.querying = false;
    setBusy(els.queryButton, false);
  }
}

function pickAnswer(data) {
  if (!data || typeof data !== 'object') {
    return '没有拿到回答内容，请稍后再试。';
  }
  for (const key of ['answer', 'extractive_answer', 'text', 'content']) {
    if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim();
  }
  return '这次没有返回文字答案，可以换个问法再查一次，或者补充一份资料。';
}

function pickCitations(data) {
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data.citations) && data.citations.length > 0) return data.citations;
  if (Array.isArray(data.pages)) {
    return data.pages.map((page) => ({ page_id: page && page.id, page_title: page && page.title }));
  }
  return [];
}

function citationTitle(citation) {
  if (!citation || typeof citation !== 'object') return '未命名来源';
  for (const key of ['page_title', 'title', 'name', 'label', 'page_id', 'id']) {
    if (typeof citation[key] === 'string' && citation[key].trim()) return citation[key].trim();
  }
  return '未命名来源';
}

function citationMeta(citation) {
  if (!citation || typeof citation !== 'object') return '';
  const parts = [];
  if (typeof citation.section === 'string' && citation.section.trim()) {
    parts.push(citation.section.trim());
  }
  if (Array.isArray(citation.source_doc_ids) && citation.source_doc_ids.length > 0) {
    parts.push(`来源文档：${citation.source_doc_ids.map((id) => String(id)).join('、')}`);
  }
  return parts.join(' · ');
}

function renderAnswer(data, question) {
  if (!els.resultCard) return;
  els.answerText.textContent = pickAnswer(data);
  if (els.resultHeading) {
    els.resultHeading.setAttribute('tabindex', '-1');
  }

  const citations = pickCitations(data);
  if (els.citationList) {
    els.citationList.replaceChildren();
    for (const citation of citations) {
      const item = document.createElement('li');
      item.className = 'citation-item';
      const title = document.createElement('span');
      title.className = 'citation-title';
      title.textContent = citationTitle(citation);
      item.append(title);
      const meta = citationMeta(citation);
      if (meta) {
        const metaNode = document.createElement('span');
        metaNode.className = 'citation-meta';
        metaNode.textContent = meta;
        item.append(metaNode);
      }
      els.citationList.append(item);
    }
  }
  if (els.citations) els.citations.hidden = citations.length === 0;
  if (els.citationEmpty) els.citationEmpty.hidden = citations.length > 0;

  if (els.resultConfidence) {
    if (citations.length > 0) {
      els.resultConfidence.textContent = `${citations.length} 条来源`;
      els.resultConfidence.hidden = false;
    } else {
      els.resultConfidence.hidden = true;
    }
  }

  let gapNote = '';
  if (typeof data.follow_up_gap === 'string' && data.follow_up_gap.trim()) {
    gapNote = data.follow_up_gap.trim();
  } else if (data && data.coverage_gap === true) {
    gapNote = '知识库里关于这个问题的内容可能还不够，可以在下面补充一份资料。';
  }
  if (els.gapNote) {
    els.gapNote.textContent = gapNote;
    els.gapNote.hidden = !gapNote;
  }

  if (els.supplementCard) els.supplementCard.hidden = false;
  els.resultCard.hidden = false;
  const prompt = `补充资料 · ${question}`;
  if (els.supplementButton) els.supplementButton.setAttribute('aria-label', prompt);
  if (els.feedback) {
    els.feedback.hidden = false;
    setStatus(els.feedbackStatus, '', null);
    setBusy(els.feedbackHelpful, false);
    setBusy(els.feedbackNotHelpful, false);
  }
  reveal(els.resultCard, els.resultHeading);
}

async function recordQuery(question, data) {
  const citations = pickCitations(data);
  const first = citations[0];
  const pageId = first && typeof first === 'object'
    ? String(first.page_id || first.id || '')
    : '';
  const body = { type: 'query', text: question };
  const actor = currentActor();
  if (actor) body.actor = actor;
  if (pageId) body.page_id = pageId;
  try {
    await requestJson(API.interactions, { method: 'POST', body: JSON.stringify(body) });
  } catch (error) {
    // 记录一次查询失败不影响用户看到的答案，这里不打断主流程。
  }
}

/* ---------------------------- 查询反馈与会话历史 ---------------------------- */

function timeText(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleString('zh-CN', { hour12: false });
  } catch (error) {
    return '';
  }
}

function loadHistory() {
  try {
    const raw = window.sessionStorage.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    state.history = Array.isArray(parsed)
      ? parsed.filter((entry) => entry && typeof entry.q === 'string' && entry.q.trim()).slice(0, HISTORY_LIMIT)
      : [];
  } catch (error) {
    state.history = [];
  }
  renderHistory();
}

function saveHistory() {
  try {
    window.sessionStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
  } catch (error) {
    // 本地存储不可用时不影响查询，只是刷新后看不到历史。
  }
}

function pushHistory(question) {
  if (!question) return;
  state.history = [
    { q: question, at: new Date().toISOString() },
    ...state.history.filter((entry) => entry.q !== question),
  ].slice(0, HISTORY_LIMIT);
  saveHistory();
  renderHistory();
}

function renderHistory() {
  if (!els.historyCard || !els.historyList) return;
  els.historyList.replaceChildren();
  if (state.history.length === 0) {
    els.historyCard.hidden = true;
    return;
  }
  els.historyCard.hidden = false;
  for (const entry of state.history) {
    const item = document.createElement('li');
    item.className = 'history-item';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history-query';
    button.textContent = entry.q;
    button.setAttribute('aria-label', `再查一次：${entry.q}`);
    button.addEventListener('click', () => {
      if (els.questionInput) els.questionInput.value = entry.q;
      runQuery();
    });
    item.append(button);
    const time = document.createElement('span');
    time.className = 'history-time';
    time.textContent = timeText(entry.at);
    item.append(time);
    els.historyList.append(item);
  }
}

function clearHistory() {
  state.history = [];
  saveHistory();
  renderHistory();
}

async function sendFeedback(verdict) {
  if (!state.lastQuery) return;
  setBusy(els.feedbackHelpful, true);
  setBusy(els.feedbackNotHelpful, true);
  const citations = pickCitations(state.lastResult);
  const first = citations[0];
  const pageId = first && typeof first === 'object'
    ? String(first.page_id || first.id || '')
    : '';
  const body = { type: 'feedback', text: state.lastQuery, verdict };
  const actor = currentActor();
  if (actor) body.actor = actor;
  if (pageId) body.page_id = pageId;
  try {
    await requestJson(API.interactions, { method: 'POST', body: JSON.stringify(body) });
    setStatus(
      els.feedbackStatus,
      verdict === 'helpful' ? '谢谢反馈，已经记下来了。' : '谢谢反馈，我们把这个缺口记进待补清单。',
      'success',
    );
  } catch (error) {
    setStatus(els.feedbackStatus, `反馈没有提交成功：${error.message}`, 'error');
    setBusy(els.feedbackHelpful, false);
    setBusy(els.feedbackNotHelpful, false);
  }
}

/* ------------------------------ 资料补充请求 ------------------------------ */

function openSupplement() {
  if (!els.supplementCard) return;
  els.supplementCard.hidden = false;
  if (els.supplementForm) els.supplementForm.hidden = false;
  if (els.requestStatus) setStatus(els.requestStatus, '', null);
  if (els.requestTitle) {
    els.requestTitle.removeAttribute('aria-invalid');
    els.requestTitle.value = '';
  }
  if (els.requestDescription) els.requestDescription.value = '';
  if (state.currentRequestId && els.uploadPanel) els.uploadPanel.hidden = false;
  reveal(els.supplementCard, els.requestTitle);
}

function closeSupplement() {
  if (els.supplementCard) els.supplementCard.hidden = true;
  if (els.requestStatus) setStatus(els.requestStatus, '', null);
  if (els.supplementButton) els.supplementButton.focus();
}

async function submitRequest(event) {
  if (event) event.preventDefault();
  const title = els.requestTitle ? els.requestTitle.value.trim() : '';
  if (!title) {
    setStatus(els.requestStatus, '资料标题是必填的，写清楚缺的是哪份资料。', 'error');
    if (els.requestTitle) {
      els.requestTitle.setAttribute('aria-invalid', 'true');
      els.requestTitle.focus();
    }
    return;
  }
  if (els.requestTitle) els.requestTitle.removeAttribute('aria-invalid');

  const description = els.requestDescription ? els.requestDescription.value.trim() : '';
  const body = { title };
  if (description) body.description = description;

  const result = state.lastResult;
  const gapId = result && typeof result === 'object'
    ? result.gap_id || (result.gap && result.gap.gap_id) || ''
    : '';
  if (typeof gapId === 'string' && gapId.trim()) body.gap_id = gapId.trim();
  if (state.lastQuery) body.query = state.lastQuery;
  const citations = pickCitations(result);
  const firstCitation = citations[0];
  const pageId = firstCitation && typeof firstCitation === 'object'
    ? String(firstCitation.page_id || firstCitation.id || '')
    : '';
  if (pageId) body.page_id = pageId;
  if (state.identity && roleOf(state.identity) === 'system') body.delegated = true;

  setBusy(els.requestSubmit, true);
  setStatus(els.requestStatus, '正在提交补充请求…', 'loading');
  try {
    const data = await requestJson(API.materialRequests, { method: 'POST', body: JSON.stringify(body) });
    const created = data && typeof data === 'object' && data.request && typeof data.request === 'object'
      ? data.request
      : (data && typeof data === 'object' ? data : {});
    const requestId = String(created.id || created.request_id || '').trim();
    if (!requestId) throw new Error('服务端没有返回请求号，请稍后再提交一次');

    state.currentRequestId = requestId;
    if (els.requestIdValue) els.requestIdValue.textContent = requestId;
    if (els.uploadPanel) els.uploadPanel.hidden = false;
    if (els.uploadChecks) els.uploadChecks.replaceChildren();
    if (els.fileInput) els.fileInput.value = '';
    setStatus(els.uploadStatus, '', null);

    const stateLabel = STATE_LABELS[String(created.state || 'requested')] || STATE_LABELS.requested;
    setStatus(els.requestStatus, `补充请求已提交，请求号 ${requestId}（${stateLabel}）。可以在下面上传文件。`, 'success');
    if (els.fileInput) els.fileInput.focus();
    loadRequests();
  } catch (error) {
    setStatus(els.requestStatus, `补充请求没有提交成功：${error.message}`, 'error');
  } finally {
    setBusy(els.requestSubmit, false);
  }
}

/* -------------------------------- 文件上传 -------------------------------- */

function extensionOf(filename) {
  if (typeof filename !== 'string') return '';
  const dot = filename.lastIndexOf('.');
  if (dot < 0 || dot === filename.length - 1) return '';
  return filename.slice(dot + 1).toLowerCase();
}

function validateFile(file) {
  if (!file) return '还没有选择文件，先选择一个资料文件。';
  const extension = extensionOf(file.name);
  const allowed = ALLOWED_EXTENSIONS.map((item) => `.${item}`).join(' / ');
  if (!ALLOWED_EXTENSIONS.includes(extension)) {
    return `只支持 ${allowed} 这些格式，当前文件是 ${extension ? `.${extension}` : '未知格式'}。`;
  }
  if (typeof file.size === 'number' && file.size > MAX_FILE_SIZE_BYTES) {
    return `文件大小超过 ${MAX_FILE_SIZE_LABEL} 上限（当前 ${formatBytes(file.size)}），请压缩或拆分后再上传。`;
  }
  if (typeof file.size === 'number' && file.size <= 0) {
    return '这个文件是空的，请选择有内容的文件。';
  }
  return null;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('文件读取失败，请重新选择文件。'));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.readAsDataURL(file);
  });
}

function checkStatusText(check) {
  if (!check || typeof check !== 'object') return '';
  if (typeof check.ok === 'boolean') return check.ok ? '通过' : '未通过';
  if (typeof check.valid === 'boolean') return check.valid ? '通过' : '未通过';
  if (typeof check.passed === 'boolean') return check.passed ? '通过' : '未通过';
  if (typeof check.status === 'string' && check.status.trim()) return check.status.trim();
  return '';
}

function renderChecks(validation) {
  if (els.uploadChecks) els.uploadChecks.replaceChildren();
  if (!validation || typeof validation !== 'object') return;

  const passed = validation.valid === true;
  const summary = document.createElement('li');
  summary.className = `check-item ${passed ? 'check-pass' : 'check-fail'}`;
  summary.textContent = passed ? '技术校验：通过' : '技术校验：需要处理';
  if (els.uploadChecks) els.uploadChecks.append(summary);

  const checks = Array.isArray(validation.checks) ? validation.checks : [];
  for (const check of checks) {
    const item = document.createElement('li');
    item.className = 'check-item';
    if (typeof check === 'string') {
      item.textContent = check;
    } else if (check && typeof check === 'object') {
      const label = check.name || check.id || check.check || check.key || '检查项';
      const statusText = checkStatusText(check);
      const message = typeof check.message === 'string' && check.message.trim()
        ? `（${check.message.trim()}）`
        : '';
      item.textContent = `${label}：${statusText || '已记录'}${message}`;
      if (checkStatusText(check) === '未通过') item.classList.add('check-fail');
    } else {
      item.textContent = String(check);
    }
    if (els.uploadChecks) els.uploadChecks.append(item);
  }
}

async function uploadFile() {
  if (state.uploading) return;
  if (!state.currentRequestId) {
    setStatus(els.uploadStatus, '请先提交补充请求，再上传文件。', 'error');
    return;
  }
  const file = els.fileInput && els.fileInput.files ? els.fileInput.files[0] : null;
  const invalid = validateFile(file);
  if (invalid) {
    setStatus(els.uploadStatus, invalid, 'error');
    renderChecks(null);
    if (els.fileInput) els.fileInput.focus();
    return;
  }

  state.uploading = true;
  setBusy(els.uploadButton, true);
  setStatus(els.uploadStatus, '正在上传文件并做技术校验…', 'loading');

  try {
    const contentBase64 = await readFileAsBase64(file);
    const body = { filename: file.name, content_base64: contentBase64 };
    if (state.identity && roleOf(state.identity) === 'system') body.delegated = true;
    const path = `${API.materialRequests}/${encodeURIComponent(state.currentRequestId)}/upload`;
    const data = await requestJson(path, { method: 'POST', body: JSON.stringify(body) });
    renderChecks(data && data.validation ? data.validation : null);
    const uploadedState = data && data.request && typeof data.request === 'object'
      ? STATE_LABELS[String(data.request.state || 'uploaded')]
      : '';
    setStatus(
      els.uploadStatus,
      uploadedState ? `文件已上传，当前状态：${uploadedState}。` : '文件已上传。',
      'success',
    );
    if (els.fileInput) els.fileInput.value = '';
    loadRequests();
  } catch (error) {
    setStatus(els.uploadStatus, `上传没有完成：${error.message}`, 'error');
  } finally {
    state.uploading = false;
    setBusy(els.uploadButton, false);
  }
}

/* ------------------------------ 补充请求列表 ------------------------------ */

function requestTimeText(request) {
  const raw = request.created_at || request.updated_at || request.at;
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleString('zh-CN', { hour12: false });
  } catch (error) {
    return '';
  }
}

function selectRequestForUpload(requestId) {
  state.currentRequestId = requestId;
  if (els.requestIdValue) els.requestIdValue.textContent = requestId;
  if (els.supplementCard) els.supplementCard.hidden = false;
  if (els.supplementForm) els.supplementForm.hidden = false;
  if (els.uploadPanel) els.uploadPanel.hidden = false;
  if (els.uploadChecks) els.uploadChecks.replaceChildren();
  setStatus(els.uploadStatus, '', null);
  reveal(els.uploadPanel, els.fileInput);
}

function renderRequests(requests) {
  if (!els.requestList) return;
  els.requestList.replaceChildren();
  if (!Array.isArray(requests) || requests.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'request-empty';
    empty.textContent = '你还没有发起过补充请求。查询时可以随手补充一份资料。';
    els.requestList.append(empty);
    return;
  }

  for (const request of requests) {
    if (!request || typeof request !== 'object') continue;
    const requestId = String(request.id || request.request_id || '').trim();
    const title = String(request.title || '未命名资料');
    const stateKey = String(request.state || request.status || 'requested').toLowerCase();
    const stateLabel = STATE_LABELS[stateKey] || '状态待确认';

    const item = document.createElement('li');
    item.className = 'request-item';

    const head = document.createElement('div');
    head.className = 'request-head';
    const titleNode = document.createElement('span');
    titleNode.className = 'request-title';
    titleNode.textContent = title;
    const chip = document.createElement('span');
    chip.className = `state-chip state-${stateKey}`;
    chip.textContent = stateLabel;
    head.append(titleNode, chip);
    item.append(head);

    const metaParts = [];
    if (requestId) metaParts.push(`请求号 ${requestId}`);
    const timeText = requestTimeText(request);
    if (timeText) metaParts.push(timeText);
    const meta = document.createElement('span');
    meta.className = 'request-meta';
    meta.textContent = metaParts.join(' · ');
    item.append(meta);

    if (requestId && (stateKey === 'requested' || stateKey === 'notified')) {
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'btn ghost sm';
      action.textContent = '上传资料';
      action.setAttribute('aria-label', `为请求 ${requestId} 上传资料`);
      action.addEventListener('click', () => selectRequestForUpload(requestId));
      item.append(action);
    }

    els.requestList.append(item);
  }
}

async function loadRequests() {
  const actor = currentActor();
  const suffix = `?view=business${actor ? `&actor=${encodeURIComponent(actor)}` : ''}`;
  setStatus(els.requestsStatus, '正在读取补充请求…', 'loading');
  try {
    const data = await requestJson(API.materialRequests + suffix);
    const requests = data && Array.isArray(data.requests)
      ? data.requests
      : (Array.isArray(data) ? data : []);
    renderRequests(requests);
    setStatus(els.requestsStatus, '', null);
  } catch (error) {
    renderRequests([]);
    setStatus(els.requestsStatus, `暂时没有取到补充请求列表：${error.message}`, 'error');
  }
}

/* ---------------------------------- 启动 ---------------------------------- */

function bindEvents() {
  if (els.queryForm) els.queryForm.addEventListener('submit', runQuery);
  if (els.supplementButton) els.supplementButton.addEventListener('click', openSupplement);
  if (els.supplementForm) els.supplementForm.addEventListener('submit', submitRequest);
  if (els.requestCancel) els.requestCancel.addEventListener('click', closeSupplement);
  if (els.uploadButton) els.uploadButton.addEventListener('click', uploadFile);
  if (els.requestsRefresh) els.requestsRefresh.addEventListener('click', loadRequests);
  if (els.identitySelect) els.identitySelect.addEventListener('change', onIdentityChange);
  if (els.feedbackHelpful) els.feedbackHelpful.addEventListener('click', () => sendFeedback('helpful'));
  if (els.feedbackNotHelpful) els.feedbackNotHelpful.addEventListener('click', () => sendFeedback('not_helpful'));
  if (els.historyClear) els.historyClear.addEventListener('click', clearHistory);
}

function init() {
  cacheElements();
  bindEvents();
  loadHistory();
  loadIdentity().then(() => loadRequests());
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
