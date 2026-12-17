import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'nc-registry-'))
  const file = rel => path.join(root, rel)
  const put = async (rel, text) => {
    await mkdir(path.dirname(file(rel)), { recursive: true })
    await writeFile(file(rel), text)
  }
  const cleanups = []
  t.after(async () => {
    for (const dispose of cleanups.reverse()) await dispose()
    if (path.dirname(root) === path.resolve(tmpdir()) && path.basename(root).startsWith('nc-registry-')) await rm(root, { recursive: true, force: true })
  })
  for (const name of ['index.js','wire-host.js','wire-document.js','wire-catalog.js','wire-registry.js','wire-archive.js','workflow-storage.js']) {
    await copyFile(new URL('../' + name, import.meta.url), file(name))
  }
  await put('package.json', '{"type":"module"}')
  const plugin = await import(pathToFileURL(file('index.js')))
  let handler
  plugin.apply({ effect(fn) { const clean = fn(); if (clean) cleanups.push(clean) }, webServer: { register(options) { handler = options.handler } } })
  async function request(method, url, body, expected = 200) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    Object.assign(req, { method, url: '/node-canvas/' + url })
    const response = await new Promise(resolve => handler(req, {
      writeHead(status) { this.status = status }, end(data) { resolve({ status: this.status, data }) },
    }))
    assert.equal(response.status, expected, `${method} ${url} ${response.data}`)
    return JSON.parse(response.data)
  }
  return { file, put, request, plugin }
}

const host = `import { appendFileSync } from 'node:fs'
export function setup(api) {
  api.route('GET', '/probe', () => ({ version: api.apiVersion }))
  return () => appendFileSync(api.rootDir + '/disposed.txt', 'x')
}`

test('unified order and disabled state persist, retired adapters never run', async t => {
  const { file, put, request } = await fixture(t)
  await put('wire-packs/demo/pack.json', '{"name":"Demo","nodes":[]}')
  await put('wire-packs/demo/program.mjs', '')
  for (const id of ['mixed','comfyui']) {
    await put(`extensions/${id}/extension.json`, '{"client":"./client.mjs"}')
    await put(`extensions/${id}/host.mjs`, 'throw Error("should not load")')
    await put(`extensions/${id}/settings.json`, '{"key":1}')
    await request('GET', `ext/${id}/probe`, undefined, 404)
    await request('POST', 'extensions/enabled', { id, enabled: true }, 409)
    await request('DELETE', 'extensions/' + id, undefined, 409)
    assert.equal(await readFile(file(`extensions/${id}/settings.json`),'utf8'), '{"key":1}')
  }
  const { extensions } = await request('GET','extensions')
  assert.equal(extensions.filter(e => e.retired && !e.enabled && !e.removable && !e.client).length, 2)
  assert.equal(extensions.find(e => e.id === 'wire-demo').name, 'Demo')
  assert.equal((await request('GET','wire/packs')).packs.length, 1)
  await Promise.all([request('POST','extensions/enabled',{ id:'wire-demo', enabled:false }), request('PUT','extensions/order',{order:['mixed']})])
  const fresh = await import(pathToFileURL(file('wire-registry.js')).href + '?fresh')
  const dirs = await fresh.extensionDirs()
  assert.equal(dirs.get('wire-demo').enabled, false)
  assert.equal([...dirs.keys()][0], 'mixed')
  assert.equal((await request('GET','wire/packs')).packs.length, 0)
})

test('remove and restore bundled nodes and host features without changing files or identities', async t => {
  const { file, put, request, plugin } = await fixture(t)
  await put('wire-packs/demo/pack.json', '{"name":"Demo","nodes":[{"type":"Echo"}]}')
  await put('wire-packs/demo/program.mjs', 'export const programs = { Echo() {} }')
  await put('extensions/cards/extension.json', '{"name":"Cards"}')
  await put('extensions/cards/host.mjs', host)
  await put('extensions/cards/settings.json', '{"size":37}')
  const before = (await request('GET','wire/packs')).packs
  assert.equal(before[0].nodes[0].type, 'Echo')
  const list = await request('GET','extensions')
  assert.equal(list.extensions.length, 2)
  assert.ok(list.extensions.every(e => e.removable))
  await request('GET','ext/cards/probe')
  await request('POST','extensions/enabled',{id:'wire-demo',enabled:false})
  await request('DELETE','extensions/wire-demo')
  await request('DELETE','extensions/cards')
  assert.deepEqual(plugin.hostExtensionIds(),[])
  await request('GET','ext/cards/probe',undefined,404)
  assert.deepEqual((await request('GET','wire/packs')).packs,[])
  const after = await request('GET','extensions')
  assert.deepEqual(after.extensions,[])
  assert.deepEqual(after.removedBuiltins.map(e=>e.id).sort(),['cards','wire-demo'])
  const fresh = await import(pathToFileURL(file('wire-registry.js')).href + '?restart')
  assert.equal((await fresh.extensionDirs()).size, 0)
  await request('POST','extensions/restore',{id:'../cards'},404)
  await request('POST','extensions',{path:file('wire-packs/demo')},409)
  for (const id of ['wire-demo','cards']) {
    const restored = (await request('POST','extensions/restore',{id})).extension
    assert.ok(restored.enabled && restored.removable)
  }
  assert.deepEqual((await request('GET','extensions')).removedBuiltins,[])
  assert.deepEqual((await request('GET','wire/packs')).packs,before)
  assert.equal((await request('GET','ext/cards/probe')).version,2)
  assert.equal(await readFile(file('extensions/cards/settings.json'),'utf8'),'{"size":37}')
  assert.equal((await fresh.extensionDirs()).size,2)
})

test('upload, host disable, archive round trip, and non-destructive unregister', async t => {
  const { file, request, plugin } = await fixture(t)
  const id = '中文.demo', key = encodeURIComponent(id)
  const body = { files: [
    {path:'extension.json',text:JSON.stringify({ id, name:'Example', icon:'./icon.png', client:'./client.mjs' })},
    {path:'host.mjs',text:host}, {path:'icon.png',base64:'AP8='}, {path:'client.mjs',text:'export {}'},
  ] }
  const { extension } = await request('POST','extensions',body)
  assert.equal(extension.id, id)
  assert.ok(extension.removable && extension.enabled && path.isAbsolute(extension.path))
  await request('POST','extensions',body,409)
  await request('PUT',`extensions/settings?id=${key}`,{values:{token:'secret'}})
  assert.equal((await request('GET',`ext/${key}/probe`)).version,2)
  await request('POST','extensions/enabled',{id,enabled:false})
  assert.deepEqual(plugin.hostExtensionIds(),[])
  assert.equal(await readFile(path.join(extension.path,'disposed.txt'),'utf8'),'x')
  await request('GET',`ext/${key}/probe`,undefined,404)
  await request('GET',`extension-file?id=${key}&path=client.mjs`,undefined,404)
  await request('POST','extensions/enabled',{id,enabled:true})
  await request('GET',`extension-file?id=${key}&path=settings.json`,undefined,400)
  await request('GET',`ext/${key}/probe`)
  const { archive } = await request('GET',`extensions/export?id=${key}`)
  assert.equal(archive.version,1)
  assert.equal(archive.format,'canvas-extension')
  assert.deepEqual(archive.files.map(f=>f.path).sort(),body.files.map(f=>f.path).sort())
  await request('DELETE','extensions/'+key)
  assert.equal(await readFile(path.join(extension.path,'disposed.txt'),'utf8'),'xx')
  assert.equal(await readFile(path.join(extension.path,'host.mjs'),'utf8'),host)
  assert.equal((await request('GET','extensions')).extensions.length,0)
  const next = (await request('POST','extensions',archive)).extension
  assert.equal(next.id,id)
  assert.notEqual(extension.path,next.path)
  assert.deepEqual(await readFile(path.join(next.path,'icon.png')),Buffer.from([0,255]))
})

test('linked directories and old uploaded files survive unregister, exclude private data and links', async t => {
  const { file, put, request } = await fixture(t)
  const dir = file('extensions/legacy-folder')
  await put('extensions/legacy-folder/extension.json','{"name":"Legacy"}')
  await put('extensions.json', JSON.stringify({ extensions:[{id:'old',origin:'upload',path:dir}], order:['old'], other:42 }))
  await request('DELETE','extensions/old')
  assert.deepEqual((await request('GET','extensions')).extensions,[])
  assert.equal(JSON.parse(await readFile(file('extensions.json'))).other,42)
  await put('example/pack.json','{"nodes":[]}')
  await put('example/program.mjs','export {}')
  for (const rel of ['settings.json','config.json','workflows/test.mjs','output.png','node_modules/lib/index.js','.hidden/key.js','other.json']) await put('example/'+rel,'private')
  await put('outside/other.mjs','private')
  await symlink(file('outside'),file('example/link'),process.platform==='win32'?'junction':'dir')
  await request('POST','extensions',{path:file('example')})
  const { archive } = await request('GET','extensions/export?id=example')
  assert.deepEqual(archive.files.map(f=>f.path).sort(),['pack.json','program.mjs'])
  await request('GET','extension-file?id=example&path=link/other.mjs',undefined,404)
  await request('DELETE','extensions/example')
  assert.equal(await readFile(file('example/program.mjs'),'utf8'),'export {}')
  assert.equal((await request('POST','extensions',archive)).extension.id,'example')
  for (const invalid of ['../bad.js','C:/bad.js','config.json','settings.json','host.mjs:stream.js','.git/a.js','NUL.js']) {
    await request('POST','extensions',{name:'bad',files:[{path:'pack.json',text:'{}'},{path:invalid,text:''}]},400)
  }
  await request('POST','extensions',{name:'bad',files:[{path:'pack.json',base64:'invalid!!'}]},400)
  await request('POST','extensions',{name:'bad',files:[{path:'pack.json',text:'{}'},{path:'PACK.json',text:'{}'}]},409)
})
