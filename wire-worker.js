import { parentPort, workerData } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { startNetwork } from './wire-runtime.js'

const controller = new AbortController()
const handlers = new Map()
const { maxPending, maxBytes } = workerData
let active = 0
const agentPending = new Map()
async function dispatch(message) {
  if (message === 'stop') return controller.abort()
  if (message?.type === 'agent-result') {
    const pending = agentPending.get(message.requestId)
    if (!pending) return
    agentPending.delete(message.requestId)
    pending.signal?.removeEventListener('abort', pending.abort)
    pending.controllerSignal?.removeEventListener('abort', pending.abort)
    if (message.error) pending.reject(Object.assign(new Error(String(message.error)), {
      code: message.code, status: message.status,
    }))
    else pending.resolve(message.result)
    return
  }
  const { callId, nodeId, action, payload } = message
  const handler = handlers.get(nodeId)
  if (!handler || controller.signal.aborted) {
    return parentPort.postMessage({ callId, status: 409, error: '节点未监听交互请求' })
  }
  // The host may have timed out while a handler is still running.
  if (active >= maxPending) return parentPort.postMessage({ callId, status: 429, error: '节点交互请求过多' })
  active++
  try {
    const result = await handler(action, payload)
    const json = JSON.stringify(result ?? null)
    if (!json || Buffer.byteLength(json) > maxBytes) throw new Error('节点返回值必须是小型 JSON 数据')
    parentPort.postMessage({ callId, result: JSON.parse(json) })
  } catch (error) {
    parentPort.postMessage({ callId, status: 400, error: String(error?.message ?? error).slice(0, 1024) || '节点交互失败' })
  } finally {
    active--
  }
}
function askAgent(nodeId, signal, payload) {
  signal?.throwIfAborted()
  controller.signal.throwIfAborted()
  const requestId = randomUUID()
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (!agentPending.delete(requestId)) return
      signal?.removeEventListener('abort', abort)
      controller.signal.removeEventListener('abort', abort)
      parentPort.postMessage({ type: 'agent-cancel', requestId })
      reject(signal?.reason ?? controller.signal.reason ?? new Error('cancelled'))
    }
    agentPending.set(requestId, { resolve, reject, signal, controllerSignal: controller.signal, abort })
    signal?.addEventListener('abort', abort, { once: true })
    controller.signal.addEventListener('abort', abort, { once: true })
    parentPort.postMessage({ type: 'agent-request', requestId, nodeId, payload })
  })
}
// UI sampling is separate from the channel. A hot loop cannot queue a log per packet.
const changes = new Map()
function flush() {
  if (!changes.size) return
  parentPort.postMessage({ changes: [...changes] })
  changes.clear()
}
const timer = setInterval(flush, 120)
try {
  const programs = new Map()
  for (const [type, { url, localType }] of workerData.modules) {
    const { programs: pack } = await import(url)
    if (!pack || !Object.hasOwn(pack, localType) || typeof pack[localType] !== 'function') throw new Error(`Missing program: ${type}`)
    const program = pack[localType]
    programs.set(type, ctx => program({
      ...workerData.context,
      ...ctx,
      askAgent: payload => askAgent(ctx.nodeId, ctx.signal, payload),
    }))
  }
  const running = startNetwork(workerData.network, programs, {
    signal: controller.signal,
    bindAction(id, handler) {
      handlers.set(id, handler)
      return () => { if (handlers.get(id) === handler) handlers.delete(id) }
    },
    report(id, value) {
      let text, result
      try {
        text = typeof value === 'string' ? value : JSON.stringify(value)
        if (value && typeof value === 'object' && text && Buffer.byteLength(text) <= maxBytes) {
          const snapshot = JSON.parse(text)
          if (snapshot && typeof snapshot === 'object') result = snapshot
        }
      } catch { text = '[data]' }
      changes.set(id, [String(text).slice(0, 1024), result])
    },
  })
  // Buffer startup calls on the port until the programs have registered.
  parentPort.on('message', dispatch)
  await running
  flush()
  parentPort.postMessage({ done: true })
} catch (error) {
  flush()
  parentPort.postMessage({ error: String(error?.message ?? error) || 'Program failed' })
} finally {
  clearInterval(timer)
  for (const pending of agentPending.values()) pending.abort()
  parentPort.close()
}
