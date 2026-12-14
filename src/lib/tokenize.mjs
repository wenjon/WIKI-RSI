const CN_STOP_BIGRAMS = new Set([
  '怎么', '什么', '如何', '哪些', '多少', '是否', '可以', '需要', '请问', '一下',
  '我们', '你们', '他们', '这个', '那个', '因为', '所以', '但是', '如果', '还是',
  '以及', '或者', '一个', '进行', '按照', '有关', '没有', '不是', '就是', '可能',
  '应该', '时候', '一些', '这些', '那些', '问题', '方法', '情况', '方式', '的话',
]);

const EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'how', 'what', 'when', 'why', 'does', 'do', 'is', 'are',
  'of', 'to', 'in', 'on', 'a', 'an', 'it', 'its', 'this', 'that', 'can', 'should', 'must',
]);

/** 归一化：NFKC + 小写 + 去掉所有空白。用于别名/链接匹配。 */
export function normalizeKey(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '').trim();
}

/** 中文按二元字组，英文/数字按词切分；去掉高频停用二元组。 */
export function tokenize(text) {
  const normalized = String(text ?? '').normalize('NFKC').toLowerCase();
  const tokens = [];
  const re = /([\u3400-\u4dbf\u4e00-\u9fff]+)|([a-z0-9]+(?:\.[a-z0-9]+)*)/g;
  let m;
  while ((m = re.exec(normalized)) !== null) {
    const cjk = m[1];
    const latin = m[2];
    if (cjk) {
      if (cjk.length === 1) {
        tokens.push(cjk);
      } else {
        for (let i = 0; i < cjk.length - 1; i++) {
          const bigram = cjk.slice(i, i + 2);
          if (!CN_STOP_BIGRAMS.has(bigram)) tokens.push(bigram);
        }
      }
    } else if (latin) {
      if (latin.length >= 2 && !EN_STOP.has(latin)) tokens.push(latin);
    }
  }
  return tokens;
}

export function uniqueTokens(text) {
  return [...new Set(tokenize(text))];
}

export function tokenSet(text) {
  return new Set(tokenize(text));
}

/** 供证据覆盖率使用：字符串 token 覆盖率（按 IDF 加权由调用方完成）。 */
export function overlapRatio(aTokens, bTokens) {
  const b = bTokens instanceof Set ? bTokens : new Set(bTokens);
  if (!aTokens.length) return 0;
  let hit = 0;
  for (const t of aTokens) if (b.has(t)) hit++;
  return hit / aTokens.length;
}
