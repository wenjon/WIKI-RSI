import fs from 'node:fs';
import path from 'node:path';

/**
 * 极简 YAML 子集解析：只支持本项目的页面 frontmatter 形状。
 * 支持：标量（字符串/数字/布尔/null/日期字符串）、单双引号、行内数组 [a, b]、
 * 行内映射 {k: v}、块状列表、列表内的映射项。
 * 不支持：多行标量、锚点、标签、复杂嵌套。写回使用 serializePage 的规范格式。
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt][\d:.]+Z?)?$/;

function stripComment(line) {
  return line;
}

function leadingSpaces(line) {
  return line.length - line.trimStart().length;
}

function isEmpty(line) {
  return !line.trim() || line.trim().startsWith('#');
}

/** 在引号外找第一个冒号，返回 [key, rest]；找不到返回 null。 */
function splitKeyValue(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble) {
      const key = text.slice(0, i).trim();
      if (!key) return null;
      return [unquote(key), text.slice(i + 1).trim()];
    }
  }
  return null;
}

function unquote(s) {
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    return JSON.parse(s);
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseScalar(raw) {
  const t = raw.trim();
  if (t === '') return null;
  if (t[0] === '"' || t[0] === "'") return unquote(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (DATE_RE.test(t)) return t;
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d+\.\d+$/.test(t)) return Number(t);
  return t;
}

/** 解析行内流式值（[..] 或 {..}）。 */
function parseFlowValue(text, pos = 0) {
  let i = pos;
  const ws = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const parse = () => {
    ws();
    const ch = text[i];
    if (ch === '[') {
      i++;
      const arr = [];
      ws();
      if (text[i] === ']') {
        i++;
        return arr;
      }
      while (i < text.length) {
        arr.push(parse());
        ws();
        if (text[i] === ',') {
          i++;
          ws();
          continue;
        }
        if (text[i] === ']') {
          i++;
          return arr;
        }
        throw new Error(`flow array 语法错误，偏移 ${i}: ${text}`);
      }
      throw new Error('flow array 未闭合');
    }
    if (ch === '{') {
      i++;
      const obj = {};
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      while (i < text.length) {
        ws();
        let key;
        if (text[i] === '"' || text[i] === "'") {
          const q = text[i];
          let j = i + 1;
          while (j < text.length) {
            if (text[j] === '\\' && q === '"') {
              j += 2;
              continue;
            }
            if (text[j] === q) break;
            j++;
          }
          key = unquote(text.slice(i, j + 1));
          i = j + 1;
        } else {
          let j = i;
          while (j < text.length && text[j] !== ':') j++;
          key = text.slice(i, j).trim();
          i = j;
        }
        ws();
        if (text[i] !== ':') throw new Error(`flow map 缺少冒号: ${text}`);
        i++;
        obj[key] = parse();
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return obj;
        }
        throw new Error(`flow map 语法错误，偏移 ${i}: ${text}`);
      }
      throw new Error('flow map 未闭合');
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\' && q === '"') {
          j += 2;
          continue;
        }
        if (text[j] === q) break;
        j++;
      }
      const val = unquote(text.slice(i, j + 1));
      i = j + 1;
      return val;
    }
    // 普通 scalar：读到 , ] } 或结尾
    let j = i;
    while (j < text.length && !/[,\]}]/.test(text[j])) j++;
    const raw = text.slice(i, j).trim();
    i = j;
    return parseScalar(raw);
  };
  return parse();
}

function parseValueText(text) {
  const t = text.trim();
  if (t.startsWith('[') || t.startsWith('{')) return parseFlowValue(t, 0);
  return parseScalar(t);
}

function nextNonEmpty(lines, idx) {
  while (idx < lines.length && isEmpty(lines[idx])) idx++;
  return idx;
}

function parseBlock(lines, idx, indent) {
  idx = nextNonEmpty(lines, idx);
  if (idx >= lines.length) return [null, idx];
  const line = lines[idx];
  const ind = leadingSpaces(line);
  if (ind < indent) return [null, idx];
  const trimmed = line.trimStart();
  if (trimmed.startsWith('- ')) return parseList(lines, idx, ind);
  return parseMap(lines, idx, ind);
}

function parseList(lines, idx, indent) {
  const arr = [];
  while (idx < lines.length) {
    idx = nextNonEmpty(lines, idx);
    if (idx >= lines.length) break;
    const line = lines[idx];
    const ind = leadingSpaces(line);
    const trimmed = line.trimStart();
    if (ind !== indent || !trimmed.startsWith('- ')) break;
    let content = trimmed.slice(2).trim();
    idx++;
    if (content === '') {
      const [child, next] = parseBlock(lines, idx, indent + 1);
      arr.push(child);
      idx = next;
      continue;
    }
    const kv = splitKeyValue(content);
    if (kv) {
      const item = {};
      const [key, rest] = kv;
      if (rest === '') {
        const [child, next] = parseBlock(lines, idx, indent + 1);
        item[key] = child;
        idx = next;
      } else {
        item[key] = parseValueText(rest);
      }
      // 列表项映射的后续键（缩进大于当前列表缩进）
      while (idx < lines.length) {
        idx = nextNonEmpty(lines, idx);
        if (idx >= lines.length) break;
        const l2 = lines[idx];
        const ind2 = leadingSpaces(l2);
        if (ind2 <= indent || l2.trimStart().startsWith('- ')) break;
        const [k2, v2] = splitKeyValue(l2.trim());
        if (!k2) throw new Error(`无法解析列表项键值: ${l2}`);
        idx++;
        if (v2 === '') {
          const [child, next] = parseBlock(lines, idx, ind2 + 1);
          item[k2] = child;
          idx = next;
        } else {
          item[k2] = parseValueText(v2);
        }
      }
      arr.push(item);
    } else {
      arr.push(parseValueText(content));
    }
  }
  return [arr, idx];
}

function parseMap(lines, idx, indent) {
  const obj = {};
  while (idx < lines.length) {
    idx = nextNonEmpty(lines, idx);
    if (idx >= lines.length) break;
    const line = lines[idx];
    const ind = leadingSpaces(line);
    const trimmed = line.trimStart();
    if (ind !== indent || trimmed.startsWith('- ')) break;
    const kv = splitKeyValue(trimmed);
    if (!kv) throw new Error(`无法解析 frontmatter 行: ${line}`);
    const [key, rest] = kv;
    idx++;
    if (rest === '') {
      const [child, next] = parseBlock(lines, idx, ind + 1);
      obj[key] = child;
      idx = next;
    } else {
      obj[key] = parseValueText(rest);
    }
  }
  return [obj, idx];
}

export function parseYaml(src) {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let idx = nextNonEmpty(lines, 0);
  if (idx >= lines.length) return {};
  const indent = leadingSpaces(lines[idx]);
  const [value, next] = parseBlock(lines, idx, indent);
  idx = nextNonEmpty(lines, next);
  if (idx < lines.length) {
    throw new Error(`frontmatter 存在无法解析的剩余内容: ${lines[idx]}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('frontmatter 顶层必须是映射');
  }
  return value;
}

export function parseFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '');
  const m = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new Error('缺少 --- frontmatter 分隔符');
  return { data: parseYaml(m[1]), body: m[2] };
}

const KEY_ORDER = [
  'id', 'title', 'type', 'aliases', 'tags', 'status', 'confidence', 'doc_version',
  'valid_from', 'valid_to', 'updated_at', 'protected', 'sources', 'attributes', 'conflicts',
];

function needsQuote(s) {
  if (s === '') return true;
  if (/^\s|\s$/.test(s)) return true;
  if (/^[\[\]{}#&*!|>'"%@`-]/.test(s)) return true;
  if (/:|#|\[|\]|\{|\}/.test(s)) return true;
  if (/^(true|false|null|~)$/i.test(s)) return true;
  if (/^-?\d+(\.\d+)?$/.test(s)) return true;
  if (s.includes('\n')) return true;
  return false;
}

function fmtScalar(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (!needsQuote(s)) return s;
  return JSON.stringify(s);
}

function fmtFlowArray(arr) {
  return `[${arr.map(fmtScalar).join(', ')}]`;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function serializeMapBlock(obj, indent, lines) {
  const pad = ' '.repeat(indent);
  for (const [key, value] of Object.entries(obj)) {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${key}: []`);
      } else if (value.every((v) => !isPlainObject(v))) {
        lines.push(`${pad}${key}: ${fmtFlowArray(value)}`);
      } else {
        lines.push(`${pad}${key}:`);
        for (const item of value) {
          const itemKeys = Object.keys(item);
          if (itemKeys.length === 0) {
            lines.push(`${pad}  - {}`);
            continue;
          }
          lines.push(`${pad}  - ${itemKeys[0]}: ${fmtScalar(item[itemKeys[0]])}`);
          for (const k of itemKeys.slice(1)) {
            lines.push(`${pad}    ${k}: ${fmtScalar(item[k])}`);
          }
        }
      }
    } else if (isPlainObject(value)) {
      lines.push(`${pad}${key}:`);
      serializeMapBlock(value, indent + 2, lines);
    } else {
      lines.push(`${pad}${key}: ${fmtScalar(value)}`);
    }
  }
}

export function serializeFrontmatter(data, body) {
  const ordered = {};
  for (const key of KEY_ORDER) if (key in data) ordered[key] = data[key];
  for (const key of Object.keys(data)) if (!(key in ordered)) ordered[key] = data[key];
  const lines = [];
  serializeMapBlock(ordered, 0, lines);
  return `---\n${lines.join('\n')}\n---\n${body.startsWith('\n') ? body : `\n${body}`}`;
}

export function readPageFile(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const { data, body } = parseFrontmatter(text);
  return { data, body, raw: text, filePath, fileName: path.basename(filePath) };
}

export function writePageFile(filePath, page) {
  fs.writeFileSync(filePath, serializeFrontmatter(page, page.body), 'utf8');
}

export function splitSections(body) {
  const sections = [];
  const parts = body.split(/^## /m);
  if (parts[0].trim()) sections.push({ title: '(intro)', text: parts[0].trim() });
  for (const part of parts.slice(1)) {
    const nl = part.indexOf('\n');
    if (nl === -1) {
      sections.push({ title: part.trim(), text: '' });
    } else {
      sections.push({ title: part.slice(0, nl).trim(), text: part.slice(nl + 1).trim() });
    }
  }
  return sections;
}

export function getSection(body, title) {
  return splitSections(body).find((s) => s.title === title)?.text ?? '';
}
