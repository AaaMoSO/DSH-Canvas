/**
 * ComfyUI workflow adapter — an extension capability, not node content.
 *
 * The editor itself stores its own graph shape; this module is the only place that knows the
 * ComfyUI frontend file format. It is loaded by the canvas at runtime, so removing this folder
 * removes the ComfyUI import/export capability without touching any node or workflow.
 *
 * The adapter receives what it cannot know on its own from the canvas:
 *   ctx.nodeHeight(node)      – the height the canvas would draw a node at
 *   ctx.presetOf(colorId)     – `{ header, body }` for a node colour preset
 *   ctx.presetByBody(bgcolor) – the preset whose body colour matches
 *   ctx.widgetInputNames(node)– names drawn as controls instead of sockets
 */

const BORDER = 1
const HEADER_H = 30
const NODE_W = 190
const WILDCARD_TYPE = '*'

function uid(prefix) {
  return prefix + Math.random().toString(36).slice(2, 9)
}

function num(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function exportType(type) {
  return type === 'any' || type === undefined || type === null ? WILDCARD_TYPE : type
}

// The core serializes only its own fields. Preserve the rest in document.extra and
// index originals by Canvas id so reordering/deleting nodes never moves metadata.
const META = '__dshComfy'
const validId = (id) => Number.isSafeInteger(id) || (typeof id === 'string' && id !== '')
function check(condition, detail) {
  if (!condition) throw new Error('无法无损转换 ComfyUI 工作流，已阻止回写：' + detail)
}

function readLink(entry) {
  const [id, from, output, to, input, type] = Array.isArray(entry) ? entry
    : [entry?.id, entry?.origin_id, entry?.origin_slot, entry?.target_id, entry?.target_slot, entry?.type]
  check(validId(id) && validId(from) && validId(to) && Number.isInteger(output) && Number.isInteger(input), '连线格式无效')
  return { id, from, output, to, input, type }
}

function widgetData(item, ctx) {
  const values = item.widgets_values ?? []
  check(Array.isArray(values) || typeof values === 'object', '控件格式无效')
  if (!Array.isArray(values)) return { widgets: { ...values }, names: null }
  const names = ctx.widgetNamesOf?.({ type: item.type }) ?? []
  const widgets = Object.create(null)
  // ComfyUI inserts a front-end-only control after seed/noise_seed. Preserve its
  // original position and map the following parameters to their actual names.
  let next = 0
  const keys = values.map((value, index) => {
    if (index > 0 && ['seed', 'noise_seed'].includes(names[next - 1]) &&
      ['fixed', 'randomize', 'increment', 'decrement'].includes(value) && values.length > names.length) return null
    const key = names[next++] || ('widget_' + index)
    check(!Object.hasOwn(widgets, key), '重复的控件名称 ' + key)
    widgets[key] = value
    return key
  })
  return { widgets, names: keys }
}

function parseWorkflow(raw, ctx) {
  if (!Array.isArray(raw?.nodes) || !raw.nodes.some((node) => node?.pos !== undefined)) return null
  check(Array.isArray(raw.links ?? []), '不支持的连线格式')
  check(!raw.extra || (typeof raw.extra === 'object' && !Array.isArray(raw.extra) && !Object.hasOwn(raw.extra, META)), '扩展元数据冲突')
  const { nodes: originals, links: wires = [], groups = [], config = {}, extra = {}, ...header } = raw
  check(Array.isArray(groups) && config && typeof config === 'object' && !Array.isArray(config), '分组或配置格式无效')
  const meta = { header, nodes: {}, links: {}, originalSource: extra?.comfyuiSource }
  const byId = new Map()
  const nodes = originals.map((item) => {
    check(validId(item?.id) && !byId.has(item.id) && typeof item.type === 'string' && item.type.trim(), '节点 ID 或类型无效')
    const id = uid('n')
    const color = ctx.presetByBody(String(item.bgcolor ?? '').toLowerCase())?.id ?? null
    const { widgets, names } = widgetData(item, ctx)
    const ports = (list, prefix) => {
      check(Array.isArray(list), '端口列表无效')
      return list.map((slot) => {
        check(typeof slot?.name === 'string' && slot.name, '缺少端口名称')
        return { id: uid(prefix), name: slot.name, type: typeof slot.type === 'string' ? slot.type : WILDCARD_TYPE }
      })
    }
    const node = {
      id, type: item.type, mode: num(item.mode, 0), color, widgets,
      title: item.title || item.type,
      x: num(item.pos?.[0], 100) - BORDER, y: num(item.pos?.[1], 100) - BORDER - HEADER_H,
      w: num(item.size?.[0], NODE_W) + 2 * BORDER, h: num(item.size?.[1], 0) + 2 * BORDER + HEADER_H,
      inputs: ports(item.inputs ?? [], 'i'), outputs: ports(item.outputs ?? [], 'o'),
    }
    byId.set(item.id, node)
    meta.nodes[id] = { item, names, color }
    return node
  })
  const ids = new Map()
  const targets = new Set()
  const links = wires.map((entry) => {
    const { id, from, output, to, input } = readLink(entry)
    const source = byId.get(from)
    const target = byId.get(to)
    const out = source?.outputs[output]
    const into = target?.inputs[input]
    check(out && into && !ids.has(id) && !targets.has(into.id), '无法解析或重复的连线 ' + id)
    ids.set(id, { into, out })
    targets.add(into.id)
    const key = uid('l')
    meta.links[key] = entry
    return { id: key, from: [source.id, out.id], to: [target.id, into.id] }
  })
  for (const item of originals) {
    const node = byId.get(item.id)
    for (const [i, slot] of (item.inputs ?? []).entries()) {
      check(slot.link == null || ids.get(slot.link)?.into === node.inputs[i], '输入端口引用的连线不一致')
    }
    for (const [i, slot] of (item.outputs ?? []).entries()) {
      check((slot.links ?? []).every((id) => ids.get(id)?.out === node.outputs[i]), '输出端口引用的连线不一致')
    }
  }
  return { nodes, links, groups, config, extra: { ...extra, [META]: meta } }
}

// A conversion may lose sockets during normalization if the installed node pack
// no longer matches the file. Validate before permitting edits or execution.
function validateImport(original, graph) {
  const originals = new Map(original.nodes.map((node) => [node.id, node]))
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const links = new Map(graph.links.map((link) => [link.id, link]))
  check(graph.extra?.[META] && original.nodes.every((node) => nodes.has(node.id)), '节点或来源信息缺失')
  function portIdentity(ports, id) {
    const index = ports.findIndex((port) => port.id === id)
    if (index < 0) return null
    const name = ports[index].name
    const occurrence = ports.slice(0, index).filter((port) => port.name === name).length
    return JSON.stringify([name, occurrence])
  }
  const same = (before, after, side) => {
    if (before[0] !== after[0]) return false
    const key = portIdentity(originals.get(before[0])[side], before[1])
    return key !== null && key === portIdentity(nodes.get(after[0])[side], after[1])
  }
  for (const wire of original.links) {
    const next = links.get(wire.id)
    check(next && same(wire.from, next.from, 'outputs') && same(wire.to, next.to, 'inputs'),
      '节点库无法恢复连线 ' + wire.id)
  }
}

function originalSlots(current, stored, label) {
  const pools = new Map()
  for (const slot of stored ?? []) {
    if (!pools.has(slot.name)) pools.set(slot.name, [])
    pools.get(slot.name).push(slot)
  }
  const rows = current.map((port) => ({ port, old: pools.get(port.name)?.shift() }))
  for (const pool of pools.values()) check(!pool.length, label + ' 的原始端口缺失')
  return rows
}

function saveWidgets(node, record, ctx) {
  const original = record?.item.widgets_values
  const values = ctx.widgetValues?.(node) ?? node.widgets
  if (original === undefined) return Array.isArray(values) ? values : undefined
  const names = [...ctx.widgetInputNames(node)]
  const store = { ...(node.widgetStore ?? (Array.isArray(node.widgets) ? {} : node.widgets)) }
  if (Array.isArray(values)) names.forEach((key, i) => { if (values[i] !== undefined) store[key] = values[i] })
  if (record.names === null) return { ...original, ...store }
  const saved = original.map((value, index) => {
    const key = record.names[index]
    if (key == null) return value
    const name = /^widget_\d+$/.test(key) && !Object.hasOwn(store, key) ? names[index] : key
    return name && Object.hasOwn(store, name) ? store[name] : value
  })
  if (Array.isArray(values)) {
    const mapped = record.names.filter((key) => key !== null).length
    if (values.length > mapped) saved.push(...values.slice(mapped))
  }
  return saved
}

function serializeWorkflow(graph, ctx) {
  const { [META]: meta, comfyuiSource, ...extra } = graph.extra ?? {}
  check(!comfyuiSource || meta, '缺少原始后端文件信息，请重新打开工作流')
  const header = meta?.header ?? { version: 0.4 }
  if (meta?.originalSource !== undefined) extra.comfyuiSource = meta.originalSource
  const modern = Number(header.version) >= 1
  let nodeCounter = num(header.state?.lastNodeId ?? header.last_node_id, 0)
  let linkCounter = num(header.state?.lastLinkId ?? header.last_link_id, 0)
  for (const { item } of Object.values(meta?.nodes ?? {})) nodeCounter = Math.max(nodeCounter, num(item.id, 0))
  for (const item of Object.values(meta?.links ?? {})) linkCounter = Math.max(linkCounter, num(readLink(item).id, 0))
  const byId = new Map()
  const used = new Set(graph.links.map((wire) => JSON.stringify(wire.to)))
  const nodes = graph.nodes.map((node, index) => {
    const record = meta?.nodes[node.id]
    const old = record?.item
    check(!old || old.type === node.type, '节点类型变化 ' + node.title)
    const widgets = new Set(ctx.widgetInputNames(node))
    const ins = originalSlots(node.inputs, old?.inputs, node.type).filter(({ port, old }) =>
      old || !widgets.has(port.name) || used.has(JSON.stringify([node.id, port.id])))
    const outs = originalSlots(node.outputs, old?.outputs, node.type)
    const entry = {
      ...(old ?? { id: ++nodeCounter, flags: {}, order: index, properties: { 'Node name for S&R': node.type } }),
      type: node.type, mode: num(node.mode, 0),
      pos: [node.x + BORDER, node.y + BORDER + HEADER_H],
      size: [node.w - 2 * BORDER, ctx.nodeHeight(node) - 2 * BORDER - HEADER_H],
      inputs: ins.map(({ port, old }) => ({ ...(old ?? { name: port.name, type: exportType(port.type),
        ...(widgets.has(port.name) ? { widget: { name: port.name } } : {}) }), link: null })),
      outputs: outs.map(({ port, old }) => ({ ...(old ?? { name: port.name, type: exportType(port.type) }),
        links: old?.links === null ? null : [] })),
    }
    if (node.title && node.title !== node.type) entry.title = node.title
    else if (old?.title !== node.title) delete entry.title
    if (node.color !== record?.color) {
      const preset = ctx.presetOf(node.color)
      if (preset) { entry.color = preset.header; entry.bgcolor = preset.body }
      else { delete entry.color; delete entry.bgcolor }
    }
    const values = saveWidgets(node, record, ctx)
    if (values !== undefined) entry.widgets_values = values
    check(!byId.has(node.id), '重复节点 ID')
    const slots = (rows) => {
      const positions = new Map(rows.map(({ port }, i) => [port.id, i]))
      check(positions.size === rows.length, '端口 ID 重复')
      return positions
    }
    byId.set(node.id, { entry, ins: slots(ins), outs: slots(outs) })
    return entry
  })
  const links = graph.links.map((wire) => {
    const src = byId.get(wire.from[0])
    const dst = byId.get(wire.to[0])
    const output = src?.outs.get(wire.from[1])
    const input = dst?.ins.get(wire.to[1])
    check(output !== undefined && input !== undefined && dst.entry.inputs[input].link == null, '无法恢复连线 ' + wire.id)
    const old = meta?.links[wire.id]
    const out = src.entry.outputs[output]
    const { id, type } = old ? readLink(old) : { id: ++linkCounter, type: out.type }
    if (out.links === null) out.links = []
    out.links.push(id)
    dst.entry.inputs[input].link = id
    if (Array.isArray(old) || (!old && !modern)) {
      return [id, src.entry.id, output, dst.entry.id, input, type, ...(old?.slice(6) ?? [])]
    }
    return { ...old, id, origin_id: src.entry.id, origin_slot: output, target_id: dst.entry.id, target_slot: input, type }
  })
  const counters = modern
    ? { state: { ...header.state, lastNodeId: nodeCounter, lastLinkId: linkCounter } }
    : { last_node_id: nodeCounter, last_link_id: linkCounter }
  return { ...header, ...counters, nodes, links, groups: graph.groups ?? [], config: graph.config ?? {}, extra }
}

export const adapter = {
  id: 'comfyui', name: 'ComfyUI 工作流', extension: 'json',
  parse: parseWorkflow, validateImport, serialize: serializeWorkflow,
}

const EXT = '/node-canvas/ext/comfyui'

async function call(pathname, init) {
  const response = await fetch(EXT + pathname, init === undefined ? { cache: 'no-store' } : { cache: 'no-store', ...init })
  const payload = await response.json().catch(() => null)
  if (response.ok !== true || payload?.ok !== true) {
    throw Object.assign(new Error(payload?.error ?? 'HTTP ' + response.status), { status: response.status })
  }
  return payload
}

/**
 * ComfyUI as an execution backend: the canvas edits node shapes, ComfyUI does the computing.
 * Everything here goes through the routes this extension's host.mjs registered.
 */
const backend = {
  id: 'comfyui',
  name: 'ComfyUI',
  /** True when the service already answers; asking must not start anything. */
  async probe() {
    const info = await this.status()
    return info !== null && info.reachable === true
  },
  /** The host's view of the service, including a boot that is already in flight. */
  async status() {
    try {
      const payload = await call('/service/status')
      return {
        reachable: payload.reachable === true,
        ready: payload.status === 'ready',
        starting: payload.status === 'starting',
        startedAt: payload.startedAt,
        error: payload.error,
      }
    } catch {
      return null
    }
  },
  async prepare() {
    // The host boots ComfyUI in the background; only the shapes need to wait for it here.
    const started = await call('/service/start', { method: 'POST' })
    if (started.alreadyRunning !== true) {
      const deadline = Date.now() + 10 * 60 * 1000
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        const info = await this.status()
        if (info !== null && info.ready === true) break
        if (info !== null && info.starting !== true) throw new Error(info.error ?? 'ComfyUI 启动失败')
        if (Date.now() > deadline) throw new Error('ComfyUI 启动超时')
      }
    }
    const payload = await call('/nodes')
    // ComfyUI's nodes arrive split by the pack they came from.
    return Array.isArray(payload.packs) ? payload.packs : (payload.pack ?? [])
  },
  async deactivate() {
    return call('/service/stop', { method: 'POST' })
  },
  async start({ prompt, label }) {
    const payload = await call('/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, clientId: label }),
    })
    return { id: payload.promptId }
  },
  async poll(id) {
    const payload = await call('/run/' + encodeURIComponent(id))
    return { status: payload.status, error: payload.error, images: payload.images ?? [] }
  },
  async cancel(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('缺少 promptId。')
    return call('/interrupt', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ promptId: id }),
    })
  },
  /**
   * A new workflow for this source. The canvas asks instead of assuming: ComfyUI's new workflow is
   * an empty graph, and it only becomes a file here when the user names it.
   */
  newWorkflow() {
    return { nodes: [], links: [], groups: [], extra: {}, config: {} }
  },
  /**
   * This source's menu: one row, the workflow library. The panel is the canvas' own list today —
   * the row belongs to this extension, so what it shows can change here without touching the canvas.
   */
  menu: {
    items: [{
      id: 'workflows',
      panel(context) {
        // The rows this source has, then the lines that explain an empty list, then the two dashed
        // slots. Composed here, so what this row shows is this extension's to change.
        return [
          ...context.workflowList(),
          ...context.workflowHints(),
          ...context.workflowSlots(),
        ]
      },
    }],
  },
  /** Import: a ComfyUI workflow file, read by the adapter this same extension registered. */
  importWorkflow(file, context) {
    return { graph: context.parse(file.text) }
  },
  /** Save the edited graph where ComfyUI's workflow list reads it. */
  async writeWorkflow(name, workflow, { expectedRevision } = {}) {
    const { revision } = await call('/workflow/write', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, workflow, expectedRevision }),
    })
    return { revision }
  },
  async listWorkflows() {
    const payload = await call('/workflow/list')
    return payload.workflows ?? []
  },
  /** Rename one of ComfyUI's own workflow files. */
  async renameWorkflow(from, to, { expectedRevision } = {}) {
    return call('/workflow/rename', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from, to, expectedRevision }),
    })
  },
  /** Delete one of ComfyUI's own workflow files. */
  async deleteWorkflow(name, { expectedRevision } = {}) {
    return call('/workflow/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, expectedRevision }),
    })
  },
  async readWorkflow(name) {
    return (await backend.readVersioned(name)).text
  },
  async readVersioned(name) {
    const payload = await call('/workflow/read?name=' + encodeURIComponent(name))
    return { text: payload.text, revision: payload.revision }
  },
}

/** Entry point used by the canvas: an extension registers capabilities, it does not replace any. */
export function setup(api) {
  api.registerWorkflowFormat(adapter)
  api.registerBackend(backend)
}
