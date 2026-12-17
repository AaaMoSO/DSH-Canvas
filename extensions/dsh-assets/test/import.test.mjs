/**
 * Independent regression tests for the DSH Assets "import assets" node program.
 *
 * Every test drives the real exported `run(inputs, ctx)` through a fake HTTP endpoint that
 * implements the *actual* DSH Assets contract (`POST /dsh-assets/action`, `x-dsh-assets: 1`,
 * `{ok, result}` / `{ok:false, error}`) and a temporary directory under `os.tmpdir()`.
 * Nothing touches a real library, a real canvas, a real model or an Agent, and no test writes
 * outside its own temporary directory.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { run } from '../nodes/DSHAssetsImport.mjs'

const NODE_FILE = fileURLToPath(new URL('../nodes/DSHAssetsImport.mjs', import.meta.url))
const ORIGIN = 'http://127.0.0.1:51956'
const originalFetch = globalThis.fetch

function response(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload }
}

/**
 * The smallest server the program talks to. `onAction(body, call)` returns `{result}` for a
 * success, or `{error, status}` for an asset-level failure. Every call is recorded so tests can
 * prove which IDs were touched, in which order, with which headers.
 */
function actionServer(onAction) {
  const calls = []
  const server = async (url, init = {}) => {
    const body = init.body === undefined ? null : JSON.parse(init.body)
    calls.push({ url: String(url), init, body })
    if (!String(url).endsWith('/dsh-assets/action')) {
      return response({ ok: false, error: '未知路由 ' + String(url) }, 404)
    }
    const answer = onAction === undefined ? { result: null } : await onAction(body, calls[calls.length - 1])
    if (answer !== null && typeof answer === 'object' && answer.error !== undefined) {
      return response({ ok: false, error: answer.error }, answer.status ?? 400)
    }
    return response({ ok: true, result: answer?.result ?? null })
  }
  server.calls = calls
  return server
}

function useFetch(server) {
  globalThis.fetch = server
  return () => { globalThis.fetch = originalFetch }
}

function actionBodies(server) {
  return server.calls
    .filter((call) => call.body !== null && call.body !== undefined)
    .map((call) => call.body)
}

function makeCtx(extra = {}) {
  const controller = new AbortController()
  const logs = []
  return {
    origin: ORIGIN,
    signal: controller.signal,
    runId: 'run-1',
    workflow: 'import-workflow',
    home: 'local',
    nodeId: 'node-1',
    config: {},
    workspace: '',
    log: (message) => { logs.push(String(message)) },
    logs,
    controller,
    ...extra,
  }
}

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'dsh-assets-import-'))
}

async function failureMessage(call) {
  try {
    await call()
  } catch (error) {
    return error.message
  }
  throw new Error('预期失败但没有失败')
}

const IMAGE_A = Buffer.from('image-a-bytes')
const IMAGE_B = Buffer.from('image-b-bytes')

test('fixed mode imports the frozen IDs in order and never reads the selection basket', async (t) => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = {
    'img-a': path.join(dir, 'a.png'),
    'img-b': path.join(dir, 'b.png'),
    'txt-a': path.join(dir, 'first.txt'),
    'txt-b': path.join(dir, 'second.md'),
    'doc-a': path.join(dir, 'report.docx'),
  }
  await writeFile(files['img-a'], IMAGE_A)
  await writeFile(files['img-b'], IMAGE_B)
  const catalog = {
    'img-a': { kind: 'image', name: 'a.png' },
    'img-b': { kind: 'image', name: 'b.png' },
    'txt-a': { kind: 'text', name: 'first.txt' },
    'txt-b': { kind: 'prompt', name: 'second.md' },
    'doc-a': { kind: 'document', name: 'report.docx' },
  }
  const texts = { 'txt-a': 'first prompt', 'txt-b': 'second prompt' }
  const server = actionServer((body) => {
    if (body.action === 'basket') return { error: '固定资产不应读取选择篮', status: 500 }
    if (body.action === 'resolve') {
      const meta = catalog[body.id]
      if (meta === undefined) return { error: '未知资产 ' + body.id, status: 400 }
      return { result: { path: files[body.id], asset: { id: body.id, revision: 1, ...meta } } }
    }
    if (body.action === 'text') {
      const value = texts[body.id]
      if (value === undefined) return { error: '不应读取该资产的文本：' + body.id, status: 500 }
      return { result: { text: value, truncated: false } }
    }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    const outputs = await run({
      settings: JSON.stringify({
        libraryId: ' lib1 ', mode: 'fixed', ids: ['img-a', 'txt-a', 'doc-a', 'txt-b', 'img-b'],
      }),
    }, makeCtx())
    assert.equal(outputs.length, 3)
    assert.deepEqual(outputs[0], { images_b64: [IMAGE_A.toString('base64'), IMAGE_B.toString('base64')] })
    assert.equal(outputs[1], 'first prompt\n\nsecond prompt')
    assert.deepEqual(outputs[2], ['img-a', 'txt-a', 'doc-a', 'txt-b', 'img-b'].map((id) => files[id]))
  } finally {
    restore()
  }
  const bodies = actionBodies(server)
  assert.deepEqual(bodies.map((body) => body.action + ':' + (body.id ?? body.op)), [
    'resolve:img-a', 'resolve:txt-a', 'resolve:doc-a', 'resolve:txt-b', 'resolve:img-b',
    'text:txt-a', 'text:txt-b',
  ])
  for (const body of bodies) {
    assert.equal(body.libraryId, 'lib1')
    assert.equal(Object.hasOwn(body, 'version'), false)
  }
  assert.equal(bodies.some((body) => body.action === 'basket'), false)
  assert.equal(server.calls.some((call) => call.url.endsWith('/state')), false)
  assert.equal(server.calls[0].init.headers['x-dsh-assets'], '1')
  assert.equal(server.calls[0].init.method, 'POST')
})

test('basket mode follows the live basket and ignores stale fixed IDs', async (t) => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = {
    'txt-b': path.join(dir, 'basket.txt'),
    'img-b': path.join(dir, 'basket.png'),
    'stale-a': path.join(dir, 'stale.bin'),
    'img-a': path.join(dir, 'a.png'),
  }
  await writeFile(files['img-b'], IMAGE_B)
  await writeFile(files['img-a'], IMAGE_A)
  const catalog = {
    'txt-b': { kind: 'text', name: 'basket.txt' },
    'img-b': { kind: 'image', name: 'basket.png' },
    'stale-a': { kind: 'other', name: 'stale.bin' },
    'img-a': { kind: 'image', name: 'a.png' },
  }
  const server = actionServer((body) => {
    if (body.action === 'basket') {
      return {
        result: { libraryId: 'lib1', ids: ['txt-b', 'img-b'], total: 2, available: 2, count: 2, capacity: 200, revision: 5 },
      }
    }
    if (body.action === 'resolve') {
      const meta = catalog[body.id]
      if (meta === undefined) return { error: '未知资产 ' + body.id, status: 400 }
      return { result: { path: files[body.id], asset: { id: body.id, revision: 2, ...meta } } }
    }
    if (body.action === 'text') {
      if (body.id !== 'txt-b') return { error: '不应读取 ' + body.id, status: 500 }
      return { result: { text: 'from basket', truncated: false } }
    }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    const outputs = await run({
      settings: JSON.stringify({ libraryId: 'lib1', mode: 'basket', ids: ['stale-a', 'img-a'] }),
    }, makeCtx())
    assert.deepEqual(outputs[0], { images_b64: [IMAGE_B.toString('base64')] })
    assert.equal(outputs[1], 'from basket')
    assert.deepEqual(outputs[2], [files['txt-b'], files['img-b']])
  } finally {
    restore()
  }
  const bodies = actionBodies(server)
  assert.deepEqual(bodies.map((body) => body.action + ':' + (body.id ?? body.op)), [
    'basket:state', 'resolve:txt-b', 'resolve:img-b', 'text:txt-b',
  ])
  assert.equal(bodies.some((body) => body.id === 'stale-a' || body.id === 'img-a'), false)
  assert.equal(bodies[0].libraryId, 'lib1')
})

test('binary documents are never text-read and every selected file stays in AGENT_FILES', async (t) => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = {
    notes: path.join(dir, 'notes.md'),
    data: path.join(dir, 'data.json'),
    html: path.join(dir, 'page.html'),
    csv: path.join(dir, 'table.csv'),
    docx: path.join(dir, 'report.docx'),
    pdf: path.join(dir, 'manual.pdf'),
    xlsx: path.join(dir, 'sheet.xlsx'),
    pic: path.join(dir, 'photo.png'),
    prompt: path.join(dir, 'scene.prompt'),
    workflow: path.join(dir, 'graph.workflow'),
  }
  await writeFile(files.pic, IMAGE_A)
  const catalog = {
    notes: { kind: 'text', name: 'notes.md' },
    data: { kind: 'document', name: 'data.json' },
    html: { kind: 'document', name: 'page.html' },
    csv: { kind: 'document', name: 'table.csv' },
    docx: { kind: 'document', name: 'report.docx' },
    pdf: { kind: 'document', name: 'manual.pdf' },
    xlsx: { kind: 'document', name: 'sheet.xlsx' },
    pic: { kind: 'image', name: 'photo.png' },
    prompt: { kind: 'prompt', name: 'scene.prompt' },
    workflow: { kind: 'workflow', name: 'graph.workflow' },
  }
  const texts = {
    notes: 'md text', data: 'json text', html: 'html text', csv: 'csv text',
    prompt: 'prompt text', workflow: 'workflow text',
  }
  const server = actionServer((body) => {
    if (body.action === 'resolve') {
      const meta = catalog[body.id]
      if (meta === undefined) return { error: '未知资产 ' + body.id, status: 400 }
      return { result: { path: files[body.id], asset: { id: body.id, revision: 3, ...meta } } }
    }
    if (body.action === 'text') {
      const value = texts[body.id]
      if (value === undefined) return { error: '不应读取二进制文档：' + body.id, status: 500 }
      return { result: { text: value, truncated: false } }
    }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    const outputs = await run({
      settings: JSON.stringify({
        libraryId: 'lib1', mode: 'fixed',
        ids: ['notes', 'data', 'html', 'csv', 'docx', 'pdf', 'xlsx', 'pic', 'prompt', 'workflow'],
      }),
    }, makeCtx())
    assert.deepEqual(outputs[0], { images_b64: [IMAGE_A.toString('base64')] })
    assert.equal(outputs[1], 'md text\n\njson text\n\nhtml text\n\ncsv text\n\nprompt text\n\nworkflow text')
    assert.deepEqual(outputs[2], ['notes', 'data', 'html', 'csv', 'docx', 'pdf', 'xlsx', 'pic', 'prompt', 'workflow'].map((id) => files[id]))
  } finally {
    restore()
  }
  const textBodies = actionBodies(server).filter((body) => body.action === 'text')
  assert.deepEqual(textBodies.map((body) => body.id), ['notes', 'data', 'html', 'csv', 'prompt', 'workflow'])
  assert.equal(actionBodies(server).filter((body) => body.action === 'resolve').length, 10)
})

test('missing and trashed assets fail with every ID and reason instead of importing a partial set', async () => {
  const server = actionServer((body) => {
    if (body.action === 'resolve') {
      if (body.id === 'gone') return { error: '该资产已移除或不存在', status: 400 }
      if (body.id === 'trashed') {
        return { result: { path: 'D:/A/trashed.bin', asset: { id: 'trashed', name: 'trashed.bin', kind: 'other', trashed: true } } }
      }
      return { result: { path: 'D:/A/ok.bin', asset: { id: body.id, name: 'ok.bin', kind: 'other' } } }
    }
    if (body.action === 'text') return { error: '不应读取文本', status: 500 }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    await assert.rejects(
      () => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['ok', 'gone', 'trashed'] }) }, makeCtx()),
      (error) => {
        assert.match(error.message, /2 项资产不可用/)
        assert.match(error.message, /gone/)
        assert.match(error.message, /该资产已移除或不存在/)
        assert.match(error.message, /trashed/)
        assert.match(error.message, /资产已移入回收站/)
        assert.match(error.message, /请在导入资产节点中重新选择资产/)
        return true
      },
    )
  } finally {
    restore()
  }
  const bodies = actionBodies(server)
  assert.equal(bodies.filter((body) => body.action === 'resolve').length, 3)
  assert.equal(bodies.some((body) => body.action === 'text'), false)
})

test('basket mode reports unavailable basket members and tells the user to refresh', async () => {
  const server = actionServer((body) => {
    if (body.action === 'basket') {
      return { result: { libraryId: 'lib1', ids: ['ok', 'offline'], total: 2, capacity: 200, revision: 9 } }
    }
    if (body.action === 'resolve') {
      if (body.id === 'offline') return { error: '资产离线、已移除或不可用', status: 400 }
      return { result: { path: 'D:/A/ok.bin', asset: { id: body.id, name: 'ok.bin', kind: 'other' } } }
    }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    await assert.rejects(
      () => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'basket' }) }, makeCtx()),
      (error) => {
        assert.match(error.message, /不可用/)
        assert.match(error.message, /offline/)
        assert.match(error.message, /资产离线、已移除或不可用/)
        assert.match(error.message, /请刷新选择篮/)
        return true
      },
    )
  } finally {
    restore()
  }
  assert.equal(actionBodies(server)[0].action, 'basket')
})

test('an empty basket is a clear failure, not an empty import', async () => {
  const server = actionServer((body) => {
    if (body.action === 'basket') {
      return { result: { libraryId: 'lib1', ids: [], total: 0, capacity: 200, revision: 1 } }
    }
    return { error: '未预期到的动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    await assert.rejects(
      () => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'basket' }) }, makeCtx()),
      /选择篮为空/,
    )
  } finally {
    restore()
  }
})

test('a cancelled run reports 已取消 and stops issuing library calls', async () => {
  const controller = new AbortController()
  controller.abort()
  const server = actionServer(() => ({ error: '取消之后不应再调用资产库', status: 500 }))
  const restore = useFetch(server)
  try {
    await assert.rejects(() => run({
      settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['a'] }),
    }, makeCtx({ signal: controller.signal })), /已取消/)
  } finally {
    restore()
  }
  assert.equal(server.calls.length, 0)

  const live = new AbortController()
  const middle = actionServer((body) => {
    if (body.action === 'resolve' && body.id === 'two') live.abort()
    return { result: { path: 'D:/A/' + body.id + '.bin', asset: { id: body.id, name: body.id + '.bin', kind: 'other' } } }
  })
  const restoreMiddle = useFetch(middle)
  try {
    await assert.rejects(() => run({
      settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['one', 'two', 'three'] }),
    }, makeCtx({ signal: live.signal })), /已取消/)
  } finally {
    restoreMiddle()
  }
  assert.equal(actionBodies(middle).filter((body) => body.action === 'resolve').length, 2)
})

test('settings are validated before anything is called and use actionable wording', async () => {
  const server = actionServer(() => ({ error: '不应调用', status: 500 }))
  const restore = useFetch(server)
  try {
    const ctx = makeCtx()
    const messages = [
      await failureMessage(() => run({}, ctx)),
      await failureMessage(() => run({ settings: '{ not json' }, ctx)),
      await failureMessage(() => run({ settings: JSON.stringify({ mode: 'fixed', ids: ['a'] }) }, ctx)),
      await failureMessage(() => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'nope', ids: [] }) }, ctx)),
      await failureMessage(() => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: [] }) }, ctx)),
      await failureMessage(() => run({ settings: { libraryId: 'lib1', mode: 'fixed', ids: ['a'] } }, ctx)),
    ]
    assert.match(messages[0], /设置无法读取/)
    assert.match(messages[1], /设置无法读取/)
    assert.match(messages[2], /选择资源库/)
    assert.match(messages[3], /资产来源/)
    assert.match(messages[4], /固定资产列表为空/)
    assert.match(messages[5], /设置无法读取/)
    for (const message of messages) {
      assert.equal(/JSON|settings|libraryId|ids|库 ID/.test(message), false, message)
    }
    await assert.rejects(
      () => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['a'] }) }, makeCtx({ origin: '' })),
      /画布服务地址/,
    )
  } finally {
    restore()
  }
  assert.equal(server.calls.length, 0)
})

test('an unavailable asset library is reported, never guessed', async () => {
  const restoreFetch = () => { globalThis.fetch = originalFetch }
  globalThis.fetch = async () => { throw new TypeError('fetch failed') }
  try {
    await assert.rejects(
      () => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['a'] }) }, makeCtx()),
      (error) => {
        assert.match(error.message, /资产库不可用/)
        assert.match(error.message, /DSH Assets/)
        assert.match(error.message, /fetch failed/)
        return true
      },
    )
  } finally {
    restoreFetch()
  }

  const missing = async () => response({ ok: false, error: 'not found' }, 404)
  globalThis.fetch = missing
  try {
    await assert.rejects(
      () => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['a'] }) }, makeCtx()),
      /未在此地址响应/,
    )
  } finally {
    restoreFetch()
  }
})

test('a library that rejects a supposedly textual file skips its text but keeps its path', async () => {
  const server = actionServer((body) => {
    if (body.action === 'resolve') {
      return { result: { path: 'D:/A/weird.md', asset: { id: body.id, name: 'weird.md', kind: 'text' } } }
    }
    if (body.action === 'text') return { error: '文件不是 UTF-8 文本', status: 400 }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    const ctx = makeCtx()
    const outputs = await run({
      settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['weird'] }),
    }, ctx)
    assert.deepEqual(outputs[0], { images_b64: [] })
    assert.equal(outputs[1], '')
    assert.deepEqual(outputs[2], ['D:/A/weird.md'])
    assert.equal(ctx.logs.some((line) => /跳过非文本内容/.test(line)), true)
  } finally {
    restore()
  }
})

test('truncated text is imported with a log warning instead of failing the run', async () => {
  const server = actionServer((body) => {
    if (body.action === 'resolve') {
      return { result: { path: 'D:/A/big.txt', asset: { id: body.id, name: 'big.txt', kind: 'text' } } }
    }
    if (body.action === 'text') return { result: { text: 'long but bounded', truncated: true } }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    const ctx = makeCtx()
    const outputs = await run({
      settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['big'] }),
    }, ctx)
    assert.equal(outputs[1], 'long but bounded')
    assert.equal(ctx.logs.some((line) => /2 MiB/.test(line)), true)
  } finally {
    restore()
  }
})

test('an image whose real file cannot be read fails with the exact path', async () => {
  const server = actionServer((body) => {
    if (body.action === 'resolve') {
      return { result: { path: path.join(os.tmpdir(), 'dsh-assets-import-missing.png'), asset: { id: body.id, name: 'missing.png', kind: 'image' } } }
    }
    return { error: '未知动作 ' + body.action, status: 500 }
  })
  const restore = useFetch(server)
  try {
    await assert.rejects(
      () => run({ settings: JSON.stringify({ libraryId: 'lib1', mode: 'fixed', ids: ['missing'] }) }, makeCtx()),
      (error) => {
        assert.match(error.message, /读取原件失败/)
        assert.match(error.message, /dsh-assets-import-missing\.png/)
        return true
      },
    )
  } finally {
    restore()
  }
})

test('the program imports only node: builtins so it can be pinned as frozen source', async () => {
  const source = await readFile(NODE_FILE, 'utf8')
  const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
  assert.ok(specifiers.length > 0)
  for (const specifier of specifiers) assert.equal(specifier.startsWith('node:'), true, specifier)
  assert.equal(/\brequire\(/.test(source), false)
  assert.match(source, /export async function run\(inputs, ctx\)/)
})
