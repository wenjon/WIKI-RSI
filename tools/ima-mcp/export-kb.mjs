// Export the WIKI RSI knowledge base into a local read-only corpus.
// Usage: node export-kb.mjs
import fs from 'node:fs'
import path from 'node:path'
import {
  getKnowledgeList,
  getMediaInfo,
  getNoteContent,
} from './ima-client.mjs'

const KB = 'ima_kb_B3Jslpjj'
const OUT = path.resolve(process.cwd(), 'sources', 'ima')
fs.mkdirSync(OUT, { recursive: true })

function slugify(text) {
  return (
    text
      .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
      .replace(/\s+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'untitled'
  )
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
}

function htmlToText(html) {
  const withoutHead = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  const text = withoutHead
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|section|article|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(text)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

async function fetchText(url, headers) {
  const response = await fetch(url, { headers: headers || {}, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const buffer = Buffer.from(await response.arrayBuffer())
  return { contentType: response.headers.get('content-type') || '', buffer }
}

const collection = []

async function collect(folderId, entries) {
  const data = (await getKnowledgeList(KB, folderId, '', 50)).data ?? {}
  for (const item of data.knowledge_list ?? []) {
    entries.push({ ...item, folder: folderId || 'root' })
  }
}

const rootEntries = []
await collect('', rootEntries)
const folders = rootEntries.filter((item) => item.media_type === 99)
const allEntries = rootEntries.filter((item) => item.media_type !== 99)
for (const folder of folders) {
  const children = []
  await collect(folder.media_id, children)
  allEntries.push(...children)
}

console.log(`items: ${allEntries.length} (${folders.length} folders)`)

for (const entry of allEntries) {
  const info = (await getMediaInfo(entry.media_id)).data ?? {}
  const record = {
    media_id: entry.media_id,
    title: entry.title,
    media_type: entry.media_type,
    folder: entry.folder,
    url: info.url_info?.url || null,
    notebook_id: info.notebook_ext_info?.notebook_id || null,
    file: null,
    chars: 0,
    error: null,
  }

  try {
    if (entry.media_type === 11) {
      const notebookId = record.notebook_id
      if (!notebookId) throw new Error('no notebook id')
      const note = await getNoteContent(notebookId)
      const content = note.data?.content ?? ''
      const file = path.join(OUT, `${slugify(entry.title)}.note.txt`)
      fs.writeFileSync(file, content, 'utf8')
      record.file = path.relative(process.cwd(), file)
      record.chars = content.length
    } else if (entry.media_type === 2) {
      if (!record.url) throw new Error('no url')
      const { contentType, buffer } = await fetchText(record.url, info.url_info?.headers)
      const raw = buffer.toString('utf8')
      const text = contentType.includes('html') ? htmlToText(raw) : raw
      const file = path.join(OUT, `${slugify(entry.title)}.web.txt`)
      fs.writeFileSync(file, text, 'utf8')
      record.file = path.relative(process.cwd(), file)
      record.chars = text.length
      record.content_type = contentType
    } else {
      const { contentType, buffer } = await fetchText(record.url, info.url_info?.headers)
      const text = contentType.includes('html') ? htmlToText(buffer.toString('utf8')) : buffer.toString('utf8')
      const ext = entry.media_type === 7 ? 'md' : 'txt'
      const file = path.join(OUT, `${slugify(entry.title)}.${ext}`)
      fs.writeFileSync(file, text, 'utf8')
      record.file = path.relative(process.cwd(), file)
      record.chars = text.length
      record.content_type = contentType
    }
  } catch (error) {
    record.error = error?.message || String(error)
  }
  collection.push(record)
  console.log(`${record.error ? 'ERR' : 'ok '} ${entry.media_type} ${record.chars}c ${entry.title.slice(0, 60)}`)
}

fs.mkdirSync(OUT, { recursive: true })
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(collection, null, 2), 'utf8')

// Digest: title + first 900 characters of each document, in collection order.
const digest = collection
  .map((record) => {
    let preview = ''
    if (record.file) {
      const text = fs.readFileSync(path.resolve(process.cwd(), record.file), 'utf8')
        .replace(/\s+/g, ' ')
        .trim()
      preview = text.slice(0, 900)
    }
    return [
      `## ${record.title}`,
      `type=${record.media_type} folder=${record.folder} chars=${record.chars} url=${record.url ?? ''}`,
      record.error ? `ERROR: ${record.error}` : preview,
    ].join('\n')
  })
  .join('\n\n')
fs.writeFileSync(path.join(OUT, '_digest.md'), digest, 'utf8')
console.log(`digest chars: ${digest.length}`)
