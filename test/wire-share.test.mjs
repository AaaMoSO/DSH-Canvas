import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, copyFile, rm, writeFile, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import harness from './harness.cjs'

async function installation(t) {
  const base = await realpath(tmpdir())
  const dir = await mkdtemp(join(base, 'canvas-share-'))
  t.after(async () => {
    if (dirname(dir) === base && basename(dir).startsWith('canvas-share-')) await rm(dir, {recursive:true, force:true, maxRetries:3})
  })
  await writeFile(join(dir, 'package.json'), '{"type":"module"}')
  const modules = []
  for (const name of ['wire-archive.js', 'wire-registry.js', 'wire-catalog.js']) {
    const file = join(dir, name)
    await copyFile(new URL('../' + name, import.meta.url), file)
    modules.push(await import(pathToFileURL(file)))
  }
  return Object.assign({}, ...modules)
}

test('creator template shares between installations and reimports without overwriting detached files', async t => {
  const a = await installation(t), b = await installation(t)
  const body = harness.buildFunction(harness.client, 'starterExtension', {crypto})('自制节点')
  const own = await a.installExtension(body)
  await writeFile(join(own.path, 'settings.json'), '{"password":"private"}')
  const archive = await a.exportExtension(own)
  assert.equal(archive.files.length, 4)
  const copy = await b.installExtension(archive)
  const identities = async env => [...(await env.catalog()).types.keys()]
  assert.deepEqual(await identities(a), [own.id + '/main/Echo'])
  assert.deepEqual(await identities(a), await identities(b))
  await b.setExtensionEnabled(copy.id, false)
  assert.deepEqual(await identities(b), [])
  await b.setExtensionEnabled(copy.id, true)
  assert.deepEqual(await identities(a), await identities(b))
  await b.unregisterExtension(copy.id)
  assert.deepEqual(await identities(b), [])
  const local = join(copy.path, 'program.mjs')
  await writeFile(local, 'edited')
  const reinstalled = await b.installExtension(archive)
  assert.notEqual(copy.path, reinstalled.path)
  assert.equal(await readFile(local, 'utf8'), 'edited')
  assert.deepEqual(await identities(a), await identities(b))
})
