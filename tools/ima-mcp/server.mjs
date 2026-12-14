#!/usr/bin/env node
// Dependency-free MCP (stdio) gateway for the Tencent IMA OpenAPI.
// Exposes read tools for knowledge bases and notes; credentials are read from
// ~/.config/ima/{client_id,api_key} (or IMA_OPENAPI_* environment variables).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import {
  ImaError,
  searchKnowledgeBase,
  getKnowledgeBase,
  getKnowledgeList,
  searchKnowledge,
  getMediaInfo,
  getNoteContent,
  listNoteFolders,
  listNotes,
} from './ima-client.mjs'

const SERVER_INFO = {
  name: 'ima-kb',
  title: 'IMA knowledge base',
  version: '1.0.0',
}

const DEFAULT_KB_FILE = path.join(os.homedir(), '.config', 'ima', 'default_kb')

function readDefaultKnowledgeBaseId() {
  try {
    return fs.readFileSync(DEFAULT_KB_FILE, 'utf8').replace(/^\uFEFF/, '').trim() || null
  } catch {
    return null
  }
}

function resolveKnowledgeBaseId(explicit) {
  const value = explicit || readDefaultKnowledgeBaseId()
  if (!value) {
    throw new ImaError(
      'No knowledge_base_id supplied and no default found. ' +
        `Pass knowledge_base_id, or write a knowledge base id to ${DEFAULT_KB_FILE}.`,
    )
  }
  return value
}

const MEDIA_TYPES = {
  2: 'web page',
  7: 'markdown',
  11: 'note',
  99: 'folder',
}

function summarizeKnowledgeItem(item) {
  return {
    media_id: item.media_id,
    title: item.title,
    media_type: item.media_type,
    media_type_name: MEDIA_TYPES[item.media_type] ?? 'file',
    parent_folder_id: item.parent_folder_id,
    tags: item.tags ?? [],
  }
}

function summarizeKnowledgeBase(info) {
  return {
    kb_id: info.kb_id,
    name: info.kb_name,
    description: info.description,
    content_count: info.content_count,
    base_type: info.base_type,
    role_type: info.role_type,
  }
}

const MAX_TEXT_CHARS = 80_000

function truncateText(text) {
  if (typeof text !== 'string') return text
  if (text.length <= MAX_TEXT_CHARS) return text
  return text.slice(0, MAX_TEXT_CHARS) + `\n\n[truncated at ${MAX_TEXT_CHARS} characters]`
}

const isTextLike = (contentType) => {
  const value = (contentType || '').toLowerCase()
  return (
    value.includes('text/') ||
    value.includes('json') ||
    value.includes('markdown') ||
    value.includes('xml') ||
    value.includes('yaml')
  )
}

async function fetchMediaBody(url, headers) {
  return fetch(url, { headers: headers || {} })
}

async function readKnowledge(mediaId) {
  const info = await getMediaInfo(mediaId)
  const data = info.data ?? {}
  const mediaType = data.media_type
  const urlInfo = data.url_info ?? {}

  if (mediaType === 99) {
    return {
      text:
        'This item is a folder, not a readable document. ' +
        'Use list_knowledge with folder_id set to this media_id to enumerate its contents.',
      isError: false,
    }
  }

  if (mediaType === 11) {
    const notebookId = data.notebook_ext_info?.notebook_id
    if (!notebookId) {
      return { text: `Note media ${mediaId} has no notebook id; cannot read its body.`, isError: true }
    }
    const note = await getNoteContent(notebookId)
    const content = note.data?.content
    if (typeof content !== 'string' || !content.trim()) {
      return { text: `Note ${notebookId} returned an empty body.`, isError: true }
    }
    return { text: truncateText(content), isError: false }
  }

  if (!urlInfo.url) {
    return { text: `Media ${mediaId} has no resolvable URL.`, isError: true }
  }

  if (mediaType === 2) {
    return {
      text:
        'Web page source. Fetch this URL with the web_fetch tool to read its content:\n' +
        urlInfo.url,
      isError: false,
    }
  }

  const response = await fetchMediaBody(urlInfo.url, urlInfo.headers)
  if (!response.ok) {
    return {
      text: `Fetching media failed (HTTP ${response.status}). URL:\n${urlInfo.url}`,
      isError: true,
    }
  }
  const contentType = response.headers.get('content-type') || ''
  if (isTextLike(contentType) || mediaType === 7) {
    return { text: truncateText(await response.text()), isError: false }
  }
  return {
    text:
      `Binary media (${contentType || 'unknown type'}). Download it from:\n` + urlInfo.url,
    isError: false,
  }
}

const TOOLS = [
  {
    name: 'search_knowledge_base',
    description:
      'List or search the IMA knowledge bases of the connected account. An empty query lists all knowledge bases.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Empty string lists every knowledge base.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_knowledge_base',
    description: 'Get details for one or more IMA knowledge bases by id.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 20,
          description: 'Knowledge base ids such as ima_kb_B3Jslpjj.',
        },
      },
      required: ['ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_knowledge',
    description:
      'Browse a knowledge base or one of its folders. Returns items with media_id, title, and media_type.',
    inputSchema: {
      type: 'object',
      properties: {
        knowledge_base_id: { type: 'string' },
        folder_id: {
          type: 'string',
          description: 'Folder media_id (starts with "folder_"); omit for the knowledge base root.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
        cursor: { type: 'string', description: 'Pagination cursor from a previous response.' },
      },
      required: ['knowledge_base_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_knowledge',
    description: 'Full-text search inside one IMA knowledge base.',
    inputSchema: {
      type: 'object',
      properties: {
        knowledge_base_id: { type: 'string' },
        query: { type: 'string' },
        cursor: { type: 'string' },
      },
      required: ['knowledge_base_id', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_media_info',
    description:
      'Resolve an IMA media item to its type, source URL, or note notebook id. Use this to inspect an item before reading it.',
    inputSchema: {
      type: 'object',
      properties: { media_id: { type: 'string' } },
      required: ['media_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_knowledge',
    description:
      'Read one IMA knowledge item by media_id. Notes return their body; markdown returns text; web pages return the URL to fetch; folders are refused.',
    inputSchema: {
      type: 'object',
      properties: { media_id: { type: 'string' } },
      required: ['media_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_note_folders',
    description: 'List the IMA note notebooks (folders) of the connected account.',
    inputSchema: {
      type: 'object',
      properties: {
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_notes',
    description: 'List notes inside one IMA note folder.',
    inputSchema: {
      type: 'object',
      properties: {
        folder_id: { type: 'string' },
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 20 },
      },
      required: ['folder_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_note_content',
    description: 'Read one IMA note by note id (the id shown in list_notes or a notebook id).',
    inputSchema: {
      type: 'object',
      properties: { note_id: { type: 'string' } },
      required: ['note_id'],
      additionalProperties: false,
    },
  },
]

async function callTool(name, args) {
  const input = args && typeof args === 'object' ? args : {}
  switch (name) {
    case 'search_knowledge_base': {
      const data = (await searchKnowledgeBase(input.query ?? '', '', input.limit ?? 20)).data ?? {}
      return {
        text: JSON.stringify(
          { knowledge_bases: (data.info_list ?? []).map(summarizeKnowledgeBase), is_end: data.is_end },
          null,
          2,
        ),
      }
    }
    case 'get_knowledge_base': {
      const data = (await getKnowledgeBase(input.ids)).data ?? {}
      return { text: JSON.stringify(data, null, 2) }
    }
    case 'list_knowledge': {
      const data =
        (await getKnowledgeList(
          resolveKnowledgeBaseId(input.knowledge_base_id),
          input.folder_id || '',
          input.cursor || '',
          input.limit ?? 50,
        )).data ?? {}
      return {
        text: JSON.stringify(
          {
            path: data.current_path ?? [],
            knowledge: (data.knowledge_list ?? []).map(summarizeKnowledgeItem),
            is_end: data.is_end,
            next_cursor: data.next_cursor,
          },
          null,
          2,
        ),
      }
    }
    case 'search_knowledge': {
      const data =
        (await searchKnowledge(
          resolveKnowledgeBaseId(input.knowledge_base_id),
          input.query,
          input.cursor || '',
        )).data ?? {}
      return { text: JSON.stringify(data.info_list ?? [], null, 2) }
    }
    case 'get_media_info': {
      const data = (await getMediaInfo(input.media_id)).data ?? {}
      return { text: JSON.stringify(data, null, 2) }
    }
    case 'read_knowledge': {
      return await readKnowledge(input.media_id)
    }
    case 'list_note_folders': {
      const data = (await listNoteFolders(input.cursor || '', input.limit ?? 20)).data ?? {}
      return { text: JSON.stringify(data.note_book_folders ?? [], null, 2) }
    }
    case 'list_notes': {
      const data = (await listNotes(input.folder_id, input.cursor || '', input.limit ?? 20)).data ?? {}
      return { text: JSON.stringify(data.note_book_list ?? [], null, 2) }
    }
    case 'get_note_content': {
      const data = (await getNoteContent(input.note_id)).data ?? {}
      return { text: truncateText(data.content ?? '') }
    }
    default:
      throw new ImaError(`Unknown tool: ${name}`)
  }
}

// --- JSON-RPC plumbing -------------------------------------------------------
function writeMessage(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function sendResult(id, result) {
  if (id === undefined || id === null) return
  writeMessage({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message, data) {
  if (id === undefined || id === null) return
  const error = { code, message }
  if (data !== undefined) error.data = data
  writeMessage({ jsonrpc: '2.0', id, error })
}

function negotiateProtocolVersion(requested) {
  const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']
  if (requested && supported.includes(requested)) return requested
  return '2025-06-18'
}

async function handleMessage(raw) {
  let message
  try {
    message = JSON.parse(raw)
  } catch {
    return
  }
  if (Array.isArray(message)) {
    for (const item of message) await handleMessageObject(item)
    return
  }
  await handleMessageObject(message)
}

async function handleMessageObject(message) {
  const id = message?.id
  const method = message?.method
  if (!method) return

  if (method === 'initialize') {
    const requested = message.params?.protocolVersion
    sendResult(id, {
      protocolVersion: negotiateProtocolVersion(requested),
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions:
        'Read-only access to IMA knowledge bases and notes via the Tencent IMA OpenAPI. ' +
        'Use search_knowledge_base to discover ids, list_knowledge to browse, and read_knowledge to read items.',
    })
    return
  }
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return
  }
  if (method === 'ping') {
    sendResult(id, {})
    return
  }
  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = message.params?.name
    const args = message.params?.arguments ?? {}
    try {
      const outcome = await callTool(name, args)
      sendResult(id, {
        content: [{ type: 'text', text: outcome.text }],
        isError: Boolean(outcome.isError),
      })
    } catch (error) {
      const detail =
        error instanceof ImaError
          ? `${error.message}${error.code ? ` (code ${error.code})` : ''}`
          : error?.message || String(error)
      sendResult(id, { content: [{ type: 'text', text: `IMA error: ${detail}` }], isError: true })
    }
    return
  }
  // Unknown notification-style methods should stay silent.
  if (String(method).startsWith('notifications')) return
  sendError(id, -32601, `Method not found: ${method}`)
}

function start() {
  if (process.stdin.isTTY) {
    process.stderr.write('ima-kb MCP server is meant to be spawned by an MCP client (stdio).\n')
  }
  const rl = readline.createInterface({ input: process.stdin, terminal: false })
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    handleMessage(text).catch((error) => {
      process.stderr.write(`ima-kb handler error: ${error?.stack || error}\n`)
    })
  })
}

process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))

start()
