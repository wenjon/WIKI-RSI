import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWork, workPaths, readJson } from '../src/lib/state.mjs';
import {
  RAG_CONTENT_CLASSES,
  loadRagConfig,
  saveRagConfig,
  replaceViaApi,
  manualReplace,
  replaceRemoteContent,
} from '../src/lib/rag-connector.mjs';
import { jointQuery, readJointQueries } from '../src/lib/joint-query.mjs';

function makeTempWork(prefix = 'wiki-rsi-v09-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workDir = path.join(dir, 'work');
  ensureWork(workDir, { reset: true });
  return { dir, workDir };
}

function configureRemote(workDir, patch = {}) {
  const config = loadRagConfig(workDir);
  saveRagConfig(workDir, {
    ...config,
    api: { endpoint: 'https://rag.corp.test/api', token: 'test-token', enabled: true },
    ...patch,
  });
}

function wikiPagesSnapshot(workDir) {
  const dir = workPaths(workDir).wiki;
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.md') && name !== 'log.md');
  return Object.fromEntries(files.map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
}

test('v0.9 远程 RAG 内容五类枚举正确，配置默认值可读写', () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-rag-cfg-');
  try {
    assert.deepEqual(RAG_CONTENT_CLASSES, ['page', 'faq', 'policy', 'glossary', 'attachment']);

    const defaults = loadRagConfig(workDir);
    assert.equal(defaults.version, 1);
    assert.equal(defaults.api.endpoint, null);
    assert.equal(defaults.api.enabled, false);
    assert.equal(defaults.manual_upload_dir, null);
    for (const name of RAG_CONTENT_CLASSES) {
      assert.equal(defaults.content_classes[name], true, `内容分类 ${name} 默认应允许替换`);
    }

    saveRagConfig(workDir, {
      api: { endpoint: 'https://rag.corp.test/api', token: 'token-1', enabled: true },
      content_classes: { faq: false, attachment: false },
      manual_upload_dir: 'uploads',
    });
    const saved = loadRagConfig(workDir);
    assert.equal(saved.api.endpoint, 'https://rag.corp.test/api');
    assert.equal(saved.api.token, 'token-1');
    assert.equal(saved.api.enabled, true);
    assert.equal(saved.content_classes.faq, false);
    assert.equal(saved.content_classes.attachment, false);
    assert.equal(saved.content_classes.page, true);
    assert.equal(saved.content_classes.policy, true);
    assert.equal(saved.content_classes.glossary, true);
    assert.equal(saved.manual_upload_dir, 'uploads');
    assert.ok(fs.existsSync(workPaths(workDir).ragSources));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 未配置远程接口时 replaceViaApi 返回不支持且不抛错', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-rag-api-');
  try {
    const result = await replaceViaApi(workDir, {
      contentClass: 'page',
      items: [{ title: '远程页面', url: 'https://rag.corp.test/p/1', authority: 'official' }],
    });
    assert.equal(result.supported, false);
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'api');
    assert.equal(result.fallback_reason, 'api_not_configured');
    assert.deepEqual(result.staged, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 注入连接器成功时走接口，明确不支持时降级原因清晰', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-rag-conn-');
  try {
    configureRemote(workDir);
    const items = [
      { title: '热失控处置手册', url: 'https://rag.corp.test/p/thermal', authority: 'official' },
      { title: '热失控常见问答', url: 'https://rag.corp.test/p/faq', authority: 'internal' },
    ];
    const workingConnector = {
      supports: () => true,
      replace: async ({ contentClass, items: sent }) => ({
        ok: true,
        staged: sent.map((item) => ({
          content_class: contentClass,
          title: item.title,
          url: item.url,
          doc_id: `RAG-${item.title}`,
          authority: item.authority,
        })),
      }),
      search: async () => ({ results: [] }),
    };

    const apiResult = await replaceViaApi(workDir, {
      contentClass: 'page',
      items,
      connector: workingConnector,
    });
    assert.equal(apiResult.supported, true);
    assert.equal(apiResult.ok, true);
    assert.equal(apiResult.mode, 'api');
    assert.equal(apiResult.fallback_reason, null);
    assert.equal(apiResult.staged.length, 2);
    assert.equal(apiResult.staged[0].content_class, 'page');
    assert.equal(apiResult.staged[0].url, 'https://rag.corp.test/p/thermal');

    const unsupportedConnector = { supports: () => false, replace: async () => ({ ok: true }) };
    const unsupported = await replaceViaApi(workDir, {
      contentClass: 'page',
      items,
      connector: unsupportedConnector,
    });
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.fallback_reason, 'api_unsupported');

    const brokenConnector = {
      supports: () => true,
      replace: async () => {
        throw new Error('远程接口超时');
      },
    };
    const broken = await replaceViaApi(workDir, { contentClass: 'page', items, connector: brokenConnector });
    assert.equal(broken.supported, false);
    assert.match(broken.fallback_reason, /^api_error:/);
    assert.match(broken.fallback_reason, /远程接口超时/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 手动替换走常规外部源同步：raw 出现新文档且 wiki 页面未被直接改写', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-rag-manual-');
  try {
    const p = workPaths(workDir);
    const wikiBefore = wikiPagesSnapshot(workDir);
    const rawIndexBefore = readJson(p.rawIndex, { docs: [] });
    const rawDocsBefore = fs.readdirSync(p.rawDocs).filter((name) => name.endsWith('.md'));

    const result = await manualReplace(workDir, {
      contentClass: 'policy',
      filename: 'manual-policy-upload.md',
      title: '手动上传的热管理政策',
      authority: 'official',
      content: [
        '# 热管理政策补充',
        '',
        '## 核心结论',
        '热失控报警后，整车应在 10 秒内进入热管理联动，并切断高压回路。',
        '',
        '## 证据与适用条件',
        '适用于 2026 款车型，来源为远程知识库手动导出。',
        '',
      ].join('\n'),
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'manual');
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].name, 'sync');
    assert.equal(result.steps[0].ok, true);
    assert.ok(result.staged.length >= 1);
    assert.ok(result.staged[0].doc_id);

    const rawIndexAfter = readJson(p.rawIndex, { docs: [] });
    const docsAfter = rawIndexAfter.docs ?? [];
    const newDocs = docsAfter.filter((doc) => !rawIndexBefore.docs.some((old) => old.doc_id === doc.doc_id));
    assert.ok(newDocs.length >= 1, 'raw/index.json 应出现新同步文档');
    assert.ok(newDocs.some((doc) => doc.origin?.kind === 'local' && doc.title === '手动上传的热管理政策'));
    assert.ok(newDocs.every((doc) => fs.existsSync(path.join(p.rawDocs, `${doc.doc_id}.md`))));

    const rawDocsAfter = fs.readdirSync(p.rawDocs).filter((name) => name.endsWith('.md'));
    assert.equal(rawDocsAfter.length, rawDocsBefore.length + 1, 'raw/docs 下应新增一篇文档');

    // manualReplace 只应走 raw/ 与 log.md，不得直接改写任何 wiki 页面。
    const wikiAfter = wikiPagesSnapshot(workDir);
    assert.deepEqual(wikiAfter, wikiBefore, 'wiki 页面内容不应被手动替换直接改写');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 replaceRemoteContent 先接口后手动，steps 固定包含 sync/ingest/scan', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-rag-replace-');
  try {
    // 未配置接口：降级手动上传，并记录 fallback。
    const manualResult = await replaceRemoteContent(workDir, {
      contentClass: 'faq',
      filename: 'manual-faq-upload.md',
      title: '远程知识库常见问答',
      authority: 'internal',
      content: [
        '# 热失控常见问答',
        '',
        '## 核心结论',
        '问：报警触发后多久联动热管理？答：10 秒内。',
        '',
      ].join('\n'),
    });
    assert.equal(manualResult.ok, true);
    assert.equal(manualResult.mode, 'manual');
    assert.equal(manualResult.fallback_reason, 'api_not_configured');
    assert.deepEqual(manualResult.steps.map((step) => step.name), ['sync', 'ingest', 'scan']);
    for (const step of manualResult.steps) {
      assert.equal(typeof step.ok, 'boolean', `步骤 ${step.name} 必须有 ok 字段`);
      assert.equal(typeof step.detail, 'string');
    }
    assert.equal(manualResult.steps[0].ok, true);
    assert.ok(manualResult.staged.length >= 1);

    const saved = readJson(workPaths(workDir).ragSources);
    assert.ok(Array.isArray(saved.fallbacks));
    assert.equal(saved.fallbacks.at(-1).reason, 'api_not_configured');
    const fallbackLog = path.join(path.dirname(workPaths(workDir).ragSources), 'rag-fallbacks.jsonl');
    assert.ok(fs.existsSync(fallbackLog), '降级记录应同时追加到 rag-fallbacks.jsonl');
    assert.equal(JSON.parse(fs.readFileSync(fallbackLog, 'utf8').trim().split('\n').at(-1)).reason, 'api_not_configured');

    // 配置接口并注入可用连接器：走 API 模式，仍执行入库与扫描。
    configureRemote(workDir, { content_classes: { page: true, faq: true, policy: true, glossary: true, attachment: true } });
    const connector = {
      supports: () => true,
      replace: async ({ contentClass, items }) => ({
        ok: true,
        staged: items.map((item) => ({ content_class: contentClass, ...item })),
      }),
      search: async () => ({ results: [] }),
    };
    const apiResult = await replaceRemoteContent(workDir, {
      contentClass: 'page',
      items: [{ title: '远程页面', url: 'https://rag.corp.test/p/1', authority: 'official' }],
      connector,
    });
    assert.equal(apiResult.ok, true);
    assert.equal(apiResult.mode, 'api');
    assert.equal(apiResult.fallback_reason, null);
    assert.equal(apiResult.staged.length, 1);
    assert.deepEqual(apiResult.steps.map((step) => step.name), ['sync', 'ingest', 'scan']);
    for (const step of apiResult.steps) {
      assert.equal(typeof step.ok, 'boolean');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 联合查询远程不可用时降级为纯本地并说明本次只有本库结果', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-joint-local-');
  try {
    const result = await jointQuery(workDir, '热失控预警如何触发？', { useLlm: false });
    assert.equal(result.degraded, true);
    assert.equal(result.fallback_reason, 'remote_unavailable');
    assert.equal(result.counts.remote, 0);
    assert.ok(result.counts.local >= 1);
    assert.ok(result.citations.length >= 1);
    assert.ok(result.citations.every((citation) => citation.source === 'local'));
    assert.ok(result.citations.some((citation) => citation.page_id === 'thermal-runaway-warning'));
    assert.match(result.answer, /本次只有本库结果/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 远程可用时联合引用同时包含 remote 与 local，来源标注正确', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-joint-remote-');
  try {
    configureRemote(workDir);
    const mockConnector = {
      supports: () => true,
      search: async ({ question }) => {
        assert.ok(question.includes('热失控'));
        return {
          results: [
            {
              title: '远程热失控处置手册',
              url: 'https://rag.corp.test/p/thermal-response',
              doc_id: 'RAG-thermal-response',
              snippet: '远程知识库：热失控报警后 10 秒内未回落需升级为二级并切断高压。',
              score: 0.88,
            },
            // 重复链接：引用去重后不应重复出现。
            {
              title: '远程热失控处置手册（重复）',
              url: 'https://rag.corp.test/p/thermal-response',
              doc_id: 'RAG-thermal-response',
              snippet: '重复内容',
              score: 0.5,
            },
            {
              title: '远程热管理问答',
              url: 'https://rag.corp.test/p/thermal-faq',
              doc_id: 'RAG-thermal-faq',
              snippet: '远程知识库：热管理水温需保持在 20℃ 至 45℃。',
              score: 0.7,
            },
          ],
        };
      },
    };

    const result = await jointQuery(workDir, '热失控预警如何触发？', { useLlm: false, remoteConnector: mockConnector });
    assert.equal(result.degraded, false);
    assert.equal(result.fallback_reason, null);
    assert.ok(result.counts.remote >= 1);
    assert.ok(result.counts.local >= 1);
    assert.ok(result.citations.some((citation) => citation.source === 'remote' && citation.url === 'https://rag.corp.test/p/thermal-response'));
    assert.ok(result.citations.some((citation) => citation.source === 'local' && citation.page_id === 'thermal-runaway-warning'));
    assert.ok(result.citations.length <= 8);

    const remoteUrls = result.citations.filter((citation) => citation.source === 'remote').map((citation) => citation.url);
    assert.equal(new Set(remoteUrls).size, remoteUrls.length, '远程引用应按链接去重');
    for (const citation of result.citations) {
      if (citation.source === 'local') {
        assert.ok(citation.page_id, '本地引用必须带 page_id');
        assert.equal(citation.url, null);
      } else {
        assert.ok(citation.url || citation.doc_id, '远程引用必须带 url 或 doc_id');
      }
    }
    assert.ok(!result.answer.includes('本次只有本库结果'));
    assert.match(result.answer, /远程知识库补充/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.9 联合查询日志已脱敏：不含原始问题文本，含问题哈希与计数', async () => {
  const { dir, workDir } = makeTempWork('wiki-rsi-joint-log-');
  try {
    const question = '机密问题ABC123：热失控预警如何触发？';
    await jointQuery(workDir, question, { useLlm: false });

    const logFile = workPaths(workDir).jointQueries;
    assert.ok(fs.existsSync(logFile));
    const logText = fs.readFileSync(logFile, 'utf8');
    const expectedHash = crypto.createHash('sha256').update(question, 'utf8').digest('hex');
    assert.ok(!logText.includes(question), '日志不得包含原始问题文本');
    assert.ok(!logText.includes('机密问题ABC123'), '日志不得包含问题中的敏感片段');
    assert.ok(logText.includes(expectedHash), '日志必须包含问题哈希');
    assert.ok(logText.includes('question_hash'));

    const entries = readJointQueries(workDir);
    assert.equal(entries.length, 1);
    const entry = entries[0];
    assert.equal(entry.question_hash, expectedHash);
    assert.equal(entry.question_length, question.length);
    assert.equal(entry.degraded, true);
    assert.equal(entry.fallback_reason, 'remote_unavailable');
    assert.equal(entry.counts.remote, 0);
    assert.ok(entry.counts.local >= 1);
    assert.ok(entry.citation_sources.every((source) => source === 'local' || source === 'remote'));
    assert.ok(!('question' in entry), '日志条目不得包含 question 字段');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
