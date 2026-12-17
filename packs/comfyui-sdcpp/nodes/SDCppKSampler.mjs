// Keep the model claim and HTTP helpers local so this program also runs from a pinned data URL.
import { setTimeout as delay } from 'node:timers/promises'

const JOB_TIMEOUT = 1_800_000
const POLL_INTERVAL = 1200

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
    throw Object.assign(new Error(`sd-server ${route} ${code}：${cause.message}`, { cause }), { transient: true })
  }
  // Retain a returned job URL if cancellation races the submission response. runJob then
  // sees the aborted signal inside its guarded polling section and cancels this exact job.
  if (route !== '/sdcpp/v1/img_gen') ctx.signal.throwIfAborted()
  if (!response.ok) {
    const status = response.status
    throw Object.assign(new Error(`sd-server ${route} HTTP ${status}：${text.slice(0, 800)}`), {
      status, transient: status === 408 || status === 429 || status >= 500,
    })
  }
  let result
  try { result = JSON.parse(text) } catch { throw new Error(`sd-server ${route} 返回的不是 JSON`) }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(`sd-server ${route} 返回格式错误`)
  return result
}

async function cancelJob(ctx, poll) {
  try {
    const response = await fetch(baseUrl(ctx) + poll + '/cancel', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    ctx.log('已发送取消请求 ' + poll)
  } catch (error) {
    ctx.log('取消请求失败，服务端任务可能仍在运行 ' + poll + '：' + error.message)
  }
}

async function runJob(ctx, body, model) {
  // A different Load Model branch may have replaced the active model. This endpoint is
  // idempotent for the same recipe AND weights. The pack's exclusive lease covers both calls.
  const selected = await request(ctx, 'POST', '/sdcpp/v1/models/load', {
    recipe: model.recipe, models: model.models,
  }, 900_000)
  if (selected.ok === false || selected.success === false || selected.error || ['failed', 'error', 'cancelled'].includes(selected.status)) {
    throw new Error('sd.cpp 模型切换失败：' + JSON.stringify(selected).slice(0, 500))
  }
  const job = await request(ctx, 'POST', '/sdcpp/v1/img_gen', body, 120_000)
  const poll = job.poll_url
  if (typeof poll !== 'string' || !poll.startsWith('/')) throw new Error('sd-server 没有返回有效的 poll_url：' + String(job.error ?? ''))
  ctx.log('job ' + job.id + ' queued')
  const deadline = Date.now() + JOB_TIMEOUT
  let lastState = null
  let failures = 0
  let terminal = false
  try {
    for (;;) {
      ctx.signal.throwIfAborted()
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('sd.cpp 采样超时（30 分钟）')
      let status
      try {
        status = await request(ctx, 'GET', poll, undefined, Math.min(60_000, remaining))
        failures = 0
      } catch (error) {
        ctx.signal.throwIfAborted()
        if (error.status === 404) {
          terminal = true
          throw new Error('sd-server 找不到任务（HTTP 404），请检查服务状态')
        }
        if (Date.now() >= deadline) throw new Error('sd.cpp 采样超时（30 分钟）')
        if (!error.transient || ++failures >= 3) throw error
        ctx.log('任务查询暂时失败，将重试：' + error.message)
      }
      if (status) {
        const state = status.status
        if (typeof state !== 'string' || !state) throw new Error('sd-server 缺少任务状态')
        if (state !== lastState) {
          lastState = state
          ctx.log('job ' + job.id + ' ' + state)
        }
        terminal = ['completed', 'failed', 'error', 'cancelled', 'canceled'].includes(state)
        if (terminal) {
          if (state !== 'completed' || status.error) throw new Error(`sd.cpp 采样 ${state}：${status.error ?? state}`)
          const images = status.result?.images
          if (!Array.isArray(images) || !images.length || images.some(item => typeof item?.b64_json !== 'string' || !item.b64_json)) {
            throw new Error('sd.cpp 采样未返回完整图片')
          }
          return images.map(item => item.b64_json)
        }
      }
      await delay(Math.max(1, Math.min(POLL_INTERVAL, deadline - Date.now())), undefined, { signal: ctx.signal })
    }
  } finally {
    if (!terminal) await cancelJob(ctx, poll)
  }
}

function resolveLora(value) {
  if (value === '') return ''
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/')) return value
  return value.slice(value.lastIndexOf('/') + 1)
}

export async function run(inputs, ctx) {
  const release = typeof ctx.lock === 'function' ? await ctx.lock('sd-server') : () => {}
  if (release === null) throw new Error('已取消')
  if (typeof ctx.onRunEnd === 'function') ctx.onRunEnd(release)
  const seeds = Array.isArray(inputs.seed_source?.seeds) ? inputs.seed_source.seeds : []
  if (seeds.length === 0) throw new Error('seed_source 为空，先运行 Seed 节点')
  const latent = inputs.latent_image ?? {}
  const positive = inputs.positive ?? {}
  const negative = inputs.negative ?? {}
  const model = inputs.model ?? {}
  if (typeof model.recipe !== 'string' || !model.recipe.trim() || !model.models || typeof model.models !== 'object' || Array.isArray(model.models)) {
    throw new Error('缺少模型上下文，请刷新并运行 Load Model 节点')
  }
  const body = {
    prompt: String(positive.text ?? ''),
    negative_prompt: String(negative.text ?? ''),
    width: Math.trunc(Number(latent.width) || 512),
    height: Math.trunc(Number(latent.height) || 512),
    sample_params: {
      scheduler: String(inputs.scheduler ?? 'discrete'),
      sample_method: String(inputs.sampler_name ?? 'euler'),
      sample_steps: Math.max(1, Math.trunc(Number(inputs.steps) || 8)),
      eta: 0,
      guidance: { txt_cfg: Number(inputs.cfg ?? 1), distilled_guidance: 0 },
    },
  }
  const cacheMode = String(inputs.cache_mode ?? 'disabled')
  if (cacheMode !== 'disabled') {
    body.cache_mode = cacheMode
    body.cache_option = 'threshold=' + Number(inputs.cache_threshold ?? 0.25)
  }
  const loraName = String(inputs.lora ?? '')
  const chosen = String(inputs.lora_path ?? '').trim() || (loraName !== '(none)' ? loraName : '')
  if (chosen !== '') body.lora = [{ path: resolveLora(chosen), multiplier: Number(inputs.lora_strength ?? 1) }]
  const collected = []
  for (const seed of seeds) {
    const images = await runJob(ctx, { ...body, seed, batch_count: 1 }, model)
    collected.push(...images)
    ctx.log('seed ' + seed + ' -> ' + images.length + ' image(s)')
  }
  return [{ images_b64: collected, seeds }]
}
