import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { WireHost } from '../wire-host.js'
import { wireCodec } from '../wire-document.js'
import { createWorkflowStorage } from '../workflow-storage.js'
import { catalog } from '../wire-catalog.js'

async function setup(t, types, edges, settings = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'nc-wire-test-'))
  const host = new WireHost()
  t.after(async () => { await host.cancelAll(); await rm(dir, { recursive: true, force: true }) })
  const store = createWorkflowStorage(dir, 'local', (file, bytes) => writeFile(file, bytes), wireCodec)
  const defs = (await catalog()).packs.flatMap(pack => pack.nodes)
  const nodes = types.map((type, i) => {
    const def = defs.find(n => n.type === type)
    const ports = (items, side) => items.filter(p => !p.widget).map(p => ({ id: side + p.name, name: p.name, type: p.type }))
    return { id: String(i), type, x: i*200, y: 50, mode: 0, origin: 'local:wire-basic', widgets: settings[i] || {},
      inputs: ports(def.inputs, 'i:'), outputs: ports(def.outputs, 'o:') }
  })
  const links = edges.map(([from, to], i) => ({ id:'l'+i, from, to }))
  const { revision } = await store.save('test', { graph: { nodes, links } }, null)
  const raw = JSON.parse(await readFile(join(dir,'test.json'), 'utf8'))
  assert.equal(raw.format, 'canvas-wire')
  assert.equal(raw.connections.length, links.length)
  const request = { home:'local', workflow:'test', revision }
  return { host, store, request, raw }
}
async function until(host, id, check) {
  for (let i=0; i<250; i++) {
    const run = host.state(id)
    if (check(run)) return run
    if (run.status === 'error') throw new Error(run.error)
    await delay(20)
  }
  assert.fail(JSON.stringify(host.state(id)))
}
test('opposite drawing order, one physical wire, reply back to the sender', async t => {
  const { host, store, request, raw } = await setup(t, ['WireAsk','WireReply'], [[['1','i:通道'],['0','o:通道']]], [{内容:'ping'},{前缀:'pong '}])
  assert.equal(raw.instances[0].settings.内容,'ping')
  await assert.rejects(host.start(store, {...request, revision:'bad'}), {status:409})
  await assert.rejects(host.start(store, {...request, prompt:{}}), {status:400})
  const id = await host.start(store, request)
  const run = await until(host,id,r=>r.status==='done')
  assert.equal(run.nodes[0].value,'pong ping')
  assert.equal(run.nodes[1].value,'ping')
})
test('feedback on one instance remains active, cancellation releases the network', async t => {
  const { host, store, request } = await setup(t, ['WireRelay'], [[['0','i:接收'],['0','o:转发']]], [{初始消息:'go',间隔毫秒:10}])
  const id = await host.start(store,request)
  await assert.rejects(host.start(store,request), {status:409})
  await until(host,id,r=>r.nodes[0].value?.includes('go'))
  assert.equal(host.cancel(id),true)
  await until(host,id,r=>r.status==='cancelled')
  assert.equal(host.cancel(id),false)
  const next = await host.start(store, request)
  await host.cancelAll()
  assert.equal(host.state(next).status,'cancelled')
})
test('fan-out to observers and concurrent delivery', async t => {
  const { host, store, request } = await setup(t,['WirePulse','WireWatch','WireWatch'],[[['0','o:计数'],['1','i:数据']],[['2','i:数据'],['0','o:计数']]], [{间隔毫秒:10}])
  const id = await host.start(store,request)
  await until(host,id,r=>Number(r.nodes[2].value)>1 && Number(r.nodes[1].value)>1)
})
test('missing connection yields a readable program error', async t => {
  const { host,store,request } = await setup(t,['WireAsk'],[])
  const id = await host.start(store,request)
  const run = await until(host,id,r=>r.status==='error')
  assert.match(run.error,/通道/)
})
