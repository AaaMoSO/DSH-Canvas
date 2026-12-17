// No real server, process launch, model files, user config or workflow. Only SaveImage writes,
// inside a fresh test directory. Run as one process via the standard test runner.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { client, sourceOf, buildFunction } = require('./harness.cjs')
const selfContained = buildFunction(client, 'sourceIsSelfContained', {
  sourceModuleSpecifiers: buildFunction(client, 'sourceModuleSpecifiers', {}),
})
function source(name) {
  const pack = name === 'SaveImage' ? 'comfyui-core' : 'comfyui-sdcpp'
  return sourceOf(`packs/${pack}/nodes/${name}.mjs`)
}
const moduleOf = text => import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'))
const ctx = (config, signal = new AbortController().signal) => ({ config, signal, log() {} })
const response = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
const refused = () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

async function saveTests(dir) {
  const save = (await moduleOf(source('SaveImage'))).run
  const defs = JSON.parse(sourceOf('packs/comfyui-core/pack.json')).nodes.find(n => n.type === 'SaveImage')
  assert.deepEqual(defs.outputs.map(n => [n.name, n.type]), [['images', 'IMAGE'], ['file_path', 'STRING'], ['files', 'AGENT_FILES']])
  const images = { images_b64: [image, image] }
  const write = filename_prefix => save({ images, filename_prefix }, ctx({ outputDir: dir }))
  const batch = 'batch/%batch_num%/pic_%batch_num%_%width%x%height%'
  const [output, file, files] = await write(batch)
  assert.equal(output, images)
  assert.equal(file, files[0])
  assert.equal(files[0], path.join(dir, 'batch', '0', 'pic_0_1x1_00001_.png'))
  assert.equal(files[1], path.join(dir, 'batch', '1', 'pic_1_1x1_00001_.png'))
  await fs.writeFile(file, 'previous')
  const second = await write(batch)
  assert.equal(second[1], path.join(dir, 'batch', '0', 'pic_0_1x1_00002_.png'))
  assert.equal(await fs.readFile(file, 'utf8'), 'previous')
  const results = await Promise.all(Array.from({ length: 12 }, () => write('concurrent')))
  const names = results.flatMap(result => result[2])
  assert.equal(new Set(names).size, 24)
  for (const name of names) assert.equal((await fs.readFile(name)).toString('base64'), image)
  await assert.rejects(write('../outside'), /输出目录之外/)
  await assert.rejects(save({ images }, ctx({ outputDir: dir }, AbortSignal.abort())), /abort/i)
}

async function serviceTests(root) {
  const config = { sdCppRoot: root }
  const requests = []
  let mock
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(url).pathname
    const body = init.body && JSON.parse(init.body)
    requests.push(endpoint)
    return mock(endpoint, body, init)
  }
  const sampler = (await moduleOf(source('SDCppKSampler'))).run
  const upscale = (await moduleOf(source('SDCppUpscale'))).run
  let spawned = 0, killed = 0
  globalThis.mockSpawn = () => {
    spawned++
    return { pid: 47, exitCode: null, signalCode: null, on() {}, unref() {}, kill() { killed++; return true } }
  }
  const fakeLoader = source('SDCppLoadModel')
    .replace("import { spawn } from 'node:child_process'", 'const spawn = globalThis.mockSpawn')
    .replace("import { closeSync, existsSync, openSync } from 'node:fs'", 'const closeSync = () => {}, existsSync = () => true, openSync = () => 3')
  assert.ok(!fakeLoader.includes('node:child_process'))
  const load = (await moduleOf(fakeLoader)).run
  let active
  const sampled = []
  const run = model => ({ model, seed_source: { seeds: [1, 2] } })
  const completed = { status: 'completed', result: { images: [{ b64_json: image }] } }
  mock = (route, body) => {
    if (route.endsWith('/load')) active = body
    if (route.endsWith('/img_gen')) {
      sampled.push(active)
      active = null
      return response({ id: 'a', poll_url: '/jobs/a' })
    }
    return response(route === '/jobs/a' ? completed : { status: 'ready' })
  }
  const [a] = await load({ diffusion_model: 'a' }, ctx(config))
  const [b] = await load({ diffusion_model: 'b' }, ctx(config))
  assert.equal(active.models.diffusion_model, 'b')
  assert.equal((await sampler(run(a), ctx(config)))[0].images_b64.length, 2)
  await sampler(run(b), ctx(config))
  assert.deepEqual(sampled.map(item => item.models.diffusion_model), ['a', 'a', 'b', 'b'])
  assert.deepEqual(sampled[0], { recipe: a.recipe, models: a.models })
  assert.equal(spawned, 0)
  mock = route => route.endsWith('/status') ? response({}) : response({ error: 'busy' }, 503)
  await assert.rejects(load({}, ctx(config)), /HTTP 503/)
  await assert.rejects(sampler(run(a), ctx(config)), /HTTP 503/)
  mock = () => { throw new DOMException('slow', 'TimeoutError') }
  await assert.rejects(load({}, ctx(config)), /TIMEOUT/)
  await assert.rejects(upscale({ image: { images_b64: [image] }, upscaler: 'fake' }, ctx(config)), /TIMEOUT/)
  assert.equal(spawned, 0)
  const startup = new AbortController()
  mock = () => { if (spawned) startup.abort(); return refused() }
  await assert.rejects(load({}, ctx(config, startup.signal)), /abort/i)
  assert.equal(spawned, 1)
  assert.equal(killed, 1)
  mock = route => route.endsWith('/load') ? refused() : response({})
  await assert.rejects(load({}, ctx(config)), /ECONNREFUSED/)
  assert.equal(spawned, 1)
  assert.equal(killed, 1)
  let loads = 0
  mock = route => route.endsWith('/load') && ++loads === 1 ? response({ error: 'unknown recipe' }, 400) : response({})
  await load({}, ctx(config))
  assert.equal(loads, 2)
  assert.ok(requests.at(-2).endsWith('/refresh'))
  const job = (poll, cancel = () => response({})) => route => {
    if (route.endsWith('/load')) return response({})
    if (route.endsWith('/img_gen')) return response({ id: 'a', poll_url: '/jobs/a' })
    if (route === '/jobs/a/cancel') return cancel()
    assert.equal(route, '/jobs/a')
    return poll()
  }
  mock = job(() => response({ ...completed, status: 'failed', error: 'model failure' }))
  await assert.rejects(sampler(run(a), ctx(config)), /model failure/)
  assert.equal(requests.at(-1), '/jobs/a')
  mock = job(() => response({}, 404))
  await assert.rejects(sampler(run(a), ctx(config)), /404/)
  const race = new AbortController()
  mock = route => {
    if (route.endsWith('/img_gen')) {
      race.abort()
      return response({ id: 'b', poll_url: '/jobs/b' })
    }
    return response({})
  }
  await assert.rejects(sampler(run(b), ctx(config, race.signal)), /abort/i)
  assert.equal(requests.at(-1), '/jobs/b/cancel')
  const user = new AbortController()
  const logs = []
  mock = job(() => { user.abort(); return response({ status: 'running' }) }, () => response({}, 503))
  await assert.rejects(sampler(run(a), { ...ctx(config, user.signal), log: m => logs.push(m) }), /abort/i)
  assert.equal(requests.at(-1), '/jobs/a/cancel')
  assert.match(logs.at(-1), /取消请求失败.*503/)
  const expired = (await moduleOf(source('SDCppKSampler').replace('const JOB_TIMEOUT = 1_800_000', 'const JOB_TIMEOUT = 0'))).run
  mock = job(() => assert.fail('deadline passed before first poll'))
  await assert.rejects(expired(run(a), ctx(config)), /采样超时/)
  assert.equal(requests.at(-1), '/jobs/a/cancel')
  const retry = (await moduleOf(source('SDCppKSampler').replace('const POLL_INTERVAL = 1200', 'const POLL_INTERVAL = 1'))).run
  let attempts = 0
  mock = job(() => { attempts++; return response({}, 503) })
  await assert.rejects(retry(run(a), ctx(config)), /HTTP 503/)
  assert.equal(attempts, 3)
  assert.equal(requests.at(-1), '/jobs/a/cancel')
}

async function main() {
  for (const type of ['SaveImage', 'SDCppLoadModel', 'SDCppKSampler', 'SDCppUpscale']) {
    assert.ok(selfContained(source(type)), type + ' must remain pinnable')
    assert.equal(typeof (await moduleOf(source(type))).run, 'function')
  }
  const prefix = path.join(os.tmpdir(), 'nc-images-')
  const dir = await fs.mkdtemp(prefix)
  const originalFetch = globalThis.fetch
  try {
    await saveTests(dir)
    await serviceTests(dir)
    console.log('image safety: pinned modules, outputs, concurrent writes, service ownership, model switching, retries and cancellation passed')
  } finally {
    globalThis.fetch = originalFetch
    delete globalThis.mockSpawn
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(dir).startsWith('nc-images-'))
    await fs.rm(dir, { force: true, recursive: true, maxRetries: 3 })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
