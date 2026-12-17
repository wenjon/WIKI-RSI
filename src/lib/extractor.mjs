import { tokenize, uniqueTokens } from './tokenize.mjs';
import { normalizeValue } from './claims.mjs';

function normText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function valueToText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function buildLines(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  let heading = '';
  return lines.map((text, index) => {
    const hm = text.match(/^\s{0,3}#{1,6}\s+(.*)$/);
    if (hm) heading = hm[1].trim();
    return { text, line: index + 1, heading };
  });
}

function makeLocator(line) {
  return `${line.heading || '正文'}#L${line.line}`;
}

function containsNormalized(haystack, needle) {
  if (!needle) return false;
  if (/^\d+(?:\.\d+)?$/.test(needle)) {
    const re = new RegExp(`(^|[^0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^0-9]|$)`);
    return re.test(haystack);
  }
  return haystack.includes(needle);
}

export function locateEvidence(lines, value) {
  const valueText = valueToText(value);
  const nv = normText(valueText);
  if (!nv) return null;
  for (const line of lines) {
    if (!line.text.trim()) continue;
    if (containsNormalized(normText(line.text), nv)) {
      return { quote: line.text.trim(), locator: makeLocator(line), line: line.line, match: 'exact' };
    }
  }
  const valueTokens = uniqueTokens(valueText);
  if (valueTokens.length) {
    let best = null;
    for (const line of lines) {
      if (!line.text.trim() || /^\s{0,3}#{1,6}\s+/.test(line.text)) continue;
      const lineTokens = new Set(tokenize(line.text));
      const hit = valueTokens.filter((t) => lineTokens.has(t)).length;
      const ratio = hit / valueTokens.length;
      if (ratio >= 0.5 && (!best || ratio > best.ratio)) best = { line, ratio };
    }
    if (best) {
      return {
        quote: best.line.text.trim(),
        locator: makeLocator(best.line),
        line: best.line.line,
        match: 'tokens',
      };
    }
  }
  return null;
}

export function createRuleExtractor() {
  return {
    name: 'rule',
    mode: 'rule',
    available: true,
    requires_network: false,
    extract({ doc = {}, version = {}, rawText = '', entities = [] } = {}) {
      const lines = buildLines(rawText);
      const warnings = [];
      const claims = [];
      const attributes = Array.isArray(doc.attributes) ? doc.attributes : [];

      if (attributes.length) {
        for (const attr of attributes) {
          if (!attr || !attr.entity || !attr.key) {
            warnings.push('跳过缺少 entity/key 的属性声明');
            continue;
          }
          const ev = locateEvidence(lines, attr.value);
          if (ev) {
            claims.push({
              entity: String(attr.entity).trim(),
              key: String(attr.key).trim(),
              value: attr.value,
              scope: String(attr.scope ?? 'all').trim() || 'all',
              evidence: ev,
            });
          } else {
            claims.push({
              entity: String(attr.entity).trim(),
              key: String(attr.key).trim(),
              value: attr.value,
              scope: String(attr.scope ?? 'all').trim() || 'all',
              evidence: { quote: '', locator: '', line: null, match: 'none' },
            });
            warnings.push(`属性 ${attr.entity}.${attr.key} 未在原文定位到证据行`);
          }
        }
        return { claims, warnings };
      }

      const mentions = Array.isArray(doc.mentions) ? doc.mentions : [];
      if (mentions.length === 1) {
        const entityId = mentions[0];
        let parsed = 0;
        for (const line of lines) {
          const trimmed = line.text.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const m = trimmed.match(/^(?:[-*]\s+)?([^:：]{1,40})[:：]\s*(.+)$/);
          if (!m) continue;
          const key = m[1].trim();
          if (/^(生效日期|更新日期|发布日期|日期|时间)$/.test(key)) continue;
          const value = m[2].trim();
          if (!key || !value) continue;
          claims.push({
            entity: entityId,
            key,
            value,
            scope: 'all',
            evidence: { quote: trimmed, locator: makeLocator(line), line: line.line, match: 'exact' },
          });
          parsed++;
        }
        if (!parsed) warnings.push('文档无 attributes 且未解析到 key: value 行');
      } else if (mentions.length > 1) {
        warnings.push('文档无 attributes 且提及多个实体，规则适配器无法确定属性归属');
      } else {
        warnings.push('文档无 attributes 且未声明实体，未抽取任何 Claim');
      }
      return { claims, warnings };
    },
  };
}

export function createLlmExtractor({ env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  const apiKey = env.OPENAI_API_KEY;
  const baseUrl = String(env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = env.WIKI_LLM_MODEL || 'gpt-4o-mini';
  const configured = Boolean(apiKey) && typeof fetchImpl === 'function';

  return {
    name: 'llm',
    mode: 'llm',
    available: configured,
    unavailableReason: configured ? null : 'LLM 适配器不可用：缺少 OPENAI_API_KEY 或 fetch 实现',
    async extract({ doc = {}, version = {}, rawText = '', entities = [] } = {}) {
      if (!configured) throw new Error('LLM 适配器不可用：缺少 OPENAI_API_KEY 或 fetch 实现');
      const entityList = entities
        .map((e) => `${e.id}（${e.title ?? e.id}${e.surface_forms?.length ? `；别名：${e.surface_forms.join('、')}` : ''}）`)
        .join('\n');
      const body = {
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: '你是知识抽取器。只输出 JSON 对象：{"claims":[{"entity":"","key":"","value":"","scope":"all","quote":"","locator":""}]}。entity 必须来自给定实体列表；quote 必须是原文中逐字出现的子串；无法确定时省略该条。不要输出解释。',
          },
          {
            role: 'user',
            content: `文档：${doc.title ?? ''}（${doc.doc_id ?? ''}@${version.version ?? ''}）\n\n实体列表：\n${entityList}\n\n原文：\n${String(rawText).slice(0, 12000)}`,
          },
        ],
      };
      const res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res || !res.ok) {
        throw new Error(`LLM 请求失败: HTTP ${res?.status ?? 'unknown'}`);
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('LLM 返回为空或格式错误');
      }
      let parsed;
      const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        throw new Error('LLM 返回不是合法 JSON');
      }
      const rawClaims = Array.isArray(parsed?.claims) ? parsed.claims : [];
      const claims = rawClaims.map((item) => ({
        entity: String(item?.entity ?? '').trim(),
        key: String(item?.key ?? '').trim(),
        value: item?.value,
        scope: String(item?.scope ?? 'all').trim() || 'all',
        evidence: {
          quote: String(item?.quote ?? '').trim(),
          locator: String(item?.locator ?? 'llm').trim() || 'llm',
          line: null,
          match: 'llm',
        },
      })).filter((item) => item.entity && item.key
        && item.value !== null && item.value !== undefined
        && !(typeof item.value === 'string' && !item.value.trim()));

      return { claims, warnings: rawClaims.length !== claims.length ? ['丢弃了缺少 entity/key/value 的 LLM 条目'] : [] };
    },
  };
}

export function createExtractor(mode, options = {}) {
  const env = options.env ?? process.env;
  const resolved = String(mode ?? options.mode ?? env.WIKI_EXTRACTOR ?? 'rule').toLowerCase();
  if (resolved === 'rule') return createRuleExtractor();
  if (resolved === 'llm') return createLlmExtractor({ env, ...options });
  throw new Error(`未知抽取器: ${resolved}（支持 rule / llm）`);
}
