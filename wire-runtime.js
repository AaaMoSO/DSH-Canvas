import { connect } from './wire.js'

/** Bind a validated network and start each supplied program once. */
export async function startNetwork({ instances, connections }, programs, { report, signal, bindAction } = {}) {
  signal?.throwIfAborted()
  const nodes = new Map()
  for (const { id, type, settings } of instances) {
    const program = programs.get(type)
    if (typeof program !== 'function') throw new Error(`Unknown wire program: ${type}`)
    nodes.set(id, { program, settings, ports: Object.create(null) })
  }

  const controller = new AbortController()
  const close = []
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
  })
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (const connection of connections) {
      const pair = connect()
      close.push(pair[0].close)
      for (const [index, [id, name]] of connection.entries()) {
        const { ports } = nodes.get(id)
        const endpoints = ports[name] ??= []
        endpoints.push(pair[index])
      }
    }
    const tasks = Array.from(nodes, async ([id, { program, settings, ports }]) => {
      signal?.throwIfAborted()
      let dispose
      function onAction(handler) {
        if (typeof handler !== 'function') throw new TypeError('Expected an action handler')
        controller.signal.throwIfAborted()
        dispose?.()
        dispose = bindAction?.(id, handler)
        return dispose ?? (() => {})
      }
      try {
        await program({
          nodeId: id, ports, settings, signal: controller.signal, onAction,
          report: value => report?.(id, value),
        })
      } finally {
        dispose?.()
      }
    })
    await Promise.race([Promise.all(tasks), cancelled])
    signal?.throwIfAborted()
  } catch (error) {
    controller.abort(error)
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    for (const disconnect of close) disconnect()
  }
}
