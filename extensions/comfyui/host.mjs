/**
 * Host side of the ComfyUI extension.
 *
 * Two capabilities live here:
 *   POST /convert   – turn a ComfyUI custom-node Python folder into a pack.json
 *   GET  /nodes     – ComfyUI's own `/object_info`, mapped to canvas node shapes
 *   POST /run       – submit a compiled prompt and follow it through `/history`
 *   POST /interrupt – cancel a specific prompt submitted by this host
 *
 * The canvas core knows nothing about any of this: it calls the routes the extension
 * registered, under `/node-canvas/ext/comfyui/…`.
 */
import { execFile, spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { registerWorkflows } from './workflows.mjs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CONVERTER = path.join(HERE, 'tools', 'pack-from-python.mjs')
const SETTINGS = path.join(HERE, 'settings.json')
const WIDGET_TYPES = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN'])

async function settings() {
  try {
    const raw = JSON.parse(await readFile(SETTINGS, 'utf8'))
    return raw !== null && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

async function baseUrl() {
  const config = await settings()
  const url = typeof config.comfyuiUrl === 'string' && config.comfyuiUrl !== ''
    ? config.comfyuiUrl
    : 'http://127.0.0.1:8188'
  return url.replace(/\/+$/, '')
}

async function request(method, pathname, body, endpoint) {
  const base = endpoint ?? await baseUrl()
  const config = await settings()
  const timeout = typeof config.timeoutMs === 'number' && config.timeoutMs > 0 ? config.timeoutMs : 30_000
  let response
  try {
    response = await fetch(base + pathname, {
      method,
      headers: body === undefined
        ? { accept: 'application/json' }
        : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
  } catch (error) {
    throw new Error('ComfyUI 未响应（' + base + '）：' + (error instanceof Error ? error.message : String(error)))
  }
  const text = await response.text()
  let payload = null
  try {
    payload = text.trim() === '' ? null : JSON.parse(text)
  } catch {
    payload = { raw: text.slice(0, 400) }
  }
  if (response.ok !== true) {
    const detail = payload?.error?.message ?? payload?.error ?? payload?.raw ?? text.slice(0, 400)
    throw new Error('ComfyUI 拒绝了请求：' + String(detail).slice(0, 600))
  }
  return payload
}

/** One object_info input spec → the canvas' input shape. */
function mapInput(name, item) {
  if (Array.isArray(item) !== true) return null
  const spec = item[0]
  const opts = item[1] !== null && typeof item[1] === 'object' ? item[1] : {}
  const input = { name }
  if (Array.isArray(spec)) {
    input.type = 'COMBO'
    input.options = spec.map((value) => String(value))
    input.widget = opts.forceInput !== true
  } else {
    const type = String(spec)
    input.type = type
    input.widget = WIDGET_TYPES.has(type) && opts.forceInput !== true
  }
  if (opts.default !== undefined && opts.default !== null) input.default = opts.default
  if (typeof opts.min === 'number') input.min = opts.min
  if (typeof opts.max === 'number') input.max = opts.max
  if (typeof opts.step === 'number') input.step = opts.step
  if (opts.multiline === true) input.multiline = true
  if (typeof opts.tooltip === 'string' && opts.tooltip !== '') input.description = opts.tooltip
  return input
}

/** The whole object_info map → a canvas pack. The shapes are ComfyUI's own, not a conversion. */
/**
 * Which pack a node belongs to. ComfyUI's core extensions are one pack (they are one product),
 * while every installed custom-node folder becomes its own pack — that is the split the library
 * needs, not one entry per python file.
 */
function groupOf(info) {
  const module = typeof info.python_module === 'string' && info.python_module !== '' ? info.python_module : 'nodes'
  if (module === 'nodes' || module === 'builtin') {
    return { key: 'core', name: 'ComfyUI Core', sortKey: '0' }
  }
  if (module.startsWith('comfy_extras')) {
    return { key: 'extras', name: 'ComfyUI Extras', sortKey: '1' }
  }
  if (module.startsWith('comfy_api_nodes')) {
    return { key: 'api', name: 'ComfyUI API Nodes', sortKey: '2' }
  }
  if (module.startsWith('custom_nodes.')) {
    const name = module.slice('custom_nodes.'.length)
    const tail = name.split('.').pop() ?? name
    return { key: 'custom:' + tail.toLowerCase(), name: tail, sortKey: '3' + tail.toLowerCase() }
  }
  const tail = module.split('.').pop() ?? module
  return { key: 'other:' + tail.toLowerCase(), name: tail, sortKey: '4' + tail.toLowerCase() }
}

/**
 * ComfyUI ships its nodes in packs; the canvas keeps that split so the library reads like
 * ComfyUI's own, instead of one wall of a thousand entries.
 */
function mapPacks(objectInfo) {
  const byModule = new Map()
  for (const [type, info] of Object.entries(objectInfo ?? {})) {
    if (info === null || typeof info !== 'object') continue
    const groups = info.input ?? {}
    const order = info.input_order ?? {
      required: Object.keys(groups.required ?? {}),
      optional: Object.keys(groups.optional ?? {}),
    }
    const inputs = []
    for (const group of ['required', 'optional']) {
      const specs = groups[group] ?? {}
      for (const name of order[group] ?? Object.keys(specs)) {
        const mapped = mapInput(name, specs[name])
        if (mapped !== null) inputs.push(mapped)
      }
    }
    const outputTypes = Array.isArray(info.output) ? info.output : []
    const outputNames = Array.isArray(info.output_name) ? info.output_name : []
    // A terminal image node (SaveImage) writes files into the output folder; object_info does
    // not say so, but without this the canvas has nowhere to show the result.
    const prefixInput = inputs.find((input) => input.name === 'filename_prefix')
    const savesImages = info.output_node === true && prefixInput !== undefined
    const group = groupOf(info)
    if (byModule.has(group.key) !== true) byModule.set(group.key, { name: group.name, sortKey: group.sortKey, nodes: [] })
    byModule.get(group.key).nodes.push({
      type,
      display_name: typeof info.display_name === 'string' && info.display_name !== '' ? info.display_name : type,
      category: typeof info.category === 'string' && info.category !== '' ? info.category : 'comfyui',
      description: typeof info.description === 'string' ? info.description : '',
      inputs,
      outputs: outputTypes.map((slot, index) => ({
        name: typeof outputNames[index] === 'string' && outputNames[index] !== '' ? outputNames[index] : String(slot),
        type: String(slot),
      })),
      ...(savesImages ? { preview: { type: 'image', prefixFrom: 'filename_prefix' } } : {}),
      remote: 'comfyui',
    })
  }
  const packs = []
  for (const [key, group] of byModule) {
    group.nodes.sort((left, right) => left.type.localeCompare(right.type))
    packs.push({
      id: 'comfyui:' + key.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase(),
      name: group.name,
      sortKey: group.sortKey,
      source: 'comfyui',
      remote: 'comfyui',
      nodes: group.nodes,
    })
  }
  packs.sort((left, right) => left.sortKey.localeCompare(right.sortKey))
  return packs
}

/** ComfyUI's history entry → what the canvas needs: done/queued/error plus the written images. */
function mapHistory(promptId, history) {
  const entry = history?.[promptId]
  if (entry === undefined) return { status: 'queued', images: [] }
  const status = entry.status ?? {}
  const images = []
  for (const [nodeId, output] of Object.entries(entry.outputs ?? {})) {
    for (const image of Array.isArray(output?.images) ? output.images : []) {
      if (image === null || typeof image !== 'object' || typeof image.filename !== 'string') continue
      images.push({
        nodeId,
        filename: image.filename,
        subfolder: typeof image.subfolder === 'string' ? image.subfolder : '',
        type: typeof image.type === 'string' ? image.type : 'output',
      })
    }
  }
  if (status.status_str === 'interrupted' || status.messages?.some?.((m) => m?.[0] === 'execution_interrupted')) {
    return { status: 'cancelled', images }
  }
  if (status.status_str === 'error') {
    const failure = Array.isArray(status.messages)
      ? status.messages.find((message) => Array.isArray(message) && message[0] === 'execution_error')
      : null
    return { status: 'error', error: String(failure?.[1]?.exception_message ?? 'execution failed'), images }
  }
  if (status.completed === true || status.status_str === 'success') return { status: 'done', images }
  return { status: 'running', images }
}

let packCache = { at: 0, base: '', packs: null }

async function cachedPacks() {
  const base = await baseUrl()
  if (packCache.packs !== null && packCache.base === base && Date.now() - packCache.at < 60_000) {
    return packCache.packs
  }
  const packs = mapPacks(await request('GET', '/object_info'))
  packCache = { at: Date.now(), base, packs }
  return packs
}

const SERVICE_LOG = path.join(HERE, 'comfyui-server.log')
// A PID or a port is not proof of ownership. Only a live ChildProcess may be stopped.
// The host owns the boot lifecycle: the canvas only reads it, so leaving the panel (which
// unmounts the client) cannot interrupt a start that is already running.
let service = { child: null, pid: null, status: 'idle', startedAt: 0, error: null }

/** Is something already answering on the configured port? */
async function reachable() {
  try {
    const response = await fetch((await baseUrl()) + '/object_info', { signal: AbortSignal.timeout(3000) })
    return response.ok === true
  } catch {
    return false
  }
}

function logTail(bytes) {
  try {
    return String(readFileSync(SERVICE_LOG)).slice(-bytes)
  } catch {
    return ''
  }
}

function markReady() {
  service = { ...service, status: 'ready', error: null, startedAt: service.startedAt || Date.now() }
}

// Serialize start and stop even when multiple tabs toggled the service together.
let serviceQueue = Promise.resolve()
function changeService(action) {
  const pending = serviceQueue.then(action)
  serviceQueue = pending.catch(() => {})
  return pending
}

async function startService() {
  if (await reachable()) {
    markReady()
    return { ok: true, alreadyRunning: true, pid: service.pid, status: service.status }
  }
  if (service.child !== null) {
    if (service.status !== 'starting') throw new Error('已有 ComfyUI 子进程但服务未响应，请先停止该实例。')
    return { ok: true, starting: true, pid: service.pid, status: service.status, startedAt: service.startedAt }
  }
  const config = await settings()
  if (config.autostart === false) throw new Error('未启用自动启动，请先启动 ComfyUI。')
  const root = typeof config.comfyuiRoot === 'string' ? config.comfyuiRoot : ''
  if (root === '') return { ok: false, error: 'settings.json 缺少 comfyuiRoot' }
  const python = typeof config.pythonExe === 'string' && config.pythonExe !== '' ? config.pythonExe : 'python'
  const args = [
    path.join(root, 'main.py'),
    ...(Array.isArray(config.comfyuiArgs) && config.comfyuiArgs.length > 0
      ? config.comfyuiArgs.map(String)
      : ['--listen', '127.0.0.1', '--port', '8188']),
  ]
  const fd = openSync(SERVICE_LOG, 'a')
  let child
  try {
    child = spawn(python, args, { cwd: root, stdio: ['ignore', fd, fd], windowsHide: true })
  } finally {
    closeSync(fd)
  }
  const startedAt = Date.now()
  service = { child, pid: child.pid ?? null, status: 'starting', startedAt, error: null }
  child.on('exit', (code) => {
    if (service.child !== child) return
    service = {
      ...service,
      child: null,
      pid: null,
      status: service.status === 'ready' ? 'idle' : 'failed',
      error: service.status === 'ready' ? null : 'ComfyUI 进程退出（code ' + String(code) + '）',
    }
  })
  child.on('error', (error) => {
    if (service.child !== child) return
    service = { ...service, ...(child.pid ? {} : { child: null, pid: null }), status: 'failed', error: error.message }
  })
  // The wait runs here, not in the HTTP request: the response is already on its way back.
  void (async () => {
    const timeout = typeof config.startupTimeoutMs === 'number' && config.startupTimeoutMs > 0
      ? config.startupTimeoutMs
      : 180_000
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      if (service.child !== child) return
      if (await reachable()) {
        if (service.child !== child) return
        service = { ...service, status: 'ready', error: null }
        return
      }
    }
    if (service.child === child) {
      // A boot that never answers is a hang, not progress: release the VRAM and report it.
      const tail = logTail(1200)
      const message = 'ComfyUI 启动超时：' + tail
      service = { ...service, status: 'failed', error: message }
      try {
        await stopOwnedChild(child)
        if (!service.child && service.startedAt === startedAt) service = { ...service, status: 'failed', error: message }
      } catch (error) {
        if (service.child === child) service = { ...service, error: message + ' / ' + error.message }
      }
    }
  })()
  return { ok: true, starting: true, pid: service.pid, status: service.status, startedAt }
}

function stopOwnedChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const done = (error) => {
      clearTimeout(timer)
      child.off('exit', exited)
      child.off('error', done)
      if (error) reject(error)
      else resolve()
    }
    const exited = () => done()
    const timer = setTimeout(() => done(new Error('等待 ComfyUI 停止超时。')), 15000)
    child.once('exit', exited)
    child.once('error', done)
    try {
      if (!child.kill()) done(new Error('无法停止 ComfyUI 子进程。'))
    } catch (error) { done(error) }
  })
}

async function stopService() {
  const child = service.child
  if (child !== null) await stopOwnedChild(child)
  service = { child: null, pid: null, status: 'idle', startedAt: 0, error: null }
  packCache = { at: 0, base: '', packs: null }
  return { ok: true, stopped: child !== null, disconnected: child === null }
}

// Keep the submission endpoint pinned through queue inspection and cancellation. After
// a Host restart ownership cannot be proved, so recovery may poll but must not interrupt.
const submittedHere = new Map()
function queueState(queue, id) {
  if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue.queue_pending)) {
    throw new Error('ComfyUI 队列响应无效，无法确认任务状态。')
  }
  const running = queue.queue_running.some((item) => item?.[1] === id)
  const pending = queue.queue_pending.some((item) => item?.[1] === id)
  if (running && (queue.queue_running.length !== 1 || pending)) return 'ambiguous'
  return running ? 'running' : pending ? 'pending' : 'absent'
}

async function cancelPrompt(id) {
  const endpoint = submittedHere.get(id)
  if (!endpoint || endpoint !== await baseUrl()) {
    return { status: 409, body: { ok: false, error: '无法确认任务归属或服务已切换，未中断任务。' } }
  }
  const inspect = async () => queueState(await request('GET', '/queue', undefined, endpoint), id)
  const state = await inspect()
  if (state === 'pending') await request('POST', '/queue', { delete: [id] }, endpoint)
  else if (state === 'running') await request('POST', '/interrupt', { prompt_id: id }, endpoint)
  else return { status: 409, body: { ok: false, error: '未找到该任务或有多个正在执行的任务，未中断。' } }
  // A successful POST alone does not prove cancellation. In particular a pending job
  // may start during deletion and must never cause an unrelated interrupt.
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 250))
    if (await inspect() === 'absent') {
      submittedHere.delete(id)
      return { status: 200, body: { ok: true, promptId: id, cancelled: true } }
    }
  }
  return { status: 409, body: { ok: false, error: '任务仍在队列中，尚未确认取消。' } }
}

export function setup(api) {
  api.route('POST', '/convert', async ({ body }) => {
    const dir = body !== null && typeof body === 'object' && typeof body.dir === 'string'
      ? body.dir.trim()
      : ''
    if (dir === '') return { status: 400, body: { error: 'body.dir is required' } }
    try {
      if ((await stat(dir)).isDirectory() !== true) return { status: 400, body: { error: 'not a directory: ' + dir } }
    } catch {
      return { status: 400, body: { error: 'directory not found: ' + dir } }
    }
    const work = await mkdtemp(path.join(tmpdir(), 'node-canvas-convert-'))
    const out = path.join(work, 'pack.json')
    try {
      await new Promise((resolve, reject) => {
        execFile(process.execPath, [CONVERTER, dir, out], { timeout: 120_000 }, (error, stdout, stderr) => {
          if (error === null) {
            resolve()
            return
          }
          reject(new Error(String(stderr || stdout || error.message).trim().slice(0, 2000)))
        })
      })
      return { status: 200, body: { pack: JSON.parse(await readFile(out, 'utf8')) } }
    } catch (error) {
      return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } }
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {})
    }
  })

  registerWorkflows(api, settings)

  api.route('GET', '/info', async () => ({
    status: 200,
    body: { id: 'comfyui', converter: path.relative(HERE, CONVERTER), url: await baseUrl() },
  }))

  // The node shapes the canvas shows; `outputRoot` lets previews watch the folder this plugin
  // already reads images from, so a ComfyUI SaveImage shows up in its node.
  api.route('GET', '/nodes', async () => {
    try {
      const packs = await cachedPacks()
      const outputDir = api.config !== null && typeof api.config === 'object' ? api.config.outputDir : undefined
      if (typeof outputDir === 'string' && outputDir !== '') {
        for (const pack of packs) pack.outputRoot = outputDir
      }
      return { status: 200, body: { ok: true, packs } }
    } catch (error) {
      return { status: 502, body: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
  })

  api.route('POST', '/run', async ({ body }) => {
    const prompt = body !== null && typeof body === 'object' ? body.prompt : null
    if (prompt === null || typeof prompt !== 'object') {
      return { status: 400, body: { ok: false, error: 'body.prompt is required' } }
    }
    const clientId = typeof body.clientId === 'string' && body.clientId !== '' ? body.clientId : 'node-canvas'
    try {
      const endpoint = await baseUrl()
      const submitted = await request('POST', '/prompt', { prompt, client_id: clientId }, endpoint)
      const promptId = typeof submitted?.prompt_id === 'string' ? submitted.prompt_id : null
      if (!promptId?.trim()) return { status: 502, body: { ok: false, error: 'ComfyUI 没有返回 prompt_id' } }
      submittedHere.set(promptId, endpoint)
      return { status: 200, body: { ok: true, promptId } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
  })

  api.route('GET', '/run/*', async ({ url }) => {
    const id = url.pathname.slice(url.pathname.lastIndexOf('/') + 1)
    if (id === '') return { status: 400, body: { ok: false, error: 'prompt id is required' } }
    try {
      const endpoint = submittedHere.get(id) ?? await baseUrl()
      const history = await request('GET', '/history/' + encodeURIComponent(id), undefined, endpoint)
      const result = mapHistory(id, history)
      if (['done', 'cancelled', 'error'].includes(result.status)) submittedHere.delete(id)
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      return { status: 502, body: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
  })

  api.route('GET', '/service/status', async () => {
    const answering = await reachable()
    // Something answering is "ready", whatever this Host thought it was doing.
    if (answering) {
      markReady()
    } else if (answering !== true && service.status === 'ready') {
      service = { ...service, status: service.pid === null ? 'idle' : 'failed', error: null }
    }
    return {
      status: 200,
      body: {
        ok: true,
        ours: service.child !== null,
        pid: service.pid,
        status: service.status,
        startedAt: service.startedAt,
        error: service.error,
        reachable: answering,
      },
    }
  })

  api.route('POST', '/service/start', async () => {
    try {
      return { status: 200, body: await changeService(startService) }
    } catch (error) {
      return { status: 500, body: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
  })

  api.route('POST', '/service/stop', async () => {
    try {
      return { status: 200, body: await changeService(stopService) }
    } catch (error) {
      return { status: 500, body: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
  })

  api.route('POST', '/interrupt', async ({ body }) => {
    if (typeof body?.promptId !== 'string' || !body.promptId.trim()) {
      return { status: 400, body: { ok: false, error: '缺少 promptId。' } }
    }
    try {
      return await cancelPrompt(body.promptId)
    } catch (error) {
      return { status: 502, body: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
  })
}
