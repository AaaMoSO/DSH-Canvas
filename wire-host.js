import { Worker } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { catalog } from './wire-catalog.js'
import { WorkflowError } from './workflow-storage.js'
import { toWireDocument } from './wire-document.js'

const maxPending = 32
const maxBytes = 64 * 1024
const timeoutMs = 10_000

function rejectPending(entry, message) {
  for (const call of entry.pending.values()) {
    clearTimeout(call.timer)
    call.reject(new WorkflowError(409, message))
  }
  entry.pending.clear()
}

// One worker per open network, never per packet. The Host owns lifetime and observation.
export class WireHost {
  #getOrigin
  #askAgent
  constructor(getOrigin, askAgent) { this.#getOrigin = getOrigin; this.#askAgent = askAgent }
  #runs = new Map()
  #live = new Map()
  #generation = 0
  list() {
    return [...this.#runs.values()].reverse().map(({ nodes, ...summary }) => summary)
  }
  state(id) { return this.#runs.get(id) ?? null }
  async start(library, request) {
    const generation = this.#generation
    if (request?.home !== 'local' || !request.workflow || !request.revision || request.prompt !== undefined) {
      throw new WorkflowError(400, '请从新版设计台运行已保存的连接图')
    }
    const { graph, revision } = await library.read(request.workflow)
    if (revision !== request.revision) throw new WorkflowError(409, '工作流已修改，请重新打开')
    const { instances, connections } = toWireDocument(graph)
    if (!instances.length) throw new WorkflowError(400, '请先添加节点')
    if (graph.nodes.some(n => n.mode)) throw new WorkflowError(400, '请取消旧版静音或旁路模式')
    const { types } = await catalog()
    const byId = new Map()
    const modules = new Map()
    for (const { id, type } of instances) {
      const spec = types.get(type)
      if (!spec) throw new WorkflowError(400, `未安装端点程序 ${type || id}`)
      byId.set(id, spec)
      modules.set(type, { url: spec.url, localType: spec.localType })
    }
    for (const edge of connections) for (const [id, port] of edge) {
      if (!byId.get(id)?.ports.has(port)) throw new WorkflowError(400, `未知端点 ${id}.${port}`)
    }
    if (generation !== this.#generation) throw new WorkflowError(409, 'Host 已退出')
    if ([...this.#live.keys()].some(id => this.state(id).workflow === request.workflow)) throw new WorkflowError(409, '连接图正在运行')
    const id = randomUUID()
    const startedAt = Date.now()
    const nodes = Object.fromEntries(instances.map(n => [n.id, { classType: n.type, status: 'running', startedAt }]))
    const run = { id, workflow: request.workflow, home: 'local', revision: 1, status: 'running', startedAt, nodes,
      active: instances.map(n => ({ node: n.id, status: 'running' })) }
    const worker = new Worker(new URL('./wire-worker.js', import.meta.url), {
      workerData: { network: { instances, connections }, modules, maxPending, maxBytes,
        context: { origin: this.#getOrigin?.(), workflow: request.workflow, runId: id } }, execArgv: [],
    })
    this.#runs.set(id, run)
    const nodeSettings = new Map(instances.map(node => [node.id, node.settings]))
    const entry = { worker, pending: new Map(), agentPending: new Map(), nodeSettings }
    this.#live.set(id, entry)
    entry.settled = new Promise(resolve => worker.once('exit', code => {
      clearTimeout(entry.timeout)
      rejectPending(entry, entry.error || '连接图已退出')
      for (const call of entry.agentPending.values()) call.controller.abort()
      entry.agentPending.clear()
      this.#live.delete(id)
      run.finishedAt = Date.now()
      run.status = run.cancelling ? 'cancelled' : entry.done ? 'done' : 'error'
      if (run.status === 'error') run.error = entry.error || `Worker exited (${code})`
      run.cancelling = false
      run.active = []
      run.revision++
      for (const node of Object.values(nodes)) Object.assign(node, { status: run.status, finishedAt: run.finishedAt })
      for (const key of this.#runs.keys()) {
        if (this.#runs.size - this.#live.size <= 20) break
        if (!this.#live.has(key)) this.#runs.delete(key)
      }
      resolve()
    }))
    worker.on('message', msg => {
      if (msg.callId) {
        const call = entry.pending.get(msg.callId)
        if (!call) return // A late reply after timeout or cancellation.
        entry.pending.delete(msg.callId)
        clearTimeout(call.timer)
        if (msg.error) call.reject(new WorkflowError(msg.status, msg.error))
        else call.resolve(msg.result)
      } else if (msg.type === 'agent-request') {
        void this.#handleAgentRequest(id, entry, msg)
      } else if (msg.type === 'agent-cancel') {
        entry.agentPending.get(msg.requestId)?.controller.abort()
      } else if (msg.changes) {
        for (const [key, [value, result]] of msg.changes) {
          nodes[key].value = value
          if (result === undefined) delete nodes[key].result
          else nodes[key].result = result
        }
        run.revision++
      } else {
        entry.done = msg.done
        entry.error = msg.error
        void worker.terminate()
      }
    })
    worker.once('error', error => { entry.error = error.message })
    return id
  }
  async #handleAgentRequest(runId, entry, message) {
    const requestId = message.requestId
    const nodeId = message.nodeId
    if (typeof requestId !== 'string' || typeof nodeId !== 'string'
      || !entry.nodeSettings.has(nodeId) || typeof this.#askAgent !== 'function') return
    const controller = new AbortController()
    entry.agentPending.set(requestId, { controller, nodeId })
    try {
      const result = await this.#askAgent({
        runId, nodeId, settings: entry.nodeSettings.get(nodeId), payload: message.payload,
      }, controller.signal)
      if (entry.agentPending.get(requestId)?.controller !== controller) return
      entry.worker.postMessage({ type: 'agent-result', requestId, result })
    } catch (error) {
      if (entry.agentPending.get(requestId)?.controller !== controller) return
      entry.worker.postMessage({ type: 'agent-result', requestId, error: error instanceof Error ? error.message : String(error), code: error?.code, status: error?.status })
    } finally {
      if (entry.agentPending.get(requestId)?.controller === controller) entry.agentPending.delete(requestId)
    }
  }
  async call(runId, nodeId, action, payload) {
    const run = this.state(runId)
    const entry = this.#live.get(runId)
    if (!run || typeof nodeId !== 'string' || !Object.hasOwn(run.nodes, nodeId)) throw new WorkflowError(404, '找不到运行实例或节点')
    if (!entry || run.cancelling || entry.done || entry.error) throw new WorkflowError(409, '连接图已停止')
    if (typeof action !== 'string' || !action.trim() || action.length > 128) throw new WorkflowError(400, '无效的节点操作')
    if (entry.pending.size >= maxPending) throw new WorkflowError(429, '节点交互请求过多')
    let json
    try { json = JSON.stringify(payload ?? null) } catch {}
    if (!json) throw new WorkflowError(400, '无效的 JSON 参数')
    if (Buffer.byteLength(json) > maxBytes) throw new WorkflowError(413, '节点参数过大')
    const callId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pending.delete(callId)
        reject(new WorkflowError(504, '节点交互超时'))
      }, timeoutMs)
      entry.pending.set(callId, { resolve, reject, timer })
      try {
        entry.worker.postMessage({ callId, nodeId, action, payload: JSON.parse(json) })
      } catch (error) {
        clearTimeout(timer)
        entry.pending.delete(callId)
        reject(error)
      }
    })
  }
  cancel(id) {
    const entry = this.#live.get(id)
    if (!entry) return false
    if (!entry.timeout) {
      this.state(id).cancelling = true
      rejectPending(entry, '连接图正在停止')
      for (const call of entry.agentPending.values()) call.controller.abort()
      entry.agentPending.clear()
      entry.worker.postMessage('stop')
      entry.timeout = setTimeout(() => void entry.worker.terminate(), 500)
    }
    return true
  }
  async cancelAll() {
    this.#generation++
    await Promise.all([...this.#live].map(([id, entry]) => { this.cancel(id); return entry.settled }))
  }
}
