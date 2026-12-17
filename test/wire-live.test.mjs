import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, copyFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

// A private catalog keeps the fixture out of the user's node library.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wire-live-'))
  let host
  t.after(async () => {
    await host?.cancelAll()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  for (const file of ['wire.js', 'wire-runtime.js', 'wire-worker.js', 'wire-host.js', 'wire-document.js', 'wire-catalog.js', 'wire-registry.js', 'wire-archive.js', 'workflow-storage.js']) {
    await copyFile(new URL('../' + file, import.meta.url), join(dir, file))
  }
  await writeFile(join(dir,'package.json'), '{"type":"module"}')
  const pack = join(dir,'wire-packs','live')
  await mkdir(pack, { recursive: true })
  await writeFile(join(pack,'pack.json'), JSON.stringify({ nodes: [{ type: 'Live' }] }))
  await writeFile(join(pack,'program.mjs'), `
    export const programs = {
      async Live({ settings, onAction, report }) {
        if (settings.quiet) return
        onAction(async (action, payload) => {
          if (action === 'fail') throw new Error('bad action')
          if (action === 'hang') return new Promise(() => {})
          if (action === 'exit') process.exit(3)
          if (action === 'large') return 'x'.repeat(70000)
          if (action === 'slow') await new Promise(r => setTimeout(r, 30))
          if (action === 'display') { report(payload); return true }
          if (action === 'overflow') { report({data:'x'.repeat(70000)}); return true }
          return { instance: settings.name, action, payload }
        })
        await new Promise(() => {})
      },
    }`)
  const { WireHost } = await import(pathToFileURL(join(dir,'wire-host.js')).href)
  host = new WireHost()
  const nodes = ['a','b','quiet'].map(id => ({ id, type: 'Live', widgets: { name: id, quiet: id === 'quiet' } }))
  const library = { read: async () => ({ revision: 'r', graph: { nodes, links: [] } }) }
  const id = await host.start(library, { home: 'local', workflow: 'fixture', revision: 'r' })
  return { host, id, call: host.call.bind(host, id) }
}

test('live actions route by instance, correlate concurrent replies, and isolate handler errors', async t => {
  const { call } = await fixture(t)
  assert.deepEqual(await Promise.all([call('a','slow',1),call('b','fast',{ x:2 })]), [
    { instance:'a', action:'slow', payload:1 }, { instance:'b', action:'fast', payload:{x:2} },
  ])
  await assert.rejects(call('a','fail'), /bad action/)
  await assert.rejects(call('quiet','echo'), {status:409})
  await assert.rejects(call('unknown','echo'), {status:404})
  await assert.rejects(call('a','large'), {status:400})
  await assert.rejects(call('a','echo','x'.repeat(70000)), {status:413})
  assert.equal((await call('a','echo',false)).payload,false)
})

test('sampled reports keep small JSON snapshots and replace them when text or oversized data arrives', async t => {
  const { host, id, call } = await fixture(t)
  const run = host.state(id)
  async function display(action, payload) {
    const before = run.revision
    await call('a', action, payload)
    for (let i = 0; i < 100 && run.revision === before; i++) await delay(20)
    assert.ok(run.revision > before)
    return run.nodes.a
  }
  const object = { title:'hello', data:[1,2,3] }
  const node = await display('display', object)
  assert.deepEqual(node.result, object)
  assert.equal(node.value, JSON.stringify(object))
  assert.equal((await display('display','plain')).value, 'plain')
  assert.equal(node.result, undefined)
  assert.equal((await display('overflow')).value.length, 1024)
  assert.equal(node.result, undefined)
})

test('network pending limit and cancellation reject pending calls', async t => {
  const { host, id, call } = await fixture(t)
  const held = Array.from({length:32}, () => assert.rejects(call('a','hang'), {status:409}))
  await assert.rejects(call('a','echo'), {status:429})
  host.cancel(id)
  await Promise.all(held)
  await assert.rejects(call('a','echo'), {status:409})
})

test('unexpected worker exit rejects all pending requests', async t => {
  const { call } = await fixture(t)
  await Promise.all(['hang','exit'].map(action => assert.rejects(call('a',action), {status:409})))
})
