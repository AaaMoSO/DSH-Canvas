// No real ComfyUI server, user settings or user workflows. Only a fresh fixture directory is writable.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { test } = require('node:test')
const { EventEmitter } = require('node:events')
const { buildFunction, sourceOf } = require('./harness.cjs')
const dir = path.resolve(__dirname, '../extensions/comfyui')
const client = import('../extensions/comfyui/client.mjs')
const context = {
  nodeHeight: (node) => node.h,
  presetOf: () => null,
  presetByBody: () => null,
  widgetNamesOf: () => ['seed', 'steps'],
  widgetInputNames: () => ['seed', 'steps'],
  widgetValues: (node) => [node.widgets.seed, node.widgets.steps],
}
function sample(version) {
  return {
    version,
    ...(version === 1 ? { state: { lastNodeId: 100, lastLinkId: 50, lastGroupId: 3 }, definitions: { subgraphs: [] } }
      : { last_node_id: 100, last_link_id: 50 }),
    nodes: [
      { id: 9, type: 'A', pos: [1, 2], size: [260, 108], widgets_values: [12, 'fixed', 8], flags: { collapsed: true },
        properties: { custom: 42 }, order: 5, bgcolor: '#fade00', color: '#aaaaaa',
        outputs: [{ name: 'IMAGE', links: null }, { name: 'IMAGE', type: 'IMAGE', links: [24], custom: 'preserve' }] },
      { id: 28, type: 'B', pos: [300, 5], size: [140, 80], inputs: [{ name: 'images', type: 'IMAGE', link: 24, localized_name: '图片' }] },
    ],
    links: version === 1 ? [{ id: 24, origin_id: 9, origin_slot: 1, target_id: 28, target_slot: 0, type: 'IMAGE', parentId: 2 }]
      : [[24, 9, 1, 28, 0, 'IMAGE', { extra: 'kept' }]],
    extra: { ds: { scale: 0.7 } }, groups: [{ title: 'g' }], config: {}, custom: { foo: [1, 2] },
  }
}

for (const version of [0.4, 1]) test('preserve links, ids, metadata, counters and edited widgets in format ' + version, async () => {
  const { adapter } = await client
  const raw = sample(version)
  const parsed = adapter.parse(raw, context)
  const graph = structuredClone(parsed)
  graph.extra.comfyuiSource = 'private-file-name'
  graph.nodes[0].widgets.steps = 15
  graph.nodes.reverse()
  adapter.validateImport(parsed, graph)
  const saved = adapter.serialize(graph, context)
  assert.deepEqual(saved.links, raw.links)
  assert.deepEqual(saved.state, raw.state)
  assert.equal(saved.version, version)
  assert.equal(saved.last_node_id, raw.last_node_id)
  assert.equal(saved.last_link_id, raw.last_link_id)
  assert.deepEqual(saved.custom, raw.custom)
  assert.deepEqual(saved.extra, raw.extra)
  assert.deepEqual(saved.groups, raw.groups)
  const node = saved.nodes[1]
  assert.equal(node.id, 9)
  assert.deepEqual(node.outputs, raw.nodes[0].outputs)
  assert.deepEqual(node.widgets_values, [12, 'fixed', 15])
  assert.equal(node.color, '#aaaaaa')
  assert.equal(node.bgcolor, '#fade00')
  assert.deepEqual(node.flags, { collapsed: true })
  assert.deepEqual(node.properties, { custom: 42 })
  assert.deepEqual(saved.nodes[0].inputs, raw.nodes[1].inputs)
  assert.deepEqual(adapter.serialize(adapter.parse(saved, context), context), saved)
})

test('invalid references and dropped links or ports cannot be silently written back', async () => {
  const { adapter } = await client
  const raw = sample(1)
  const graph = adapter.parse(raw, context)
  assert.throws(() => adapter.validateImport(graph, { ...graph, links: [] }), /阻止回写/)
  graph.nodes[0].outputs.pop()
  assert.throws(() => adapter.serialize(graph, context), /阻止回写/)
  raw.links[0].origin_slot = 999
  assert.throws(() => adapter.parse(raw, context), /阻止回写/)
  raw.links = []
  assert.throws(() => adapter.parse(raw, context), /阻止回写/)
})

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(dir, '.comfy-test-'))
  t.after(async () => {
    assert.equal(path.dirname(root), dir)
    assert.ok(path.basename(root).startsWith('.comfy-test-'))
    await fs.rm(root, { recursive: true, force: true })
  })
  // Use the real Host module with only temporary settings, never the user's configured root.
  for (const name of ['host.mjs', 'workflows.mjs']) await fs.copyFile(path.join(dir, name), path.join(root, name))
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({ comfyuiRoot: root, stopExternal: true, autostart: false, comfyuiUrl: 'http://mock.invalid' }))
  const { setup } = await import(pathToFileURL(path.join(root, 'host.mjs')).href)
  const routes = new Map()
  setup({ route(method, url, handler) { routes.set(method + ' ' + url, handler) } })
  let backend
  ;(await client).setup({ registerWorkflowFormat() {}, registerBackend(item) { backend = item } })
  const requests = []
  const previous = global.fetch
  t.after(() => { global.fetch = previous })
  let http = () => { throw Error('unexpected request') }
  global.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    if (url.startsWith('http://mock.invalid/')) {
      const location = new URL(url).pathname
      requests.push([init.method ?? 'GET', location, body])
      const data = http(location, body)
      return new Response(JSON.stringify(data))
    }
    assert.ok(url.startsWith('/node-canvas/ext/comfyui/'))
    const target = new URL(url.slice('/node-canvas/ext/comfyui'.length), 'http://mock.invalid')
    const route = routes.get((init.method ?? 'GET') + ' ' + target.pathname)
    const result = await route({ body, query: target.searchParams, url: target })
    return new Response(JSON.stringify(result.body), { status: result.status })
  }
  return { root, backend, requests, routes, respond: (fn) => { http = fn } }
}

test('versioned create, simultaneous updates, outside edits, rename and delete', async (t) => {
  const { root, backend } = await fixture(t)
  const first = sample(1)
  assert.deepEqual(backend.importWorkflow({ text: 'x' }, { parse: (...args) => args }).graph, ['x'])
  const result = await Promise.allSettled([1, 2].map(() => backend.writeWorkflow('demo', first, { expectedRevision: null })))
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(result.find((r) => r.status === 'rejected').reason.status, 409)
  const { text, revision } = await backend.readVersioned('demo')
  assert.equal(revision, result.find((r) => r.status === 'fulfilled').value.revision)
  assert.equal(await backend.readWorkflow('demo'), text)
  assert.deepEqual(JSON.parse(text), first)
  await assert.rejects(backend.writeWorkflow('demo', first), { status: 428 })
  const writes = await Promise.allSettled([2, 3].map((n) => backend.writeWorkflow('demo', { ...first, n }, { expectedRevision: revision })))
  assert.equal(writes.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(writes.find((r) => r.status === 'rejected').reason.status, 409)
  const current = await backend.readVersioned('demo')
  await backend.writeWorkflow('other', first, { expectedRevision: null })
  await assert.rejects(backend.renameWorkflow('demo', 'other'), { status: 409 })
  const folder = path.join(root, 'user', 'default', 'workflows')
  await fs.writeFile(path.join(folder, 'demo.json'), 'outside change')
  const stale = { expectedRevision: current.revision }
  await assert.rejects(backend.writeWorkflow('demo', first, stale), { status: 409 })
  await assert.rejects(backend.deleteWorkflow('demo', stale), { status: 409 })
  await assert.rejects(backend.renameWorkflow('demo', 'third', stale), { status: 409 })
  assert.equal(await backend.readWorkflow('demo'), 'outside change')
  await backend.renameWorkflow('other', 'third', { expectedRevision: revision })
  await backend.deleteWorkflow('third', { expectedRevision: revision })
  assert.deepEqual(await fs.readdir(folder), ['demo.json'])
})

test('external service is never adopted or stopped, even with legacy stopExternal and a stale PID', async (t) => {
  const { root, backend, routes, requests, respond } = await fixture(t)
  await fs.writeFile(path.join(root, 'service.json'), JSON.stringify({ pid: 123456789 }))
  respond(() => ({}))
  const status = await routes.get('GET /service/status')()
  assert.equal(status.body.ours, false)
  assert.equal(status.body.pid, null)
  assert.equal((await routes.get('POST /service/start')()).body.alreadyRunning, true)
  assert.equal((await backend.deactivate()).stopped, false)
  assert.ok(requests.every(([, url]) => url === '/object_info'))
  const stop = buildFunction(sourceOf('extensions/comfyui/host.mjs'), 'stopOwnedChild', {})
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill() { return false } })
  await assert.rejects(stop(child), /无法停止/)
  child.kill = () => { child.emit('exit'); return true }
  await stop(child)
})

test('only cancel an owned prompt by id, never interrupt unrelated or unconfirmed work', async (t) => {
  const { backend, requests, respond } = await fixture(t)
  let queue = { queue_running: [[1, 'other']], queue_pending: [[2, 'mine']] }
  respond((url, body) => {
    if (url === '/prompt') return { prompt_id: 'mine' }
    if (url === '/queue' && body.delete) queue.queue_pending = []
    if (url === '/interrupt') queue.queue_running = []
    return queue
  })
  await assert.rejects(backend.cancel(''), /promptId/)
  await assert.rejects(backend.cancel('other'), { status: 409 })
  await backend.start({ prompt: {} })
  await backend.cancel('mine')
  assert.deepEqual(requests.filter(([method, url]) => method === 'POST' && url !== '/prompt'), [['POST', '/queue', { delete: ['mine'] }]])
  await backend.start({ prompt: {} })
  await assert.rejects(backend.cancel('mine'), { status: 409 })
  queue = { queue_running: [[1, 'mine']], queue_pending: [] }
  await backend.cancel('mine')
  assert.deepEqual(requests.filter(([, url]) => url === '/interrupt'), [['POST', '/interrupt', { prompt_id: 'mine' }]])
  await backend.start({ prompt: {} })
  respond(() => { throw Error('offline') })
  await assert.rejects(backend.cancel('mine'), { status: 502 })
})

test('hydration may rename socket IDs but cannot move a wire to the wrong duplicate output', async () => {
  const { adapter } = await client
  const graph = adapter.parse(sample(1), context)
  const after = structuredClone(graph)
  after.nodes[0].outputs[0].id = 'o:IMAGE'
  after.nodes[0].outputs[1].id = 'o:IMAGE#2'
  after.links[0].from[1] = 'o:IMAGE#2'
  adapter.validateImport(graph, after)
  after.links[0].from[1] = 'o:IMAGE'
  assert.throws(() => adapter.validateImport(graph, after), /阻止回写/)
  after.extra = { comfyuiSource: 'lost' }
  assert.throws(() => adapter.serialize(after, context), /阻止回写/)
})

test('edits survive the positional seed control, object widgets and new links retain the source format', async () => {
  const { adapter } = await client
  const raw = sample(1)
  raw.nodes[1].widgets_values = { seed: 4, steps: 1, custom: 'extension' }
  const graph = adapter.parse(raw, context)
  assert.deepEqual({ ...graph.nodes[0].widgets }, { seed: 12, steps: 8 })
  graph.nodes[1].widgets.steps = 21
  graph.links[0].id = 'new'
  const result = adapter.serialize(graph, context)
  assert.equal(result.links[0].id, 51)
  assert.equal(result.nodes[1].inputs[0].link, 51)
  assert.deepEqual(result.nodes[1].widgets_values, { seed: 4, steps: 21, custom: 'extension' })
  assert.equal(result.state.lastLinkId, 51)
})

test('a pending prompt that starts during cancellation is not treated as stopped', async (t) => {
  const { backend, requests, respond } = await fixture(t)
  let started = false
  respond((url, body) => {
    if (url === '/prompt') return { prompt_id: 'mine' }
    if (body.delete) started = true
    return started ? { queue_pending: [], queue_running: [[1, 'mine']] } : { queue_pending: [[1, 'mine']], queue_running: [] }
  })
  await backend.start({ prompt: {} })
  await assert.rejects(backend.cancel('mine'), { status: 409 })
  assert.equal(requests.some(([, url]) => url === '/interrupt'), false)
})
