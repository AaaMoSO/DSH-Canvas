import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalog } from '../../../wire-catalog.js'
import { extensionDirs } from '../../../wire-registry.js'
import { describe } from '../../../wire-views.mjs'
import { programs } from '../program.mjs'
import { views } from '../view.mjs'

const extension = JSON.parse(await readFile(new URL('../extension.json', import.meta.url)))
const pack = JSON.parse(await readFile(new URL('../pack.json', import.meta.url)))
const icon = await readFile(new URL('../icon.svg', import.meta.url), 'utf8')
const programSource = await readFile(new URL('../program.mjs', import.meta.url), 'utf8')
const viewSource = await readFile(new URL('../view.mjs', import.meta.url), 'utf8')

test('extension and pack identity match the Canvas Wire built-in contract', () => {
  assert.equal(extension.id, 'dsh-agents')
  assert.equal(extension.icon, './icon.svg')
  assert.match(extension.name, /DSH Agents/)
  assert.equal(extension.client, './client.mjs')
  assert.equal(extension.host, undefined)
  assert.equal(extension.packs, undefined)
  assert.match(icon, /<svg[\s>]/)

  assert.equal(pack.id, 'main')
  assert.equal(pack.nodes.length, 1)
  const node = pack.nodes[0]
  assert.equal(node.type, 'DSHAgentCall')
  assert.equal(node.view, true)
  assert.equal(node.frame, 'custom')
  assert.equal(node.title, '调用对话')
  assert.ok(node.width <= 360 && node.height <= 300, 'the single request card stays compact')
  assert.ok(node.minWidth <= node.width && node.minHeight <= node.height)
  assert.deepEqual(node.fields.map(field => field.name), ['settings', 'prompt'])
  assert.ok(node.fields.every(field => field.type === 'STRING' && field.default === ''))
  assert.deepEqual(node.ports.map(port => [port.name, port.side]), [
    ['提示词', 'left'], ['文件', 'left'], ['回复', 'right'],
  ])
  assert.deepEqual(node.ports.map(port => port.type), [undefined, undefined, undefined], 'wildcard sockets keep the node linkable')
  assert.equal(node.ports.length + node.fields.length, new Set([...node.ports, ...node.fields].map(item => item.name)).size)
})

test('the view and program export exactly the declared node', () => {
  assert.deepEqual(Object.keys(views), ['DSHAgentCall'])
  assert.deepEqual(Object.keys(programs), ['DSHAgentCall'])
  const definition = describe({ ...pack.nodes[0], display_name: pack.nodes[0].title, localType: pack.nodes[0].type })
  assert.equal(definition.title, '调用对话')
  assert.deepEqual(definition.ports.map(port => port.id), ['提示词', '文件', '回复'])
  assert.deepEqual(definition.defaults, { settings: '', prompt: '' })
})

test('the bundled extension directory is auto-discovered without extra registration', async () => {
  const entries = await extensionDirs()
  const entry = entries.get('dsh-agents')
  assert.ok(entry, 'extensions/dsh-agents must be listed by the bundled scan')
  assert.equal(entry.origin, 'bundled')
  assert.equal(entry.enabled, true)
  assert.equal(entry.retired, false)

  const result = await catalog()
  const found = result.packs.find(item => item.id === 'dsh-agents/main')
  assert.ok(found, 'pack id main is discovered under the extension id')
  assert.equal(found.error, undefined)
  assert.deepEqual(found.nodes.map(node => node.type), ['dsh-agents/main/DSHAgentCall'])
  const type = 'dsh-agents/main/DSHAgentCall'
  const spec = result.types.get(type)
  assert.ok(spec, 'host catalog resolves the full type')
  assert.equal(basename(fileURLToPath(spec.url)), 'program.mjs')
  assert.equal(spec.localType, 'DSHAgentCall')
  assert.deepEqual([...spec.ports].sort(), ['回复', '文件', '提示词'].sort())
  const viewUrl = result.views.get('dsh-agents/main')
  assert.ok(viewUrl, 'custom view module is mapped to the pack')
  assert.equal(basename(fileURLToPath(viewUrl)), 'view.mjs')
  assert.ok(found.nodes[0].viewVersion > 0)
})

test('the node never performs HTTP writes or touches credentials', () => {
  // program.mjs has no transport at all: the Worker-owned ctx.askAgent does the authenticated call.
  assert.doesNotMatch(programSource, /\bfetch\s*\(|XMLHttpRequest|WebSocket|readFile|writeFile|process\.env/)
  assert.doesNotMatch(programSource, /Authorization|Bearer|document\.cookie|localStorage|sessionStorage/i)
  assert.equal((programSource.match(/ctx\.askAgent\s*\(/g) || []).length, 1, 'exactly one askAgent call site')
  assert.doesNotMatch(programSource, /sessionId:/, 'the program does not forward a sessionId to the Worker')

  // The browser card only issues a same-origin cookie-backed GET to the catalog.
  assert.match(viewSource, /method:\s*'GET'/)
  assert.match(viewSource, /credentials:\s*'same-origin'/)
  assert.match(viewSource, /cache:\s*'no-store'/)
  assert.doesNotMatch(viewSource, /method:\s*['"`](?:POST|PUT|PATCH|DELETE)\b/i)
  assert.doesNotMatch(viewSource, /Authorization|Bearer|document\.cookie|localStorage|sessionStorage/i)
  assert.ok(!viewSource.includes('/conversation-api/sessions/'), 'the card never calls a per-session or write route')
  assert.equal((viewSource.match(/request\(SESSION_CATALOG_PATH/g) || []).length, 1, 'one read-only catalog call site')
  assert.ok(!viewSource.includes('askAgent'), 'the card does not submit calls itself')
})
