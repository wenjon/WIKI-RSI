import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, ensureWork, nowStamp, readJson, workPaths, writeJson } from './state.mjs';
import { loadStore } from './store.mjs';
import { loadGlossary } from './glossary.mjs';
import { loadClaims, sha256Hex } from './claims.mjs';
import { normalizeKey } from './tokenize.mjs';
import * as git from './git.mjs';

export const STRUCTURE_VERSION = 1;
export const MANAGED_BEGIN = '<!-- structure:managed:begin (managed by wiki-rsi structure v1; edits will be overwritten on rebuild) -->';
export const MANAGED_END = '<!-- structure:managed:end -->';
const COMMUNITY_EDGE_MIN_WEIGHT = 2;
const UNCLASSIFIED_DOMAIN = '未分类';
// 非结构视图的派生目录（知识包、智能成长）：结构视图校验与重建不得把它们当成多余文件或删除。
const AUX_VIEW_DIRS = new Set(['knowledge-pack', 'smartness']);

const compareText = (a, b) => {
  const x = String(a ?? '');
  const y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
};

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort(compareText).map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function sha256OfText(text) {
  return `sha256:${sha256Hex(text)}`;
}

function slugFor(text) {
  const base = normalizeKey(text)
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'domain';
}

function pageLinks(page, store) {
  const found = new Set();
  for (const match of String(page.body ?? '').matchAll(/\[\[([^\]]+)\]\]/g)) {
    const target = match[1].trim();
    if (!target) continue;
    const resolved = store.resolve(target);
    if (resolved && resolved.id !== page.id) found.add(resolved.id);
  }
  return [...found].sort(compareText);
}

function formatValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return stableStringify(value);
}

function oneLine(text, max = 140) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

function claimStates(claims) {
  const counts = { active: 0, disputed: 0, invalidated: 0, superseded: 0 };
  for (const claim of claims) {
    if (Object.hasOwn(counts, claim.state)) counts[claim.state] += 1;
  }
  return counts;
}

function aliasIndex(store, glossary) {
  const index = new Map();
  const add = (name, pageId) => {
    const key = normalizeKey(name);
    if (key && !index.has(key)) index.set(key, pageId);
  };
  for (const page of store.contentPages) {
    add(page.id, page.id);
    add(page.title, page.id);
    for (const alias of page.aliases ?? []) add(alias, page.id);
  }
  for (const entity of glossary.entities.values()) {
    const candidates = [entity.id, entity.title, ...(entity.surface_forms ?? [])];
    for (const name of candidates) {
      const key = normalizeKey(name);
      if (key && index.has(key)) continue;
      const match = store.contentPages.find((page) => (
        normalizeKey(page.id) === key
        || normalizeKey(page.title) === key
        || (page.aliases ?? []).some((alias) => normalizeKey(alias) === key)
      ));
      if (match) add(name, match.id);
    }
  }
  return index;
}

function resolveClaimPageId(claim, index) {
  return index.get(normalizeKey(claim.entity)) ?? null;
}

function buildDomains(pages, claims, index) {
  const byDomain = new Map();
  for (const page of pages) {
    const domain = page.tags?.[0] || UNCLASSIFIED_DOMAIN;
    if (!byDomain.has(domain)) byDomain.set(domain, { name: domain, pages: [] });
    byDomain.get(domain).pages.push(page);
  }
  const usedSlugs = new Set();
  const domains = [...byDomain.values()].map((entry) => {
    let slug = slugFor(entry.name);
    let candidate = slug;
    let suffix = 2;
    while (usedSlugs.has(candidate)) {
      candidate = `${slug}-${suffix}`;
      suffix += 1;
    }
    usedSlugs.add(candidate);
    slug = candidate;
    const domainPageIds = new Set(entry.pages.map((page) => page.id));
    const domainClaims = claims
      .filter((claim) => domainPageIds.has(resolveClaimPageId(claim, index)))
      .sort((a, b) => compareText(a.entity, b.entity)
        || compareText(a.key, b.key)
        || compareText(a.scope, b.scope)
        || compareText(a.state, b.state)
        || compareText(a.claim_id, b.claim_id));
    const subdomains = new Map();
    for (const page of entry.pages) {
      const sub = page.tags?.[1] || '未细分';
      if (!subdomains.has(sub)) subdomains.set(sub, []);
      subdomains.get(sub).push(page.id);
    }
    return {
      name: entry.name,
      slug,
      path: `domains/${slug}.md`,
      pages: [...entry.pages].sort((a, b) => compareText(a.id, b.id)),
      subdomains: [...subdomains.entries()]
        .sort((a, b) => compareText(a[0], b[0]))
        .map(([name, ids]) => ({ name, page_ids: [...ids].sort(compareText) })),
      claims: domainClaims,
    };
  }).sort((a, b) => compareText(a.name, b.name));
  return domains;
}

function buildCommunities(pages, threshold = COMMUNITY_EDGE_MIN_WEIGHT) {
  const ids = pages.map((page) => page.id).sort(compareText);
  const weights = new Map();
  const addWeight = (a, b, delta) => {
    if (a === b) return;
    const [x, y] = a < b ? [a, b] : [b, a];
    const key = `${x}\u0000${y}`;
    weights.set(key, (weights.get(key) ?? 0) + delta);
  };

  for (const page of pages) {
    for (const target of page.links ?? []) addWeight(page.id, target, 2);
  }
  const bySource = new Map();
  for (const page of pages) {
    for (const docId of page.source_doc_ids ?? []) {
      if (!bySource.has(docId)) bySource.set(docId, []);
      bySource.get(docId).push(page.id);
    }
  }
  for (const members of bySource.values()) {
    const sorted = [...new Set(members)].sort(compareText);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) addWeight(sorted[i], sorted[j], 1);
    }
  }

  const adjacency = new Map(ids.map((id) => [id, []]));
  const edges = [];
  for (const [key, weight] of weights.entries()) {
    if (weight < threshold) continue;
    const [a, b] = key.split('\u0000');
    adjacency.get(a).push(b);
    adjacency.get(b).push(a);
    edges.push({ a, b, weight });
  }
  edges.sort((x, y) => y.weight - x.weight || compareText(x.a, y.a) || compareText(x.b, y.b));

  const visited = new Set();
  const components = [];
  for (const start of ids) {
    if (visited.has(start)) continue;
    const queue = [start];
    visited.add(start);
    const members = [];
    while (queue.length) {
      const current = queue.shift();
      members.push(current);
      for (const next of adjacency.get(current) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
    components.push(members.sort(compareText));
  }
  components.sort((a, b) => b.length - a.length || compareText(a[0], b[0]));

  const pageById = new Map(pages.map((page) => [page.id, page]));
  const communityOf = new Map();
  const communities = components.map((memberIds, i) => {
    const id = `community-${String(i + 1).padStart(2, '0')}`;
    for (const pageId of memberIds) communityOf.set(pageId, id);
    const domainCounts = new Map();
    for (const pageId of memberIds) {
      const domain = pageById.get(pageId)?.tags?.[0] || UNCLASSIFIED_DOMAIN;
      domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
    }
    return {
      id,
      pages: memberIds,
      domains: [...domainCounts.entries()]
        .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
        .map(([name, count]) => ({ name, count })),
    };
  });
  const bridges = edges
    .filter((edge) => communityOf.get(edge.a) !== communityOf.get(edge.b))
    .map((edge) => ({ ...edge, from_community: communityOf.get(edge.a), to_community: communityOf.get(edge.b) }));
  return { communities, edges: edges.map((edge) => ({ ...edge, from_community: communityOf.get(edge.a), to_community: communityOf.get(edge.b) })), bridges };
}

export function collectStructureInputs(workDir) {
  const store = loadStore(workDir);
  const glossary = loadGlossary(workDir);
  const claimsData = loadClaims(workDir);
  const pages = store.contentPages.map((page) => ({
    id: page.id,
    title: page.title,
    type: page.type,
    status: page.status,
    tags: [...(page.tags ?? [])],
    aliases: [...(page.aliases ?? [])],
    updated_at: page.updated_at ?? null,
    valid_from: page.valid_from ?? null,
    valid_to: page.valid_to ?? null,
    protected: Boolean(page.protected),
    source_doc_ids: [...new Set((page.sources ?? []).map((source) => source.doc_id).filter(Boolean))].sort(compareText),
    sources: (page.sources ?? []).map((source) => ({
      doc_id: source.doc_id,
      version: source.version ?? null,
      status: source.status ?? null,
      effective: source.effective ?? null,
    })).sort((a, b) => compareText(a.doc_id, b.doc_id) || compareText(a.version, b.version)),
    links: pageLinks(page, store),
  })).sort((a, b) => compareText(a.id, b.id));
  const claims = [...(claimsData.claims ?? [])].sort((a, b) => compareText(a.claim_id, b.claim_id));
  const entities = [...glossary.entities.values()].map((entity) => ({
    id: entity.id,
    title: entity.title,
    type: entity.type,
    summary: entity.summary ?? '',
    surface_forms: [...(entity.surface_forms ?? [])].sort(compareText),
  })).sort((a, b) => compareText(a.id, b.id));

  const index = aliasIndex(store, glossary);
  const domains = buildDomains(pages, claims, index);
  const graph = buildCommunities(pages);

  const snapshot = {
    structure_version: STRUCTURE_VERSION,
    pages: pages.map((page) => ({
      id: page.id,
      title: page.title,
      type: page.type,
      status: page.status,
      tags: page.tags,
      aliases: page.aliases,
      updated_at: page.updated_at,
      valid_from: page.valid_from,
      valid_to: page.valid_to,
      protected: page.protected,
      source_doc_ids: page.source_doc_ids,
      links: page.links,
    })),
    claims: claims.map((claim) => ({
      claim_id: claim.claim_id,
      logical_key: claim.logical_key,
      entity: claim.entity,
      key: claim.key,
      value: claim.value,
      scope: claim.scope,
      state: claim.state,
      authority: claim.authority ?? null,
      valid_from: claim.valid_from ?? null,
      valid_to: claim.valid_to ?? null,
      sources: (claim.sources ?? []).map((source) => ({
        doc_id: source.doc_id,
        version: source.version ?? null,
        effective: source.effective ?? null,
        locator: source.locator ?? '',
        quote_hash: source.quote_hash ?? null,
      })),
      supersedes: claim.supersedes ?? null,
      superseded_by: claim.superseded_by ?? null,
      disputed_with: [...(claim.disputed_with ?? [])].sort(compareText),
      disputed_by: [...(claim.disputed_by ?? [])].sort(compareText),
    })),
    entities,
  };
  const sourceDigest = sha256OfText(stableStringify(snapshot));
  const policyId = readJson(workPaths(workDir).policyActiveFile, null)?.policy_id ?? null;
  return {
    store,
    glossary,
    claimsData,
    pages,
    claims,
    entities,
    index,
    domains,
    communities: graph.communities,
    edges: graph.edges,
    bridges: graph.bridges,
    sourceDigest,
    policyId,
  };
}

function managedPage(title, lines) {
  return [MANAGED_BEGIN, `# ${title}`, '', ...lines, '', MANAGED_END, ''].join('\n');
}

function renderOverview(inputs) {
  const states = claimStates(inputs.claims);
  const lines = [
    '本文件由 `wiki-rsi` 结构派生器根据当前页面、术语表与 Claim 账本确定性生成，不是新事实源。',
    '',
    '## 摘要',
    `- 结构版本: ${STRUCTURE_VERSION}`,
    `- 源摘要: ${inputs.sourceDigest}`,
    `- 内容页: ${inputs.pages.length}`,
    `- 领域: ${inputs.domains.length}`,
    `- 社区: ${inputs.communities.length}`,
    `- Claim 账本: 共 ${inputs.claims.length}（active ${states.active}，disputed ${states.disputed}，invalidated ${states.invalidated}，superseded ${states.superseded}）`,
    `- 术语表实体: ${inputs.entities.length}`,
    '',
    '## 结构导航',
    '- [事实综合（Claim 账本）](synthesis.md)',
    '- [页面社区聚类](communities.md)',
    '',
    '## 领域导航',
  ];
  if (!inputs.domains.length) {
    lines.push('- 暂无内容页');
  } else {
    for (const domain of inputs.domains) {
      const claimsCount = domain.claims.length;
      lines.push(`- [${domain.name}](${domain.path})：${domain.pages.length} 页，${claimsCount} 条相关 Claim`);
    }
  }
  lines.push('', '## 领域分布');
  if (!inputs.domains.length) {
    lines.push('- 暂无内容页');
  } else {
    for (const domain of inputs.domains) {
      const subdomains = domain.subdomains.map((sub) => `${sub.name}(${sub.page_ids.length})`).join('、');
      lines.push(`- ${domain.name}（${domain.pages.length}）：${subdomains}`);
    }
  }
  lines.push('', '## 受管边界');
  lines.push('- 文件内容位于 `structure:managed` 标记之间，重建时会全量覆盖。');
  lines.push('- 结构视图不会写回 `wiki/` 页面，也不改变查询评测与门禁输入。');
  return managedPage('知识库结构总览', lines);
}

function renderDomain(domain, inputs) {
  const states = claimStates(domain.claims);
  const pageById = new Map(inputs.pages.map((page) => [page.id, page]));
  const lines = [
    '本页是领域派生视图，内容来自页面标签、页面链接与 Claim 账本，不是新事实源。',
    '',
    '## 领域概览',
    `- 领域: ${domain.name}`,
    `- 页面数: ${domain.pages.length}`,
    `- 相关 Claim: ${domain.claims.length}（active ${states.active}，disputed ${states.disputed}，invalidated ${states.invalidated}，superseded ${states.superseded}）`,
    '',
    '## 子领域',
  ];
  for (const sub of domain.subdomains) {
    lines.push(`- ${sub.name}：${sub.page_ids.join('、')}`);
  }
  lines.push('', '## 页面清单');
  for (const page of domain.pages) {
    const sourceIds = page.source_doc_ids.length ? page.source_doc_ids.join('、') : '无';
    lines.push(`- \`${page.id}\` ${page.title}（类型 ${page.type}，状态 ${page.status}，来源 ${sourceIds}）`);
  }
  lines.push('', '## 页面链接');
  let linkLines = 0;
  for (const page of domain.pages) {
    if (!page.links.length) continue;
    const targets = page.links.map((id) => `\`${id}\`（${pageById.get(id)?.title ?? id}）`).join('、');
    lines.push(`- \`${page.id}\` -> ${targets}`);
    linkLines += 1;
  }
  if (!linkLines) lines.push('- 无已解析页面链接');
  lines.push('', '## 相关 Claim');
  if (!domain.claims.length) {
    lines.push('- 暂无映射到本领域页面的 Claim');
  } else {
    for (const claim of domain.claims) {
      lines.push(`- [${claim.state}] ${claim.entity}.${claim.key}${claim.scope && claim.scope !== 'all' ? `（scope ${claim.scope}）` : ''} = ${formatValue(claim.value)}（\`${claim.claim_id}\`）`);
    }
  }
  lines.push('', '## 返回导航');
  lines.push('- [结构总览](../overview.md)');
  lines.push('- [事实综合](../synthesis.md)');
  lines.push('- [页面社区聚类](../communities.md)');
  return managedPage(`领域：${domain.name}`, lines);
}

function renderCommunities(inputs) {
  const pageById = new Map(inputs.pages.map((page) => [page.id, page]));
  const lines = [
    '社区由页面链接（每条有向链接权重 2）与共享来源文档（每个共享文档权重 +1）构成无向图，仅保留权重不小于 2 的边后取连通分量。排序与分组均为确定性规则，相同输入得到相同聚类。',
    '',
    '## 聚类规则',
    `- 节点: ${inputs.pages.length} 个内容页`,
    `- 阈值: 无向边权重 >= ${COMMUNITY_EDGE_MIN_WEIGHT}`,
    `- 保留边: ${inputs.edges.length} 条`,
    `- 社区数: ${inputs.communities.length}`,
  ];
  if (inputs.bridges.length) {
    lines.push('- 跨社区边: 无（连通分量按阈值切分）');
  }
  for (const community of inputs.communities) {
    lines.push('', `## ${community.id}（${community.pages.length} 页）`);
    lines.push(`- 领域构成: ${community.domains.map((item) => `${item.name} ${item.count}`).join('；')}`);
    lines.push('- 页面:');
    for (const pageId of community.pages) {
      const page = pageById.get(pageId);
      lines.push(`  - \`${pageId}\` ${page?.title ?? pageId}（${page?.tags?.[0] ?? UNCLASSIFIED_DOMAIN} / ${page?.status ?? 'unknown'}）`);
    }
    const internalEdges = inputs.edges.filter((edge) => community.pages.includes(edge.a) && community.pages.includes(edge.b));
    if (internalEdges.length) {
      lines.push('- 社区内强边:');
      for (const edge of internalEdges.slice(0, 12)) {
        lines.push(`  - \`${edge.a}\` <-> \`${edge.b}\`（权重 ${edge.weight}）`);
      }
    }
  }
  lines.push('', '## 返回导航');
  lines.push('- [结构总览](overview.md)');
  lines.push('- [事实综合](synthesis.md)');
  return managedPage('页面社区聚类', lines);
}

function entityTitle(entity, entityById) {
  const known = entityById.get(entity);
  if (known) return `${known.title}（${entity}）`;
  return entity;
}

function renderSynthesis(inputs) {
  const states = claimStates(inputs.claims);
  const entityById = new Map(inputs.entities.map((entity) => [entity.id, entity]));
  const lines = [
    '本页是 Claim 账本的派生综合视图。事实以 `claims/claims.json` 与 `claims/decisions.jsonl` 为准，本页不新增、不修改任何事实。',
    '',
    '## 账本概览',
    `- Claim 总数: ${inputs.claims.length}`,
    `- 状态分布: active ${states.active}，disputed ${states.disputed}，invalidated ${states.invalidated}，superseded ${states.superseded}`,
    `- 账本更新时间: ${inputs.claimsData.updated_at ?? '尚未摄入'}`,
  ];
  if (!inputs.claims.length) {
    lines.push('', '## 账本为空', '当前工作区尚未摄入任何 Claim。请先运行 `npm run ingest -- --all`（离线规则抽取默认启用），再运行 `npm run structure -- build` 重建结构视图。', '', '结构视图只展示现有事实，不会凭空补全缺口。');
  } else {
    const grouped = new Map();
    for (const claim of inputs.claims) {
      const entity = String(claim.entity ?? '未命名实体');
      if (!grouped.has(entity)) grouped.set(entity, []);
      grouped.get(entity).push(claim);
    }
    const entities = [...grouped.keys()].sort((a, b) => compareText(entityTitle(a, entityById), entityTitle(b, entityById)) || compareText(a, b));
    for (const entity of entities) {
      const claims = grouped.get(entity).sort((a, b) => compareText(a.key, b.key)
        || compareText(a.scope, b.scope)
        || compareText(a.state, b.state)
        || compareText(a.claim_id, b.claim_id));
      lines.push('', `## ${entityTitle(entity, entityById)}`);
      for (const claim of claims) {
        const scope = claim.scope && claim.scope !== 'all' ? `（scope ${claim.scope}）` : '';
        lines.push(`- [${claim.state}] ${claim.key}${scope} = ${formatValue(claim.value)}（\`${claim.claim_id}\`）`);
        const sources = claim.sources ?? [];
        if (!sources.length) {
          lines.push('  - 来源: 无');
        } else {
          for (const source of sources) {
            const locator = source.locator ? ` §${source.locator}` : '';
            const quote = source.quote ? `「${oneLine(source.quote)}」` : '';
            lines.push(`  - 来源: \`${source.doc_id}\`@${source.version ?? '?'}${source.effective ? `（生效 ${source.effective}）` : ''}${locator}${quote ? ` ${quote}` : ''}`);
          }
        }
        if (claim.state === 'disputed') {
          const against = (claim.disputed_with ?? []).length ? `；冲突取值涉及 ${claim.disputed_with.join(', ')}` : '';
          lines.push(`  - 状态说明: 争议中，等待知识 Owner 裁决${against}`);
        } else if (claim.state === 'invalidated') {
          lines.push(`  - 状态说明: 已失效${claim.valid_to ? `（截至 ${claim.valid_to}）` : ''}`);
        } else if (claim.state === 'superseded') {
          lines.push(`  - 状态说明: 已被取代${claim.superseded_by ? `（由 ${claim.superseded_by} 取代）` : ''}`);
        } else if (claim.state === 'active') {
          lines.push('  - 状态说明: 生效');
        }
      }
    }
  }

  const mappedPageIds = new Set();
  for (const claim of inputs.claims) {
    const pageId = resolveClaimPageId(claim, inputs.index);
    if (pageId) mappedPageIds.add(pageId);
  }
  const unmappedEntities = [...new Set(inputs.claims
    .map((claim) => claim.entity)
    .filter((entity) => !resolveClaimPageId({ entity }, inputs.index)))]
    .sort(compareText);
  lines.push('', '## 结构缺口提示');
  if (unmappedEntities.length) {
    lines.push(`- 未映射到页面的 Claim 实体: ${unmappedEntities.join('、')}`);
  } else {
    lines.push('- Claim 实体均已映射到页面');
  }
  const pagesWithoutClaims = inputs.pages.filter((page) => !mappedPageIds.has(page.id)).map((page) => page.id).sort(compareText);
  if (pagesWithoutClaims.length) {
    lines.push(`- 尚无 Claim 覆盖的页面: ${pagesWithoutClaims.join('、')}`);
  } else {
    lines.push('- 所有页面均有 Claim 覆盖');
  }
  lines.push('', '## 返回导航');
  lines.push('- [结构总览](overview.md)');
  lines.push('- [页面社区聚类](communities.md)');
  return managedPage('事实综合（Claim 账本）', lines);
}

function planViews(inputs) {
  const viewId = `view-${sha256Hex(`${STRUCTURE_VERSION}|${inputs.sourceDigest}`).slice(0, 12)}`;
  const files = [
    { path: 'overview.md', kind: 'overview', content: renderOverview(inputs) },
    ...inputs.domains.map((domain) => ({
      path: domain.path,
      kind: 'domain',
      domain: domain.name,
      content: renderDomain(domain, inputs),
    })),
    { path: 'communities.md', kind: 'communities', content: renderCommunities(inputs) },
    { path: 'synthesis.md', kind: 'synthesis', content: renderSynthesis(inputs) },
  ].map((file) => ({
    ...file,
    sha256: sha256OfText(file.content),
  }));
  const states = claimStates(inputs.claims);
  const manifest = {
    structure_version: STRUCTURE_VERSION,
    view_id: viewId,
    source_digest: inputs.sourceDigest,
    policy_id: inputs.policyId,
    inputs: {
      pages: inputs.pages.length,
      domains: inputs.domains.length,
      communities: inputs.communities.length,
      claims: inputs.claims.length,
      claim_states: states,
      glossary_entities: inputs.entities.length,
      sources: new Set(inputs.pages.flatMap((page) => page.source_doc_ids)).size,
    },
    files: files.map(({ path: filePath, kind, domain, sha256 }) => ({
      path: filePath,
      kind,
      ...(domain ? { domain } : {}),
      sha256,
    })),
    generated_from: {
      pages: inputs.pages.map((page) => page.id).sort(compareText),
      claim_ids: inputs.claims.map((claim) => claim.claim_id).sort(compareText),
      claim_ledger_updated_at: inputs.claimsData.updated_at ?? null,
    },
  };
  return { viewId, files, manifest };
}

function listViewFiles(viewsDir, base = '', { includeAux = false } = {}) {
  if (!fs.existsSync(viewsDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(viewsDir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (!base && !includeAux && entry.isDirectory() && AUX_VIEW_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) out.push(...listViewFiles(path.join(viewsDir, entry.name), rel, { includeAux }));
    else out.push(rel);
  }
  return out.sort(compareText);
}

function safeViewPath(viewsDir, relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return null;
  const full = path.resolve(viewsDir, ...normalized.split('/'));
  const root = path.resolve(viewsDir);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) return null;
  return full;
}

function verifyManifest(workDir, manifest, viewsDir) {
  const problems = [];
  if (!manifest || !Array.isArray(manifest.files)) {
    return [{ path: 'manifest.json', reason: '清单缺少 files 列表' }];
  }
  const declared = new Set();
  for (const entry of manifest.files) {
    const rel = String(entry.path ?? '');
    const full = safeViewPath(viewsDir, rel);
    if (!full) {
      problems.push({ path: rel || '(unknown)', reason: '非法视图路径' });
      continue;
    }
    declared.add(rel.replace(/\\/g, '/'));
    if (!fs.existsSync(full)) {
      problems.push({ path: rel, reason: '文件缺失' });
      continue;
    }
    const actual = sha256OfText(fs.readFileSync(full, 'utf8'));
    if (actual !== entry.sha256) {
      problems.push({ path: rel, reason: `校验和不匹配（期望 ${entry.sha256}，实际 ${actual}）` });
    }
  }
  for (const rel of listViewFiles(viewsDir)) {
    if (rel === 'manifest.json') continue;
    if (!declared.has(rel)) problems.push({ path: rel, reason: '清单未声明的多余文件' });
  }
  return problems;
}

export function verifyStructureViews(workDir) {
  const p = workPaths(workDir);
  const manifest = readJson(p.viewsManifest, null);
  if (!manifest) {
    return {
      ok: false,
      fresh: false,
      exists: false,
      manifest: null,
      source_digest: null,
      current_source_digest: null,
      problems: [{ path: 'manifest.json', reason: '结构视图清单不存在' }],
    };
  }
  const problems = verifyManifest(workDir, manifest, p.viewsDir);
  const currentDigest = collectStructureInputs(workDir).sourceDigest;
  return {
    ok: problems.length === 0,
    fresh: manifest.source_digest === currentDigest,
    exists: true,
    manifest,
    source_digest: manifest.source_digest,
    current_source_digest: currentDigest,
    problems,
  };
}

export function getStructureStatus(workDir) {
  const p = workPaths(workDir);
  const manifest = readJson(p.viewsManifest, null);
  if (!manifest) {
    return {
      exists: false,
      structure_version: null,
      view_id: null,
      source_digest: null,
      current_source_digest: null,
      fresh: false,
      generated_at: null,
      policy_id: null,
      inputs: null,
      files: [],
      verify: { ok: false, problems: [{ path: 'manifest.json', reason: '结构视图清单不存在' }] },
    };
  }
  const verification = verifyStructureViews(workDir);
  return {
    exists: true,
    structure_version: manifest.structure_version,
    view_id: manifest.view_id,
    source_digest: manifest.source_digest,
    current_source_digest: verification.current_source_digest,
    fresh: verification.fresh,
    generated_at: manifest.generated_at ?? null,
    policy_id: manifest.policy_id ?? null,
    inputs: manifest.inputs ?? null,
    files: manifest.files ?? [],
    verify: {
      ok: verification.ok,
      problems: verification.problems,
    },
  };
}

export function readStructureView(workDir, relPath) {
  const viewsDir = workPaths(workDir).viewsDir;
  const full = safeViewPath(viewsDir, relPath);
  if (!full) throw new Error(`非法的结构视图路径: ${relPath}`);
  if (!fs.existsSync(full)) throw new Error(`结构视图文件不存在: ${relPath}`);
  return fs.readFileSync(full, 'utf8');
}

function snapshotViews(viewsDir, { includeAux = false } = {}) {
  if (!fs.existsSync(viewsDir)) return null;
  const snapshot = new Map();
  for (const rel of listViewFiles(viewsDir, '', { includeAux })) {
    snapshot.set(rel, fs.readFileSync(path.join(viewsDir, ...rel.split('/'))));
  }
  return snapshot;
}

function restoreViews(viewsDir, snapshot) {
  fs.rmSync(viewsDir, { recursive: true, force: true });
  if (!snapshot) return;
  for (const [rel, content] of snapshot.entries()) {
    const full = path.join(viewsDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

export function buildStructureViews(workDir, { reviewer = 'structure-cli', now = null } = {}) {
  ensureWork(workDir, { reset: false });
  const p = workPaths(workDir);
  const inputs = collectStructureInputs(workDir);
  const planned = planViews(inputs);
  const existing = readJson(p.viewsManifest, null);
  if (existing
    && existing.structure_version === STRUCTURE_VERSION
    && existing.source_digest === inputs.sourceDigest
    && existing.view_id === planned.viewId
    && verifyManifest(workDir, existing, p.viewsDir).length === 0) {
    return {
      changed: false,
      status: 'unchanged',
      view_id: existing.view_id,
      source_digest: existing.source_digest,
      manifest: existing,
      batch: null,
      commit: null,
    };
  }

  const date = now ? new Date(now) : new Date();
  if (Number.isNaN(date.getTime())) throw new Error('结构视图时间无效');
  const generatedAt = date.toISOString();
  const manifest = { ...planned.manifest, generated_at: generatedAt };
  const batchId = `batch-${nowStamp()}-structure`;
  const previousFiles = new Set((existing?.files ?? []).map((entry) => String(entry.path)).filter(Boolean));
  const nextFiles = new Set(planned.files.map((file) => file.path));
  const removedFiles = [...previousFiles].filter((rel) => !nextFiles.has(rel)).sort(compareText);
  const relativePaths = [
    ...planned.files.map((file) => `views/${file.path}`),
    'views/manifest.json',
    ...removedFiles.map((rel) => `views/${rel}`),
  ];
  const snapshot = snapshotViews(p.viewsDir, { includeAux: true });
  const logText = fs.existsSync(p.log) ? fs.readFileSync(p.log, 'utf8') : '';
  try {
    fs.rmSync(p.viewsDir, { recursive: true, force: true });
    fs.mkdirSync(p.viewsDir, { recursive: true });
    for (const file of planned.files) {
      const full = path.join(p.viewsDir, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, file.content, 'utf8');
    }
    writeJson(p.viewsManifest, manifest);
    for (const [rel, content] of snapshot ?? new Map()) {
      const top = rel.split('/')[0];
      if (!AUX_VIEW_DIRS.has(top)) continue;
      const full = path.join(p.viewsDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const logLine = `- ${generatedAt} 结构视图 ${manifest.view_id} 构建（${manifest.inputs.pages} 页，${manifest.inputs.claims} 条 Claim，${manifest.inputs.domains} 个领域，${manifest.inputs.communities} 个社区，源摘要 ${manifest.source_digest}，批次 ${batchId}）`;
    fs.writeFileSync(p.log, `${logText.trimEnd()}\n${logLine}\n`, 'utf8');
    const commit = git.commitPaths(
      workDir,
      [...relativePaths, 'wiki/log.md'],
      `structure(${manifest.view_id}): 重建派生结构视图`,
    );
    const record = {
      batch_id: batchId,
      kind: 'structure',
      applied_at: generatedAt,
      reviewer,
      candidate_ids: [],
      changed_pages: [],
      changed_files: [...relativePaths, 'wiki/log.md'],
      view_id: manifest.view_id,
      structure_version: STRUCTURE_VERSION,
      source_digest: manifest.source_digest,
      files: manifest.files,
      commit,
      rolled_back: null,
    };
    writeJson(path.join(p.batches, `${batchId}.json`), record);
    appendEvent(workDir, {
      type: 'structure_build',
      batch_id: batchId,
      commit,
      view_id: manifest.view_id,
      source_digest: manifest.source_digest,
      files: planned.files.length + 1,
      reviewer,
    });
    return {
      changed: true,
      status: 'built',
      view_id: manifest.view_id,
      source_digest: manifest.source_digest,
      manifest,
      batch: record,
      commit,
    };
  } catch (error) {
    restoreViews(p.viewsDir, snapshot);
    fs.mkdirSync(path.dirname(p.log), { recursive: true });
    fs.writeFileSync(p.log, logText, 'utf8');
    throw error;
  }
}
