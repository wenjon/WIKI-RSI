import fs from 'node:fs';
import path from 'node:path';
import { workPaths } from './state.mjs';
import { readJson } from './state.mjs';

const AUTHORITY_WEIGHT = { official: 1.0, internal: 0.8, draft: 0.6 };

export function authorityWeight(authority) {
  return AUTHORITY_WEIGHT[authority] ?? 0.8;
}

export function loadGlossary(workDir) {
  const p = workPaths(workDir);
  const glossary = readJson(p.glossary, { entities: [] });
  const index = readJson(p.rawIndex, { docs: [] });
  const docs = new Map(index.docs.map((d) => [d.doc_id, d]));
  const entities = new Map(glossary.entities.map((e) => [e.id, e]));

  const rawTexts = new Map();
  for (const doc of index.docs) {
    const file = path.join(workDir, doc.path);
    rawTexts.set(doc.doc_id, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  }

  return {
    glossary,
    index,
    docs,
    entities,
    rawTexts,
    getDoc: (docId) => docs.get(docId) ?? null,
    getEntity: (id) => entities.get(id) ?? null,
    getVersion(docId, version) {
      const doc = docs.get(docId);
      if (!doc) return null;
      return doc.versions.find((v) => v.version === version) ?? null;
    },
    latestVersion(docId) {
      const doc = docs.get(docId);
      if (!doc || !doc.versions.length) return null;
      return [...doc.versions].sort((a, b) => String(b.effective).localeCompare(String(a.effective)))[0];
    },
    listedMentions() {
      const map = new Map();
      for (const doc of index.docs) {
        for (const mention of doc.mentions ?? []) {
          if (!map.has(mention)) map.set(mention, []);
          map.get(mention).push(doc.doc_id);
        }
      }
      return map;
    },
  };
}
