import { tokenize, uniqueTokens } from './tokenize.mjs';

const K1 = 1.2;
const B = 0.75;

/**
 * 字段加权 BM25：通过重复 token 实现权重（标题 3、别名 3、标签 2、摘要 2、正文 1）。
 * 语料规模很小，倒排索引保持简单、可解释。
 */
export class Bm25Index {
  constructor() {
    this.docs = new Map();
    this.df = new Map();
    this.N = 0;
    this.avgdl = 0;
    this.fieldTokens = new Map();
  }

  addDoc(id, { title = '', aliases = [], tags = [], summary = '', body = '' }) {
    const weighted = [];
    for (let i = 0; i < 3; i++) weighted.push(...tokenize(title));
    for (const alias of aliases) for (let i = 0; i < 3; i++) weighted.push(...tokenize(alias));
    for (let i = 0; i < 2; i++) weighted.push(...tokenize(tags.join(' ')));
    for (let i = 0; i < 2; i++) weighted.push(...tokenize(summary));
    weighted.push(...tokenize(body));

    const tf = new Map();
    for (const term of weighted) tf.set(term, (tf.get(term) ?? 0) + 1);
    this.docs.set(id, { id, tf, dl: weighted.length });
    this.fieldTokens.set(id, {
      title: uniqueTokens(title),
      aliases: aliases.flatMap((a) => uniqueTokens(a)),
      tags: uniqueTokens(tags.join(' ')),
      summary: uniqueTokens(summary),
      body: uniqueTokens(body),
    });
    return this;
  }

  finalize() {
    this.N = this.docs.size;
    let total = 0;
    for (const doc of this.docs.values()) {
      total += doc.dl;
      for (const term of doc.tf.keys()) this.df.set(term, (this.df.get(term) ?? 0) + 1);
    }
    this.avgdl = this.N ? total / this.N : 0;
    return this;
  }

  idf(term) {
    const df = this.df.get(term) ?? 0;
    return Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
  }

  /** 每个文档的“全部字段 token 集合”，用于证据覆盖率。 */
  tokensOf(id) {
    const fields = this.fieldTokens.get(id);
    if (!fields) return new Set();
    return new Set([...fields.title, ...fields.aliases, ...fields.tags, ...fields.summary, ...fields.body]);
  }

  score(queryTokens, docId) {
    const doc = this.docs.get(docId);
    if (!doc) return 0;
    let score = 0;
    for (const term of queryTokens) {
      const f = doc.tf.get(term) ?? 0;
      if (!f) continue;
      const idf = this.idf(term);
      score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + B * (doc.dl / (this.avgdl || 1)))));
    }
    return score;
  }

  /**
   * @returns {{id:string, score:number}[]}
   */
  search(queryTokens, k = 8) {
    const results = [];
    for (const id of this.docs.keys()) {
      const score = this.score(queryTokens, id);
      if (score > 0) results.push({ id, score });
    }
    results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return results.slice(0, k);
  }
}
