import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

// Keep every module and registered directory private, including registry changes.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wire-multipack-'))
  let host
  t.after(async () => {
    await host?.cancelAll()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  for (const file of ['wire.js', 'wire-runtime.js', 'wire-worker.js', 'wire-host.js', 'wire-document.js', 'wire-catalog.js', 'workflow-storage.js', 'wire-registry.js', 'wire-archive.js']) {
    await copyFile(new URL('../' + file, import.meta.url), join(dir, file))
  }
  await writeFile(join(dir, 'package.json'), '{"type":"module"}')
  const load = file => import(pathToFileURL(join(dir, file)).href)
  const { setExtensionEnabled, installExtension, unregisterExtension } = await load('wire-registry.js')
  const { catalog } = await load('wire-catalog.js')
  const { WireHost } = await load('wire-host.js')
  host = new WireHost()
  async function register(id, path = join(dir, 'extensions', id)) {
    await mkdir(path, { recursive: true })
    return path
  }
  return { dir, setExtensionEnabled, installExtension, unregisterExtension, catalog, register, host }
}

const json = (dir, name, data) => writeFile(join(dir, name), JSON.stringify(data))
const node = { type: 'Echo', view: true, ports: [{ name: 'line' }] }
async function pack(dir, definition = {}, program = '() => {}', view = 'ok') {
  await mkdir(dir, { recursive: true })
  await json(dir, 'pack.json', { nodes: [node], ...definition })
  await writeFile(join(dir, 'program.mjs'), `export const programs = { Echo: ${program} }`)
  await writeFile(join(dir, 'view.mjs'), `export const views = { Echo: () => ${JSON.stringify(view)} }`)
}

const request = { workflow: 'test', revision: '1', home: 'local' }
async function run(host, library) {
  const id = await host.start(library, request)
  const state = host.state(id)
  for (let i = 0; i < 200 && state.status === 'running'; i++) await delay(20)
  return state
}

test('same local type in root and child resolves to distinct programs and views across a wire', async t => {
  const { register, dir, setExtensionEnabled, installExtension, unregisterExtension, catalog, host } = await fixture(t)
  const root = await register('drawing', join(dir, 'external'))
  await json(root, 'extension.json', { id: 'drawing', packs: ['tools/child', 'third'] })
  await installExtension({ path: root })
  await pack(root, { source: 'One' }, `async ({ports, report}) => {
    await ports.line[0].send('hello'); report(await ports.line[0].receive())
  }`, 'sender')
  await pack(join(root, 'tools', 'child'), { id: 'reply', sources: [' Two ', 'Two', 'Three'] }, `async ({ports}) => {
    await ports.line[0].send('reply:' + await ports.line[0].receive())
  }`, 'receiver')
  await pack(join(root, 'third'))
  const { packs, views, types } = await catalog()
  assert.deepEqual(packs.map(p => p.id), ['drawing/main', 'drawing/reply', 'drawing/third'])
  assert.deepEqual(packs.map(p => p.sources), [['One'], ['Two','Three'], []])
  for (const [i, p] of packs.entries()) {
    const def = p.nodes[0]
    assert.equal(p.extension, 'drawing')
    assert.equal(def.type, p.id + '/Echo')
    assert.equal(def.localType, 'Echo')
    assert.equal(types.get(def.type).localType, 'Echo')
    assert.ok(def.viewVersion)
    const module = await import(views.get(p.id))
    assert.equal(module.views[def.localType](), ['sender', 'receiver', 'ok'][i])
  }
  const nodes = packs.slice(0, 2).map((p, i) => ({ id: String(i), type: p.nodes[0].type, inputs: [{ id: 'port', name: 'line' }] }))
  const graph = { nodes, links: [{ id: 'edge', from: ['0', 'port'], to: ['1', 'port'] }] }
  const library = { read: async () => ({ graph, revision: '1' }) }
  const state = await run(host, library)
  assert.equal(state.status, 'done', state.error)
  assert.equal(state.nodes['0'].value, 'reply:hello')
  await setExtensionEnabled('drawing', false)
  assert.equal((await catalog()).views.size, 0)
  await assert.rejects(host.start(library, request), /drawing\/main\/Echo/)
  await setExtensionEnabled('drawing', true)
  assert.equal((await run(host, library)).nodes['0'].value, 'reply:hello')
  await json(root, 'extension.json', { packs: ['third'] })
  await assert.rejects(host.start(library, request), /drawing\/reply\/Echo/)
  await unregisterExtension('drawing')
  assert.equal((await catalog()).types.size, 0)
})

test('pure root and zero packs, legacy IDs, retired entries, and no unqualified fallback', async t => {
  const { register, dir, setExtensionEnabled, catalog, host } = await fixture(t)
  await pack(await register('wire-other'), { id: 'local', legacy: true })
  await pack(await register('wire-demo', join(dir, 'wire-packs', 'demo')))
  await pack(await register('mixed'))
  await json(await register('empty'), 'extension.json', { packs: [] })
  const old = await register('old')
  await mkdir(join(old, 'nodes'))
  await json(old, 'pack.json', { nodes: [node] })
  const { packs, types } = await catalog()
  assert.deepEqual(packs.map(p => p.id).sort(), ['wire-demo', 'wire-other/local'])
  assert.deepEqual([...types.keys()].sort(), ['Echo', 'wire-other/local/Echo'])
  await setExtensionEnabled('wire-demo', false)
  const library = { read: async () => ({ graph: { nodes: [{ id: 'a', type: 'Echo' }], links: [] }, revision: '1' }) }
  await assert.rejects(host.start(library, request), /未安装端点程序 Echo/)
})

test('an invalid sibling never replaces a pack or publishes a partial registration', async t => {
  const { register, catalog } = await fixture(t)
  const root = await register('test')
  await json(root, 'extension.json', { packs: ['ok', 'bad', 'dup', 'spoof', 'absent', 'broken'] })
  await pack(join(root, 'ok'))
  await pack(join(root, 'bad'), { nodes: [node, node] })
  await pack(join(root, 'dup'), { id: 'ok', nodes: [{ type: 'Extra' }] })
  await pack(join(root, 'spoof'), { nodes: [{ type: 'test/ok/Echo' }] })
  await mkdir(join(root, 'broken'))
  await json(join(root, 'broken'), 'pack.json', { nodes: [node] })
  const { types, views, packs } = await catalog()
  assert.deepEqual([...types.keys()], ['test/ok/Echo'])
  assert.deepEqual([...views.keys()], ['test/ok'])
  assert.equal(packs.filter(p => p.error).length, 5)
  assert.equal(new Set(packs.map(p => p.id)).size, packs.length)
})

test('reject traversal, absolute paths, drive syntax and directory links before loading a pack', async t => {
  const { dir, register, catalog } = await fixture(t)
  const root = await register('bad')
  const outside = join(dir, 'extensions', '.outside')
  await pack(outside)
  await symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  const paths = ['../.outside', '..\\.outside', outside, '/outside', 'C:outside', 'link', '', null]
  await json(root, 'extension.json', { packs: paths })
  const { packs, types, views } = await catalog()
  assert.equal(packs.filter(p => p.error).length, paths.length)
  assert.equal(types.size, 0)
  assert.equal(views.size, 0)
})
