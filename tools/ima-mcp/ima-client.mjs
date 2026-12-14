// Minimal dependency-free client for the Tencent IMA OpenAPI.
// Credentials resolution order: environment, then ~/.config/ima/{client_id,api_key}.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE_URL = 'https://ima.qq.com'
const CONFIG_DIR = process.env.IMA_CONFIG_DIR || path.join(os.homedir(), '.config', 'ima')

export class ImaError extends Error {
  constructor(message, { code, requestId, apiPath } = {}) {
    super(message)
    this.name = 'ImaError'
    this.code = code
    this.requestId = requestId
    this.apiPath = apiPath
  }
}

function readIfPresent(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
    return text || null
  } catch {
    return null
  }
}

export function loadCredentials() {
  const envClientId = process.env.IMA_OPENAPI_CLIENTID
  const envApiKey = process.env.IMA_OPENAPI_APIKEY
  const clientId = (envClientId && envClientId.trim()) || readIfPresent(path.join(CONFIG_DIR, 'client_id'))
  const apiKey = (envApiKey && envApiKey.trim()) || readIfPresent(path.join(CONFIG_DIR, 'api_key'))
  if (!clientId || !apiKey) {
    throw new ImaError(
      `IMA credentials not found. Set IMA_OPENAPI_CLIENTID and IMA_OPENAPI_APIKEY, ` +
        `or write them to ${path.join(CONFIG_DIR, 'client_id')} and ${path.join(CONFIG_DIR, 'api_key')}.`,
    )
  }
  return { clientId, apiKey }
}

export async function imaRequest(apiPath, body = {}, { method = 'POST' } = {}) {
  if (typeof apiPath !== 'string' || !apiPath.startsWith('/openapi/')) {
    throw new ImaError(`Refusing unsupported IMA API path: ${apiPath}`)
  }
  const { clientId, apiKey } = loadCredentials()
  const response = await fetch(BASE_URL + apiPath, {
    method,
    headers: {
      'ima-openapi-clientid': clientId,
      'ima-openapi-apikey': apiKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  let parsed
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    throw new ImaError(`IMA returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`, {
      apiPath,
    })
  }
  if (!response.ok || parsed.code !== 0) {
    throw new ImaError(parsed.msg || `IMA request failed (HTTP ${response.status})`, {
      code: parsed.code,
      requestId: parsed.request_id,
      apiPath,
    })
  }
  return parsed
}

// Knowledge-base APIs (/openapi/wiki/v1)
export function searchKnowledgeBase(query = '', cursor = '', limit = 20) {
  return imaRequest('/openapi/wiki/v1/search_knowledge_base', { query, cursor, limit })
}

export function getKnowledgeBase(ids) {
  return imaRequest('/openapi/wiki/v1/get_knowledge_base', { ids })
}

export function getKnowledgeList(knowledgeBaseId, folderId = '', cursor = '', limit = 50) {
  const body = { knowledge_base_id: knowledgeBaseId, cursor, limit }
  if (folderId) body.folder_id = folderId
  return imaRequest('/openapi/wiki/v1/get_knowledge_list', body)
}

export function searchKnowledge(knowledgeBaseId, query, cursor = '') {
  return imaRequest('/openapi/wiki/v1/search_knowledge', { knowledge_base_id: knowledgeBaseId, query, cursor })
}

export function getMediaInfo(mediaId) {
  return imaRequest('/openapi/wiki/v1/get_media_info', { media_id: mediaId })
}

// Note APIs (/openapi/note/v1)
export function listNoteFolders(cursor = '', limit = 20) {
  return imaRequest('/openapi/note/v1/list_note_folder_by_cursor', { cursor, limit })
}

export function listNotes(folderId = '', cursor = '', limit = 20) {
  return imaRequest('/openapi/note/v1/list_note', { folder_id: folderId, cursor, limit })
}

export function searchNotes(query, cursor = '', limit = 20) {
  return imaRequest('/openapi/note/v1/search_note', { query, cursor, limit })
}

export function getNoteContent(noteId) {
  return imaRequest('/openapi/note/v1/get_doc_content', { note_id: noteId })
}
