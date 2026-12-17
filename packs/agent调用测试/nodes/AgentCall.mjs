/** 给本机 Conversation API 投递一次任务。只有完整的最终回复可以传给下游。 */
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

async function request(url, signal, body, key) {
  signal.throwIfAborted()
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : {
      'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal,
  })
  const result = await response.json().catch(() => null)
  signal.throwIfAborted()
  if (!response.ok || result?.ok !== true) {
    throw new Error((result?.code ?? `HTTP ${response.status}`) + '：' + (result?.error ?? '对话 API 响应无效'))
  }
  return result
}

/** 只按目标会话的目录解析。未声明 cwd 时，由对话 API 使用自身的默认目录。 */
async function checkFiles(origin, files, cwd, signal) {
  for (const file of files) {
    if (!path.isAbsolute(file) && (!cwd || !path.isAbsolute(cwd))) continue
    const absolute = path.isAbsolute(file) ? file : path.resolve(cwd, file)
    const info = await request(origin + '/node-canvas/probe-path?path=' + encodeURIComponent(absolute), signal)
    if (info.isDirectory) throw new Error('附件不能是目录，请逐个指定文件：' + file)
    if (!info.exists || !info.isFile) throw new Error('附件不存在或无法读取：' + file)
  }
}

export async function run(inputs, ctx) {
  const target = typeof inputs.agent === 'string' ? inputs.agent.trim() : ''
  const prompt = inputs.prompt ?? ''
  const files = inputs.files ?? []
  const mode = inputs.mode ?? 'queue'
  const seconds = Number(inputs.timeout_seconds ?? 600)
  if (!target) throw new Error('请选择目标对话，或填写对话端点 URL / sessionId')
  if (!['queue', 'steer'].includes(mode)) throw new Error('未知投递模式')
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('超时秒数应为 1–3600 的整数')
  if (!Array.isArray(files) || files.length > 24 || files.some(file => typeof file !== 'string' || !file.trim())) {
    throw new Error('附件应为最多 24 个非空文件路径组成的列表')
  }
  if (typeof prompt !== 'string' || (!prompt.trim() && !files.length)) throw new Error('请提供提示词或附件')
  // 目标端点只用于提取会话 ID，实际请求始终发给当前 DSH 实例。
  const host = ctx.origin || process.env.DSH_WEB_URL
  if (!host) throw new Error('未获得当前 DSH 服务地址')
  const origin = new URL(host).origin
  const base = origin + '/conversation-api/sessions/'
  const timeout = AbortSignal.timeout(seconds * 1000)
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
  const deadline = Date.now() + seconds * 1000
  let submitted = false
  let release
  try {
    const targetBody = /^https?:\/\//i.test(target) ? { endpoint: target } : { sessionId: target }
    const session = await request(base + 'resolve', signal, targetBody)
    const id = session.sessionId
    if (typeof id !== 'string' || !id || (targetBody.sessionId && targetBody.sessionId !== id)) {
      throw new Error('目标对话 ID 无效或不匹配')
    }
    if (session.archived) throw new Error('目标对话已归档')
    if (mode === 'steer' && session.running) throw new Error('同步 ask 不能插入忙碌回合，请使用 queue 或在对话中引导')
    if (typeof ctx.lockNode === 'function') {
      const waiting = ctx.lockNode('conversation:' + id)
      let onAbort
      try {
        release = await Promise.race([waiting, new Promise((_, reject) => {
          onAbort = () => reject(signal.reason)
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
        })])
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
      if (!release) throw new Error('等待会话锁时已取消')
    }
    const endpoint = base + encodeURIComponent(id)
    ctx.log('目标对话：' + (session.title || id))
    // 在客户端等待，避免取消后一个已发出的 waitForIdle 请求仍在服务端排队投递。
    if (session.running) {
      ctx.log('等待目标对话空闲')
      for (;;) {
        const state = await request(endpoint + '/state', signal)
        if (state.pendingInput?.length) throw new Error('目标对话正等待用户输入')
        if (state.running === false) break
        await delay(1000, undefined, { signal })
      }
    }
    await checkFiles(origin, files, session.cwd, signal)
    const timeoutMs = Math.max(1000, deadline - Date.now())
    const key = ctx.runId && ctx.nodeId ? `canvas:${ctx.runId}:${ctx.nodeId}` : undefined
    signal.throwIfAborted()
    submitted = true
    const answer = await request(endpoint + '/ask', signal, {
      prompt, files, mode, waitForIdle: false, timeoutMs,
    }, key)
    if (answer.reason !== 'done') {
      throw new Error('对话未正常结束：' + (answer.reason ?? '缺少结束原因') + '，未传递部分正文')
    }
    if (answer.sessionId !== id || answer.accepted !== true || !answer.requestId) {
      throw new Error('无法确认对话请求或回复归属')
    }
    if (typeof answer.text !== 'string' || !answer.text.trim()) throw new Error('对话没有返回有效正文')
    const metadata = {
      success: true, status: 'done', sessionId: id, requestId: answer.requestId,
      mode, turn: answer.turn ?? null, seq: answer.seq ?? null, elapsedMs: answer.elapsedMs ?? null,
      attachments: answer.files ?? [], idempotent: answer.idempotent === true,
    }
    ctx.log('收到正文 ' + answer.text.length + ' 字，请求 ' + answer.requestId)
    return [answer.text, metadata]
  } catch (error) {
    const hint = submitted ? '；已投递的任务可能仍在运行，请检查目标对话' : ''
    if (ctx.signal?.aborted) throw new Error('已停止等待' + hint, { cause: error })
    if (timeout.aborted) throw new Error('Agent 调用超时' + hint, { cause: error })
    throw new Error('Agent 调用失败：' + error.message + hint, { cause: error })
  } finally {
    release?.()
  }
}
