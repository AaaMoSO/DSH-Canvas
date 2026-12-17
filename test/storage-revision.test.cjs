// Exercise the real Local and Mixed handlers on an isolated fixture, without a listener.
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const repo = path.resolve(__dirname, '..')

async function main(root) {
  await fs.mkdir(path.join(root, 'extensions/mixed'), { recursive: true })
  for (const file of ['index.js', ...(await fs.readdir(repo)).filter(f => /^wire.*\.js$/.test(f)), 'workflow-storage.js', 'extensions/mixed/client.mjs', 'extensions/mixed/host.mjs', 'extensions/mixed/extension.json']) {
    await fs.copyFile(path.join(repo, file), path.join(root, file))
  }
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}')
  await fs.cp(path.join(repo, 'wire-packs/basic'), path.join(root,'wire-packs/basic'), {recursive:true})
  const plugin = await import(pathToFileURL(path.join(root, 'index.js')).href)
  let handler
  plugin.apply({ effect: fn => fn(), webServer: { register(options) { handler = options.handler } } })
  function request(method, url, body) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    Object.assign(req, { method, url })
    return new Promise(resolve => handler(req, {
      writeHead(status) { this.status = status },
      end(data) { resolve({ status: this.status, data: JSON.parse(data) }) },
    }))
  }
  const catalog = (await request('GET', '/node-canvas/wire/packs')).data.packs
  assert.ok(catalog.some(p => p.nodes.some(n => n.type === 'WireAsk')))
  const base = '/node-canvas/wire/workflows'
  assert.equal((await request('PUT','/node-canvas/workflows/old',{graph:{nodes:[],links:[]}})).status,404)
  assert.equal((await request('POST','/node-canvas/run',{prompt:{}})).status,400)
  const network = {format:'canvas-wire', version:1, instances:[{id:'A',type:'WireAsk'}, {id:'B',type:'WireReply'}], connections:[[['A','通道'], ['B','通道']]]}
  const imported = await request('POST','/node-canvas/document',{document:network})
  assert.equal(imported.status,200)
  const body = {graph:imported.data.graph,expectedRevision:null}
  const exported = await request('POST','/node-canvas/document',body)
  assert.deepEqual(exported.data.document.connections, network.connections)
  const saved = await request('PUT',base+'/exchange',body)
  assert.equal(saved.status,200)
  const start = await request('POST','/node-canvas/run',{home:'local',workflow:'exchange',revision:saved.data.revision})
  assert.equal(start.status,200)
  for (let i=0; i<300; i++) {
    const {data:{run}} = await request('GET','/node-canvas/run/'+start.data.runId)
    if(run.status !== 'running') {
      assert.equal(run.status,'done',run.error)
      assert.equal(run.nodes.A.value,'收到：你好，Canvas')
      break
    }
    assert.ok(i<299,'Worker timeout')
    await new Promise(resolve=>setTimeout(resolve,10))
  }
  const graph = n => ({ nodes: [{ id: 'A', type: 'Example', origin: 'local:demo', widgets: { n } }], links: [] })
  assert.equal((await request('GET','/node-canvas/ext/mixed/workflows')).status,404)
  // Exercise the archived storage implementation separately through a fixture-only ID.
  const fixture = path.join(root, 'extensions/fixture')
  await fs.cp(path.join(root, 'extensions/mixed'), fixture, {recursive:true})
  await fs.writeFile(path.join(fixture, 'extension.json'), JSON.stringify({id:'fixture',name:'fixture'}))
  for (const home of ['local', 'mixed']) {
    const local = home === 'local'
    const directory = path.join(root, local ? 'wire-workflows' : 'extensions/mixed/workflows')
    const prefix = local ? '/node-canvas/wire/workflows' : '/node-canvas/ext/fixture/workflows'
    const put = (name, n, expectedRevision) => request('PUT', prefix + '/' + name, {
      ...(local ? { graph: graph(n) } : { document: { graph: graph(n) } }), expectedRevision,
    })
    const get = async name => {
      const result = await request('GET', prefix + '/' + name)
      assert.equal(result.status, 200, JSON.stringify(result))
      return local ? result.data : result.data.document
    }
    const first = await put('A', 0, null)
    assert.equal(first.status, 200, JSON.stringify(first))
    const revision = first.data.revision
    assert.match(revision, /^[a-f\d]{64}$/)
    assert.equal((await get('A')).revision, revision)
    assert.equal((await put('A', 1, null)).status, 409)
    assert.equal((await put('a', 1, null)).status, 409)
    assert.equal((await put('A', 1)).status, 428)
    assert.equal((await put('CON', 1, null)).status, 400)
    assert.equal((await put('new', 1, 'stale')).status, 409)
    assert.equal((await put('new', 1)).status, 200)
    const lock = path.join(directory, '.write.lock')
    await fs.writeFile(lock, 'occupied')
    assert.equal((await put('A', 1, revision)).status, 409)
    await fs.unlink(lock)
    const blocked = path.join(directory, '.history')
    await fs.writeFile(blocked, 'not a directory')
    assert.equal((await put('A', 1, revision)).status, 500)
    assert.equal((await get('A')).revision, revision)
    await fs.unlink(blocked)
    const writes = await Promise.all([put('A', 2, revision), put('A', 3, revision)])
    assert.deepEqual(writes.map(x => x.status).sort(), [200, 409])
    const updated = await get('A')
    assert.equal(updated.revision, writes.find(x => x.status === 200).data.revision)
    assert.notEqual(updated.revision, revision)
    const history = path.join(directory, '.history/A')
    const backup = (await fs.readdir(history))[0]
    await fs.copyFile(path.join(history, backup), path.join(directory, 'recovered.json'))
    assert.deepEqual((await get('recovered')).graph, graph(0))
    const move = (to, expectedRevision) => request('POST', prefix + '/A/rename', { to, expectedRevision })
    assert.equal((await move('B')).status, 428)
    assert.equal((await move('B', revision)).status, 409)
    assert.equal((await move('new', updated.revision)).status, 409)
    const renamed = await move('B', updated.revision)
    assert.equal(renamed.data.revision, (await get('B')).revision)
    assert.equal((await request('GET', prefix + '/A')).status, 404)
    assert.equal((await request('DELETE', prefix + '/B')).status, 428)
    assert.equal((await request('DELETE', prefix + '/B', { expectedRevision: revision })).status, 409)
    assert.equal((await request('DELETE', prefix + '/B', { expectedRevision: renamed.data.revision })).status, 200)
    assert.equal((await fs.readdir(path.join(directory, '.history/B'))).length, 1)
    for (const invalid of ['{', '{}', '{"graph":{"nodes":[],"links":null}}', JSON.stringify({ version: 5, graph: graph(1) })]) {
      const file = path.join(directory, 'bad.json')
      await fs.writeFile(file, invalid)
      assert.equal((await request('GET', prefix + '/bad')).status, 422)
      assert.equal((await put('bad', 2, null)).status, 422)
      assert.equal((await request('DELETE', prefix + '/bad', { expectedRevision: 'stale' })).status, 422)
      assert.equal(await fs.readFile(file, 'utf8'), invalid)
    }
    for (const legacy of [graph(7), { version: 3, graph: graph(7), extra: 'keep' }]) {
      const original = JSON.stringify(legacy)
      const file = path.join(directory, 'legacy.json')
      await fs.writeFile(file, original)
      if (local) {
        assert.equal((await request('GET', prefix + '/legacy')).status, 422)
        assert.equal(await fs.readFile(file,'utf8'), original)
        continue
      }
      const doc = await get('legacy')
      assert.equal(doc.home, home)
      assert.equal(await fs.readFile(file, 'utf8'), original)
      assert.equal((await put('legacy', 8, doc.revision)).status, 200)
      const saved = JSON.parse(await fs.readFile(file, 'utf8'))
      assert.equal(saved.version, 4)
      assert.equal(saved.extra, legacy.extra)
      const folder = path.join(directory, '.history/legacy')
      const prior = await Promise.all((await fs.readdir(folder)).map(name => fs.readFile(path.join(folder, name), 'utf8')))
      assert.ok(prior.includes(original))
    }
    const { data } = await request('GET', prefix)
    assert.ok(data.workflows.find(x => x.name === 'bad').error)
    if (local) assert.ok(data.workflows.find(x=>x.name==='legacy').error)
    else assert.equal(data.workflows.find(x => x.name === 'legacy').revision, (await get('legacy')).revision)
    if (!local) assert.equal(data.workflows.find(x => x.name === 'legacy').counts.local, 1)
    assert.ok(!(await fs.readdir(directory)).some(name => name.includes('.new-') || name === '.write.lock'))
  }
  const client = await import(pathToFileURL(path.join(root, 'extensions/mixed/client.mjs')).href)
  let source
  client.setup({ registerSource(value) { source = value } })
  const originalFetch = global.fetch
  global.fetch = async (url, init) => {
    const response = await request(init.method ?? 'GET', url.replace('/ext/mixed/', '/ext/fixture/'), init.body ? JSON.parse(init.body) : undefined)
    return { ok: response.status === 200, status: response.status, json: async () => response.data }
  }
  try {
    const created = await source.writeWorkflow('测试', { graph: graph(1) }, { expectedRevision: null })
    assert.equal((await source.readWorkflow('测试')).revision, created.revision)
    await assert.rejects(source.writeWorkflow('测试', { graph: graph(2) }))
    const moved = await source.renameWorkflow('测试', '测试2', { expectedRevision: created.revision })
    assert.equal((await source.readWorkflow('测试2')).revision, moved.revision)
    await source.deleteWorkflow('测试2', { expectedRevision: moved.revision })
    await assert.rejects(source.readWorkflow('测试2'))
  } finally {
    global.fetch = originalFetch
  }
  console.log('storage-revision: Local and Mixed handler, revision, backup, migration and conflict checks passed')
}

;(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nc-storage-'))
  try {
    await main(root)
  } finally {
    if (path.dirname(path.resolve(root)) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('nc-storage-')) {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
