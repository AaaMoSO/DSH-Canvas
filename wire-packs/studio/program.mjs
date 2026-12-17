const defaults = { r: 89, g: 106, b: 255 }
const channels = ['r', 'g', 'b']
function rgb(src, fallback = defaults) {
  const value = {}
  for (const key of channels) {
    const n = src?.[key] ?? fallback[key]
    if (!Number.isFinite(n)) throw new TypeError(`Invalid channel ${key}`)
    value[key] = Math.round(Math.min(255, Math.max(0, n)))
  }
  value.hex = '#' + channels.map(k => value[k].toString(16).padStart(2, '0')).join('').toUpperCase()
  return value
}
function parse(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return rgb(defaults)
  return rgb(Object.fromEntries(channels.map((k, i) => [k, parseInt(hex.slice(i * 2 + 1, i * 2 + 3), 16)])))
}
function palette(color) {
  // Five usable steps even at the extremes: blend toward both paper and ink.
  const colors = [0.78, 0.43, 0, -0.33, -0.65].map(amount => {
    const mix = k => color[k] * (1 - Math.abs(amount)) + Math.max(0, amount) * 255
    return rgb({ r: mix('r'), g: mix('g'), b: mix('b') }).hex
  })
  return { ...color, colors }
}

// Acknowledgements, edits and picks may overlap. Sequence writes independently
// on each wire, while keeping both readers available for incoming messages.
function peers(ports) {
  return (ports.color ?? []).map(port => {
    let tail = Promise.resolve()
    const pending = new Map()
    return {
      receive: () => port.receive(),
      send(msg) {
        // A color is state. Replace a queued stale value, never a different kind of message.
        const next = pending.get(msg.kind)
        if (next) {
          next.value = msg
          return next.sent
        }
        const queued = { value: msg }
        pending.set(msg.kind, queued)
        queued.sent = tail.then(() => {
          pending.delete(msg.kind)
          return port.send(queued.value)
        })
        tail = queued.sent.catch(() => {})
        return queued.sent
      },
    }
  })
}
async function listen(lines, signal, handle) {
  if (!lines.length) {
    if (signal.aborted) return
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return
  }
  // Never block a reader on a reply: full slots in both directions would deadlock.
  let fail
  const failed = new Promise((_, reject) => { fail = reject })
  const readers = lines.map(async line => {
    while (!signal.aborted) handle(await line.receive(), line).catch(fail)
  })
  await Promise.race([Promise.all(readers), failed])
}

export const programs = {
  async WireMixer({ ports, settings, signal, report, onAction }) {
    const lines = peers(ports)
    let current = rgb(settings)
    let sequence = 0
    async function publish(color, source) {
      current = color
      const id = ++sequence
      report({ ...color, ack: null, source })
      await Promise.all(lines.map(line => line.send({ kind: 'color', id, ...color })))
      return color
    }
    let source = 'initial'
    onAction(async (action, payload) => {
      if (action !== 'set' || !channels.some(k => Number.isFinite(payload?.[k]))) throw new Error('Expected set({r,g,b})')
      source = 'mixer'
      return publish(rgb(payload, current), source)
    })
    await publish(current, source)
    await listen(lines, signal, async msg => {
      if (msg?.kind === 'ack' && msg.id === sequence && msg.hex === current.hex) {
        report({ ...current, ack: current.hex, source })
      } else if (msg?.kind === 'pick') {
        source = 'palette'
        await publish(rgb(msg), source)
      }
    })
  },

  async WirePalette({ ports, settings, signal, report, onAction }) {
    const lines = peers(ports)
    let current = palette(parse(settings?.base))
    report(current)
    onAction(async (action, payload) => {
      const index = payload?.index
      if (action !== 'pick' || !Number.isInteger(index) || index < 0 || index > 4) throw new Error('Expected pick({index:0..4})')
      const color = parse(/^#[0-9a-f]{6}$/i.test(payload.hex) ? payload.hex : current.colors[index])
      current = palette(color)
      report(current)
      await Promise.all(lines.map(line => line.send({ kind: 'pick', ...color })))
      return color
    })
    await listen(lines, signal, async (msg, line) => {
      if (msg?.kind !== 'color') return
      current = palette(rgb(msg))
      report(current)
      await line.send({ kind: 'ack', id: msg.id, hex: current.hex })
    })
  },
}
