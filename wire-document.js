import { WorkflowError } from './workflow-storage.js'

// Connections are unordered. Columns, port IDs and link IDs belong to the designer.
const format = 'canvas-wire'
const version = 1
const reserved = new Set(['__proto__', 'prototype', 'constructor'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function check(condition, message) {
  if (!condition) throw new WorkflowError(400, `Invalid wire document: ${message}`)
}

function validateJson(value, depth = 0) {
  check(depth <= 100, 'metadata nested too deeply')
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return
  if (Array.isArray(value)) {
    for (const item of value) validateJson(item, depth + 1)
    return
  }
  check(record(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'expected plain JSON data')
  for (const [key, item] of Object.entries(value)) {
    check(!reserved.has(key), 'unsafe property name')
    validateJson(item, depth + 1)
  }
}

function label(value, field, blank = false) {
  check(typeof value === 'string' && (blank || value.trim()) && !reserved.has(value)
    && !/[\x00-\x1f\x7f]/.test(value), `invalid ${field}`)
}

function indexNode(nodes, node, draft) {
  check(record(node), 'expected node')
  label(node.id, 'instance id')
  label(node.type, 'instance type', draft)
  check(!nodes.has(node.id), `duplicate instance ${node.id}`)
  const ids = new Map(), names = new Map()
  for (const side of ['inputs', 'outputs']) {
    if (node[side] === undefined) continue
    check(Array.isArray(node[side]), `invalid ${side}`)
    for (const port of node[side]) {
      check(record(port), 'expected port')
      label(port.id, 'port id')
      label(port.name, 'port name', draft)
      if (port.type !== undefined) check(typeof port.type === 'string', 'invalid port type')
      const name = port.name.trim() ? port.name : port.id
      check(!ids.has(port.id), `duplicate port id ${node.id}.${port.id}`)
      check(!names.has(name), `duplicate port name ${node.id}.${name}`)
      ids.set(port.id, name)
      names.set(name, port.id)
    }
  }
  nodes.set(node.id, { ids, names, node })
}

function endpoint(nodes, pair, decode, inferSide) {
  check(Array.isArray(pair) && pair.length === 2, 'expected [instance, port]')
  const [id, port] = pair
  label(id, 'endpoint instance')
  label(port, 'endpoint port')
  const index = nodes.get(id)
  check(index, `unknown instance ${id}`)
  if (inferSide && !index.names.has(port)) {
    // Headless documents have no port IDs or columns. Pick a column on first use.
    index.node[inferSide].push({ id: port, name: port, type: '*' })
    index.names.set(port, port)
  }
  const mapped = (decode ? index.names : index.ids).get(port)
  check(mapped !== undefined, `unknown port ${id}.${port}`)
  return [id, mapped]
}

function checkLink(ids, pairs, id, a, b) {
  label(id, 'link id')
  check(!ids.has(id), `duplicate link id ${id}`)
  ids.add(id)
  const left = JSON.stringify(a), right = JSON.stringify(b)
  check(left !== right, 'cannot connect an endpoint to itself')
  const key = left < right ? `${left}|${right}` : `${right}|${left}`
  check(!pairs.has(key), 'duplicate connection')
  pairs.add(key)
}

function encode(graph, draft) {
  validateJson(graph)
  check(record(graph) && Array.isArray(graph.nodes) && Array.isArray(graph.links), 'expected nodes and links')
  const { nodes, links, ...layout } = graph
  check(!Object.hasOwn(layout, 'graph'), 'nested graph')
  const index = new Map(), ids = new Set(), pairs = new Set()
  const instances = [], connections = []
  layout.nodes = nodes.map(node => {
    indexNode(index, node, draft)
    const { id, type, widgets = {}, program, widgetStore, ...view } = node
    check(record(widgets), 'expected widget settings')
    instances.push({ id, type, settings: widgets })
    return { id, ...view }
  })
  layout.links = links.map(link => {
    check(record(link), 'expected link')
    const { from, to, ...view } = link
    const a = endpoint(index, from, false), b = endpoint(index, to, false)
    checkLink(ids, pairs, view.id, a, b)
    connections.push([a, b])
    return view
  })
  return { format, version, instances, connections, layout }
}

// A saved drawing may contain unfinished nodes. Running it requires names.
export function toWireDocument(graph) {
  return encode(graph, false)
}

export function fromWireDocument(document) {
  validateJson(document)
  check(record(document) && document.format === format && document.version === version, 'unsupported format or version')
  check(!Object.hasOwn(document, 'graph'), 'unexpected graph')
  const { instances, connections, layout = {} } = document
  check(Array.isArray(instances) && Array.isArray(connections), 'expected instances and connections')
  check(record(layout) && !Object.hasOwn(layout, 'graph'), 'invalid layout')
  const { nodes: views, links: edges, ...graph } = layout
  const byId = new Map()
  if (views !== undefined) {
    check(Array.isArray(views) && views.length === instances.length, 'invalid node layout')
    for (const view of views) {
      check(record(view) && !byId.has(view.id), 'invalid or duplicate node layout')
      check(!['type', 'widgets', 'widgetStore', 'program'].some(key => Object.hasOwn(view, key)), 'unexpected node layout field')
      byId.set(view.id, view)
    }
  }
  if (edges !== undefined) check(Array.isArray(edges) && edges.length === connections.length, 'invalid link layout')
  const index = new Map(), ids = new Set(), pairs = new Set()
  graph.nodes = instances.map((instance, i) => {
    check(record(instance) && !Object.hasOwn(instance, 'program'), 'invalid instance')
    const { id, type, settings = {} } = instance
    check(record(settings), 'expected instance settings')
    const view = views === undefined ? { x: 48 + i % 4 * 240, y: 48 + Math.floor(i / 4) * 180, inputs: [], outputs: [] } : byId.get(id)
    check(view, 'missing node layout')
    const node = { ...view, id, type, widgets: settings }
    indexNode(index, node, true)
    return node
  })
  graph.links = connections.map((pair, i) => {
    check(Array.isArray(pair) && pair.length === 2, 'expected two endpoints')
    const view = edges === undefined ? { id: `wire-${i + 1}` } : edges[i]
    check(record(view) && !Object.hasOwn(view, 'from') && !Object.hasOwn(view, 'to'), 'invalid link layout')
    const from = endpoint(index, pair[0], true, views === undefined && 'outputs')
    const to = endpoint(index, pair[1], true, views === undefined && 'inputs')
    checkLink(ids, pairs, view.id, from, to)
    return { ...view, from, to }
  })
  return graph
}

export const wireCodec = Object.freeze({ format, version, encode: graph => encode(graph, true), decode: fromWireDocument })
