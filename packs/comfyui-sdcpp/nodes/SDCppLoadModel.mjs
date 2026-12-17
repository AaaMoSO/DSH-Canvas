// Self-contained: a workflow may pin this program as a data URL.
import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const PLACEMENT_SUFFIX = {
  'gpu (diffusion on CUDA, TE in RAM)': '-gpu',
  all_gpu: '',
  'all_cpu (weights in RAM)': '-ram',
  'recipe decides placement': '',
}
const READY_TIMEOUT = 300_000
const LOAD_TIMEOUT = 900_000

function baseUrl(ctx) {
  return 'http://127.0.0.1:' + (Number(ctx.config?.sdCppPort) || 8288)
}

async function request(ctx, method, route, body, timeoutMs) {
  ctx.signal.throwIfAborted()
  const timeout = AbortSignal.timeout(timeoutMs)
  let response, text
  try {
    response = await fetch(baseUrl(ctx) + route, {
      method,
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([ctx.signal, timeout]),
    })
    text = await response.text()
  } catch (cause) {
    ctx.signal.throwIfAborted()
    const timedOut = timeout.aborted || cause.name === 'TimeoutError'
    const code = timedOut ? 'TIMEOUT' : (cause.cause?.code ?? cause.code ?? 'NETWORK')
    throw Object.assign(new Error(`sd-server ${route} ${code}：${cause.message}`, { cause }), { code })
  }
  ctx.signal.throwIfAborted()
  if (!response.ok) throw Object.assign(new Error(`sd-server ${route} HTTP ${response.status}：${text.slice(0, 800)}`), { status: response.status })
  let result
  try { result = JSON.parse(text) } catch { throw new Error(`sd-server ${route} 返回的不是 JSON`) }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(`sd-server ${route} 返回格式错误`)
  if (result.ok === false || result.success === false || ['failed', 'error', 'cancelled'].includes(result.status) || result.error) {
    throw new Error(`sd-server ${route} 失败：${text.slice(0, 800)}`)
  }
  return result
}

async function reachable(ctx, timeoutMs) {
  try {
    await request(ctx, 'GET', '/sdcpp/v1/models/status', undefined, timeoutMs)
    return true
  } catch (error) {
    // A slow server, HTTP error or unexpected response is not proof the port is free.
    if (error.code === 'ECONNREFUSED') return false
    throw error
  }
}

async function ensureServer(ctx, root) {
  if (await reachable(ctx, 3000)) return
  ctx.signal.throwIfAborted()
  const port = String(Number(ctx.config?.sdCppPort) || 8288)
  const exe = path.join(root, 'bin', 'sd-server.exe')
  if (!existsSync(exe)) throw new Error('找不到 ' + exe)
  const extra = Array.isArray(ctx.config?.sdServerArgs)
    ? ctx.config.sdServerArgs.filter((value) => typeof value === 'string') : []
  const upscaleDir = path.join(root, 'models', 'upscale_models')
  const upscaleArgs = existsSync(upscaleDir) ? ['--hires-upscalers-dir', upscaleDir] : []
  ctx.log('starting sd-server on port ' + port)
  let child, spawnError
  const logHandle = openSync(path.join(root, 'sd-server.log'), 'a')
  try {
    child = spawn(exe, [
      '--model-dir', path.join(root, 'models'), '--listen-ip', '127.0.0.1',
      '--listen-port', port, ...upscaleArgs, ...extra,
    ], { cwd: root, detached: true, stdio: ['ignore', logHandle, logHandle], windowsHide: true })
  } finally {
    closeSync(logHandle)
  }
  child.on('error', error => { spawnError = error })
  child.unref()
  const deadline = Date.now() + READY_TIMEOUT
  try {
    while (Date.now() < deadline) {
      ctx.signal.throwIfAborted()
      if (spawnError) throw new Error('sd-server 启动失败：' + spawnError.message)
      if (child.exitCode !== null || child.signalCode != null) throw new Error('sd-server 启动后退出，检查 sd-server.log')
      const remaining = Math.max(1, deadline - Date.now())
      try {
        if (await reachable(ctx, Math.min(3000, remaining))) {
          ctx.signal.throwIfAborted()
          ctx.log('sd-server ready')
          return
        }
      } catch (error) {
        // During startup only, the listener may already exist while models initialize.
        if (error.code !== 'TIMEOUT' && error.status !== 503) throw error
      }
      await delay(500, undefined, { signal: ctx.signal })
    }
    throw new Error('sd-server 启动超时，检查 sd-server.log')
  } catch (error) {
    // Only this still-starting child belongs to us. A ready service stays shared across runs.
    if (child.pid && child.exitCode === null && child.signalCode == null) {
      try {
        if (!child.kill()) ctx.log('未能停止本次启动的 sd-server，请检查进程 ' + child.pid)
      } catch (failure) { ctx.log('启动清理失败：' + failure.message) }
    }
    throw error
  }
}

function pickRecipe(ctx, root, base, placement) {
  const wanted = base + (PLACEMENT_SUFFIX[placement] ?? '')
  if (existsSync(path.join(root, 'models', 'recipes', wanted + '.json'))) return wanted
  for (const suffix of ['-gpu', '-ram']) {
    const candidate = base + suffix
    if (existsSync(path.join(root, 'models', 'recipes', candidate + '.json'))) {
      ctx.log('recipe ' + wanted + ' not found, using ' + candidate)
      return candidate
    }
  }
  return wanted
}

export async function run(inputs, ctx) {
  const root = String(ctx.config?.sdCppRoot ?? '')
  if (!root) throw new Error('node-canvas/config.json 缺少 sdCppRoot')
  const release = typeof ctx.lock === 'function' ? await ctx.lock('sd-server') : () => {}
  if (release === null) throw new Error('已取消')
  if (typeof ctx.onRunEnd === 'function') ctx.onRunEnd(release)
  const recipeBase = String(inputs.recipe ?? '') || 'z-image-turbo'
  const placement = String(inputs.placement ?? '') || 'gpu (diffusion on CUDA, TE in RAM)'
  const recipe = pickRecipe(ctx, root, recipeBase, placement)
  const vae = String(inputs.vae ?? '').trim() !== '' ? String(inputs.vae) : String(inputs.vae_name ?? '')
  const models = {
    diffusion_model: String(inputs.diffusion_model ?? ''),
    llm: String(inputs.text_encoder ?? ''),
    vae,
  }
  const vision = String(inputs.vision_encoder ?? '')
  if (vision !== '' && vision !== '(none)') models.llm_vision = vision
  await ensureServer(ctx, root)
  ctx.log('load recipe=' + recipe)
  const started = Date.now()
  const load = () => request(ctx, 'POST', '/sdcpp/v1/models/load', { recipe, models }, LOAD_TIMEOUT)
  try {
    await load()
  } catch (error) {
    ctx.signal.throwIfAborted()
    // Do not restart an existing server on timeouts, busy responses or transport errors.
    if (error.code || !/unknown recipe/i.test(error.message)) throw error
    ctx.log('recipe not in catalog, refreshing')
    await request(ctx, 'POST', '/sdcpp/v1/models/refresh', {}, 120_000)
    await load()
  }
  ctx.log('loaded in ' + ((Date.now() - started) / 1000).toFixed(1) + 's')
  return [{ base_recipe: recipeBase, recipe, models, placement }]
}
