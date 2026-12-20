import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(ROOT, 'src', 'ui');

function readFile(relativePath) {
  const absolute = path.join(ROOT, relativePath);
  if (!fs.existsSync(absolute)) return null;
  return fs.readFileSync(absolute, 'utf8');
}

const portalHtml = readFile('src/ui/portal.html');
const portalJs = readFile('src/ui/portal.js');
const portalCss = readFile('src/ui/portal.css');

const SOURCES = [
  ['src/ui/portal.html', () => portalHtml],
  ['src/ui/portal.js', () => portalJs],
  ['src/ui/portal.css', () => portalCss],
];

function requireSource(label, value) {
  assert.ok(value !== null, `缺少文件 ${label}`);
  assert.ok(value.trim().length > 0, `文件 ${label} 不应为空`);
}

test('门户三件套存在且非空：portal.html / portal.js / portal.css', () => {
  for (const [label, getValue] of SOURCES) {
    requireSource(label, getValue());
  }
  assert.ok(portalHtml.length > 2000, 'portal.html 应有实质内容');
  assert.ok(portalJs.length > 4000, 'portal.js 应有实质内容');
  assert.ok(portalCss.length > 1500, 'portal.css 应有实质内容');
});

test('portal.html 引用 portal.js 与 portal.css 两个本地文件', () => {
  requireSource('src/ui/portal.html', portalHtml);
  const tags = portalHtml.match(/<script[^>]*>|<link[^>]*>/gi) || [];
  const scriptTag = tags.find((tag) => /src=["']\/?portal\.js["']/i.test(tag));
  const linkTag = tags.find((tag) => /portal\.css/i.test(tag) && /stylesheet/i.test(tag));
  assert.ok(scriptTag, 'portal.html 应通过 script 引用 portal.js');
  assert.ok(linkTag, 'portal.html 应通过 link 引用 portal.css 且声明 stylesheet');
  assert.ok(/href=["']\/?portal\.css["']/i.test(linkTag), '样式表引用路径应为 portal.css');
});

test('portal.js 调用门户所需业务接口（身份、查询、交互记录、资料请求）', () => {
  requireSource('src/ui/portal.js', portalJs);
  for (const apiPath of ['/api/whoami', '/api/query/agent', '/api/interactions', '/api/material-requests']) {
    assert.ok(portalJs.includes(apiPath), `portal.js 应包含业务接口 ${apiPath}`);
  }
  assert.ok(portalJs.includes('llm=0'), 'portal.js 查询应带 llm=0');
  assert.ok(portalJs.includes('encodeURIComponent'), 'portal.js 查询参数应编码');
});

test('portal.js 不出现任何治理接口路径', () => {
  requireSource('src/ui/portal.js', portalJs);
  const forbidden = ['/api/review', '/api/apply', '/api/rollback', '/api/scan', '/api/rag/replace'];
  for (const apiPath of forbidden) {
    assert.ok(!portalJs.includes(apiPath), `portal.js 不应出现治理接口 ${apiPath}`);
  }
});

test('portal.html 不出现治理功能按钮文案', () => {
  requireSource('src/ui/portal.html', portalHtml);
  const forbiddenTexts = ['审核', '应用变更', '回滚', '扫描配置'];
  for (const word of forbiddenTexts) {
    assert.ok(!portalHtml.includes(word), `portal.html 不应出现治理文案「${word}」`);
  }
});

test('三个文件都不引用外部网络资源（本机地址 127.0.0.1/localhost 除外）', () => {
  const pattern = /https?:\/\/[^\s"'<>`)]+/gi;
  for (const [label, getValue] of SOURCES) {
    const value = getValue();
    if (!value) continue;
    const matches = value.match(pattern) || [];
    const external = matches.filter((url) => !url.includes('127.0.0.1') && !url.includes('localhost'));
    assert.deepEqual(external, [], `${label} 不应引用外部资源，发现：${external.join(', ')}`);
  }
  assert.ok(!portalCss.includes('@import'), 'portal.css 不应使用 @import');
});

test('portal.js 上传白名单包含 docx/md/pptx/pdf/xlsx 且声明 20MB 上限', () => {
  requireSource('src/ui/portal.js', portalJs);
  const block = portalJs.match(/const ALLOWED_EXTENSIONS\s*=\s*\[[^\]]*\]/);
  assert.ok(block, 'portal.js 应声明 ALLOWED_EXTENSIONS 常量');
  for (const extension of ['docx', 'md', 'pptx', 'pdf', 'xlsx']) {
    assert.ok(block[0].includes(`'${extension}'`), `上传白名单应包含 ${extension}`);
  }
  assert.match(portalJs, /20\s*\*\s*1024\s*\*\s*1024/, 'portal.js 应声明 20MB 对应的字节上限');
  assert.ok(portalJs.includes('20MB'), 'portal.js 应明确写出 20MB 上限');
  assert.ok(portalJs.includes('readAsDataURL'), 'portal.js 应使用 FileReader 读取文件');
  assert.ok(portalJs.includes('content_base64'), 'portal.js 应提交 content_base64 字段');
});

test('portal.js 用 textContent 安全渲染（不拼接 innerHTML）', () => {
  requireSource('src/ui/portal.js', portalJs);
  assert.ok(!portalJs.includes('.innerHTML'), 'portal.js 不应用 innerHTML 渲染服务端文本');
  assert.ok(!portalJs.includes('insertAdjacentHTML'), 'portal.js 不应用 insertAdjacentHTML');
  assert.ok(portalJs.includes('textContent'), 'portal.js 应用 textContent 渲染文本');
  assert.ok(portalJs.includes('replaceChildren'), 'portal.js 应用 replaceChildren 清空列表');
});

test('portal.js 覆盖补充请求全部状态的中文映射', () => {
  requireSource('src/ui/portal.js', portalJs);
  const mapping = [
    ['requested', '已发起'],
    ['notified', '已通知'],
    ['uploaded', '已上传'],
    ['validating', '校验中'],
    ['linked', '已关联'],
    ['closed', '已关闭'],
    ['cancelled', '已取消'],
  ];
  for (const [key, label] of mapping) {
    assert.ok(
      portalJs.includes(`${key}: '${label}'`),
      `状态 ${key} 应映射为「${label}」`,
    );
  }
});

test('portal.js 系统用户发起补充请求与上传时自动带 delegated 标记', () => {
  requireSource('src/ui/portal.js', portalJs);
  const delegatedCount = (portalJs.match(/body\.delegated\s*=\s*true/g) || []).length;
  assert.ok(delegatedCount >= 2, '创建请求与上传文件两处都应支持 delegated:true');
  assert.ok(portalJs.includes("roleOf(state.identity) === 'system'"), '应按系统角色判断是否代传');
});

test('portal.html 具备可访问性语义：label、aria-live、状态区与上传参数', () => {
  requireSource('src/ui/portal.html', portalHtml);
  assert.match(portalHtml, /<label[^>]+for=["']question-input["']/i, '问题输入框应有 label');
  assert.match(portalHtml, /<label[^>]+for=["']request-title["']/i, '资料标题应有 label');
  assert.match(portalHtml, /<label[^>]+for=["']file-input["']/i, '文件选择应有 label');
  assert.ok(/aria-live=["']polite["']/i.test(portalHtml), '应有 aria-live 状态区');
  assert.ok(portalHtml.includes('role="status"') || portalHtml.includes("role='status'"), '状态区应有 role="status"');
  assert.ok(portalHtml.includes('accept=".docx,.md,.pptx,.pdf,.xlsx"'), '文件控件应限制允许的扩展名');
  assert.ok(portalHtml.includes('aria-describedby'), '输入控件应有 aria-describedby 说明');
  assert.ok(portalHtml.includes('20MB'), '页面应提示 20MB 上限');
});

test('portal.css 提供响应式布局与可见键盘焦点', () => {
  requireSource('src/ui/portal.css', portalCss);
  assert.match(portalCss, /@media\s*\(max-width:\s*720px\)/, 'portal.css 应有移动端断点');
  assert.ok(portalCss.includes(':focus-visible'), 'portal.css 应有可见焦点样式');
  assert.ok(portalCss.includes('prefers-reduced-motion'), 'portal.css 应尊重减少动画偏好');
});

test('portal.html 顶部展示身份说明与门户用途说明', () => {
  requireSource('src/ui/portal.html', portalHtml);
  requireSource('src/ui/portal.js', portalJs);
  assert.ok(portalHtml.includes('当前身份'), '应展示当前身份');
  assert.ok(portalJs.includes('知识 Owner') && portalJs.includes('系统用户'), '应渲染知识 Owner / 系统用户两种角色');
  assert.ok(portalHtml.includes('这里可以查询全部知识内容；发现问题可以直接补充资料。'), '应有一句话用途说明');
  assert.ok(portalHtml.includes('补充一份'), '应提供补充资料入口');
  assert.ok(portalHtml.includes('我发起的补充请求'), '应展示我发起的补充请求列表');
});
