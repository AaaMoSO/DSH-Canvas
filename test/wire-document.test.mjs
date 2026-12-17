import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fromWireDocument, toWireDocument, wireCodec } from '../wire-document.js'
import { createWorkflowStorage } from '../workflow-storage.js'

function fixture() {
  const node = (id, x) => ({
    id, type: 'Example', title: 'Example ' + id, origin: 'local:pack', x, y: 20,
    inputs: [{ id: 'i1', name: 'in', type: '*' }], outputs: [{ id: 'o1', name: 'out', type: '*' }],
    widgets: { text: '示例', enabled: false, nested: [1, null] }, mode: 0,
  })
  return {
    nodes: [node('A', 10), node('B', 20)],
    links: [
      { id: 'one', from: ['A', 'o1'], to: ['B', 'i1'], color: 'blue' },
      { id: 'two', from: ['B', 'o1'], to: ['A', 'i1'] },
      { id: 'same', from: ['A', 'i1'], to: ['A', 'o1'] },
      { id: 'fan', from: ['A', 'o1'], to: ['B', 'o1'] },
      { id: 'fan2', from: ['B', 'i1'], to: ['A', 'i1'] },
    ],
    groups: [{ id: 'group-1', nodes: ['A', 'B'] }], extra: { viewport: [1, 2] }, config: { active: true },
  }
}

async function library(t, codec) {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-wire-document-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const publish = (path, data, create) => writeFile(path, data, { flag: create ? 'wx' : 'w' })
  return { dir, store: createWorkflowStorage(dir, 'local', publish, codec) }
}

test('name-based connections round-trip cycles, fan-out, same-side links and self-node edges', () => {
  const graph = fixture()
  graph.nodes[0].program = { source: 'NEVER_PERSIST' }
  const doc = toWireDocument(graph)
  assert.deepEqual(doc.instances[0], { id: 'A', type: 'Example', settings: graph.nodes[0].widgets })
  assert.deepEqual(doc.connections, [
    [['A', 'out'], ['B', 'in']], [['B', 'out'], ['A', 'in']], [['A', 'in'], ['A', 'out']],
    [['A', 'out'], ['B', 'out']], [['B', 'in'], ['A', 'in']],
  ])
  assert.deepEqual(doc.layout.links[0], { id: 'one', color: 'blue' })
  assert.equal('widgets' in doc.layout.nodes[0], false)
  assert.doesNotMatch(JSON.stringify(doc), /NEVER_PERSIST|"graph"/)
  assert.equal(graph.nodes[0].program.source, 'NEVER_PERSIST')
  doc.layout.nodes.reverse()
  assert.deepEqual(fromWireDocument(doc), fixture())
})

test('headless import infers one port per name and stable link IDs', () => {
  const { layout, ...doc } = toWireDocument(fixture())
  const graph = fromWireDocument(doc)
  assert.deepEqual(graph, fromWireDocument(doc))
  assert.equal(graph.nodes[0].inputs.length + graph.nodes[0].outputs.length, 2)
  assert.deepEqual(toWireDocument(graph).connections, doc.connections)
})

test('unfinished nodes round-trip as drafts using port id, with stricter run validation', async t => {
  const { store } = await library(t, wireCodec)
  const graph = fixture()
  graph.nodes[0].type = ''
  graph.nodes[0].outputs[0].name = ''
  assert.deepEqual(wireCodec.encode(graph).connections[0][0], ['A', 'o1'])
  await store.save('draft', { graph }, null)
  const saved = (await store.read('draft')).graph
  assert.deepEqual(saved, graph)
  assert.throws(() => toWireDocument(saved), { status: 400, message: /instance type/ })
  saved.nodes[0].type = 'Test'
  assert.throws(() => toWireDocument(saved), /port name/)
})

test('reject invalid graph endpoints, duplicate names across columns and unsafe metadata', () => {
  for (const [mutate, error] of [
    [g => g.nodes.push(g.nodes[0]), /duplicate instance/],
    [g => { g.nodes[0].inputs[0].name = 'out' }, /duplicate port name/],
    [g => { g.nodes[0].inputs[0].id = 'o1' }, /duplicate port id/],
    [g => { g.links[1].id = 'one' }, /duplicate link id/],
    [g => { g.links[0].to = g.links[0].from }, /itself/],
    [g => g.links.push({ id: 'reverse', from: ['A', 'i1'], to: ['B', 'o1'] }), /duplicate connection/],
    [g => { g.links[0].to = ['A', 'wrong'] }, /unknown port/],
    [g => { g.links[0].to = ['missing', 'i1'] }, /unknown instance/],
    [g => { g.nodes[0].widgets = [] }, /settings/],
    [g => { g.nodes[0].widgets = JSON.parse('{"__proto__":{"evil":true}}') }, /unsafe/],
    [g => { g.nodes[0].x = Infinity }, /JSON/],
  ]) {
    const graph = fixture()
    mutate(graph)
    assert.throws(() => wireCodec.encode(graph), error)
  }
})

test('reject malformed or conflicting wire documents', () => {
  for (const mutate of [
    d => { d.version = 2 }, d => { d.format = 'other' }, d => { d.graph = fixture() },
    d => { d.instances[0].settings = [] }, d => { d.layout.nodes[0].program = { source: 'unsafe' } },
    d => { d.connections[0][0][1] = 'i1' }, d => { d.connections[0] = [] },
    d => { d.layout.links.pop() }, d => { d.layout.nodes[1].id = 'A' },
    d => { d.connections[1] = [...d.connections[0]].reverse() },
    d => { d.layout.nodes[0].outputs[0].name = 'in' },
  ]) {
    const doc = toWireDocument(fixture())
    mutate(doc)
    assert.throws(() => fromWireDocument(doc), /Invalid wire/)
  }
})

test('wire library stores only wire data, keeps CAS and backups through rename and removal', async t => {
  const { store, dir } = await library(t, wireCodec)
  const graph = fixture()
  const first = await store.save('abc', { graph }, null)
  const file = join(dir, 'abc.json')
  const original = await readFile(file, 'utf8')
  const doc = JSON.parse(original)
  assert.deepEqual(doc, toWireDocument(graph))
  assert.equal(doc.format, 'canvas-wire')
  assert.equal(doc.version, 1)
  assert.deepEqual(await store.read('abc'), { ...first, home: 'local', format: doc.format, version: 1, graph })
  assert.equal((await store.list(d => ({ count: d.graph.nodes.length })))[0].count, 2)
  await assert.rejects(store.save('abc', { graph }, 'stale'), { status: 409 })
  graph.links[0].to = ['unknown', 'in']
  await assert.rejects(store.save('abc', { graph }, first.revision), { status: 400 })
  assert.equal(await readFile(file, 'utf8'), original)
  const next = fixture()
  next.nodes[0].widgets.text = 'next'
  const update = await store.save('abc', { graph: next }, first.revision)
  const backups = join(dir, '.history', 'abc')
  const [backup] = await readdir(backups)
  assert.equal(await readFile(join(backups, backup), 'utf8'), original)
  const renamed = await store.rename('abc', 'xyz', update.revision)
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'xyz.json'), 'utf8')), toWireDocument(next))
  assert.deepEqual((await store.read('xyz')).graph, next)
  await store.remove('xyz', renamed.revision)
  assert.deepEqual(await store.list(), [])
})

test('legacy mode stays v4 and wire mode refuses legacy docs without rewriting them', async t => {
  const { store: legacy, dir } = await library(t)
  const graph = fixture()
  await legacy.save('old', { graph, marker: true }, null)
  assert.equal((await legacy.read('old')).version, 4)
  const bare = join(dir, 'bare.json')
  await writeFile(bare, JSON.stringify(graph))
  assert.deepEqual((await legacy.read('bare')).graph, graph)
  const wire = createWorkflowStorage(dir, 'local', () => assert.fail('unexpected write'), wireCodec)
  for (const name of ['old', 'bare']) {
    await assert.rejects(wire.read(name), { status: 422 })
    await assert.rejects(wire.save(name, { graph }, null), { status: 422 })
  }
  assert.ok((await wire.list()).every(row => row.error && row.revision === null))
  assert.equal(await readFile(bare, 'utf8'), JSON.stringify(graph))
  const renamed = await legacy.rename('old', 'new', (await legacy.read('old')).revision)
  assert.deepEqual(await legacy.read('new'), { ...renamed, home: 'local', format: 'node-canvas-workflow', version: 4, graph, marker: true })
})
