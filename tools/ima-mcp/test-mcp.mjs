// Local harness that drives the MCP server over stdio without DSH.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const child = spawn(process.execPath, [path.join(here, 'server.mjs')], {
  stdio: ['pipe', 'pipe', 'inherit'],
})

let buffer = ''
const pending = new Map()
let nextId = 1

child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let newlineIndex
  while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newlineIndex).trim()
    buffer = buffer.slice(newlineIndex + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve } = pending.get(message.id)
      pending.delete(message.id)
      resolve(message)
    }
  }
})

function request(method, params) {
  const id = nextId++
  const payload = { jsonrpc: '2.0', id, method, params }
  child.stdin.write(JSON.stringify(payload) + '\n')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`timeout waiting for ${method}`))
    }, 45000)
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer)
        resolve(message)
      },
    })
  })
}

function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
}

const show = (label, message) => {
  console.log(`\n=== ${label} ===`)
  console.log(JSON.stringify(message, null, 2).slice(0, 3000))
}

try {
  show('initialize', await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'local-test', version: '1.0.0' },
  }))
  notify('notifications/initialized')

  const list = await request('tools/list', {})
  console.log('\ntools:', list.result.tools.map((tool) => tool.name).join(', '))

  show('search_knowledge_base', await request('tools/call', {
    name: 'search_knowledge_base',
    arguments: { query: '', limit: 10 },
  }))

  show('list_knowledge (KB root)', await request('tools/call', {
    name: 'list_knowledge',
    arguments: { knowledge_base_id: 'ima_kb_B3Jslpjj', limit: 20 },
  }))

  const noteMedia = 'note_cls1_4dc705a10bc60365eda4b23ac0f7c6da_75374421648525067537431830093934'
  show('read_knowledge (note)', await request('tools/call', {
    name: 'read_knowledge',
    arguments: { media_id: noteMedia },
  }))
} catch (error) {
  console.error('TEST FAILED:', error.message)
} finally {
  child.kill()
}
