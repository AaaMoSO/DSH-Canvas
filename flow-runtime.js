// Flow controls are executor primitives. SKIP never crosses a program boundary: null remains data.
export const SKIP = Symbol('branch not taken')
export const FLOW_PACK = '流程控制'
export const FLOW_TYPES = new Set(['NCValue', 'NCAdd', 'NCCompare', 'NCIf', 'NCMerge', 'NCSet', 'NCGet', 'NCLoop', 'NCSubflow', 'NCReview'])

export function controlType(spec) {
  if (spec.pack && spec.pack !== FLOW_PACK) return null
  return FLOW_TYPES.has(spec.class_type) ? spec.class_type : null
}

function number(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('expected a finite number')
  return value
}

function required(inputs, name) {
  if (!Object.hasOwn(inputs, name)) throw new Error('missing input ' + name)
  return inputs[name]
}

function variable(inputs) {
  const key = required(inputs, 'name')
  if (typeof key !== 'string' || !key.trim()) throw new Error('expected a variable name')
  return key.trim()
}

export function shouldSkip(type, inputs) {
  return type !== 'NCMerge' && Object.values(inputs).includes(SKIP)
}

function primitive(type, inputs, variables) {
  switch (type) {
    case 'NCValue': return [required(inputs, 'value')]
    case 'NCAdd': return [number(number(inputs.value) + number(inputs.delta ?? 1))]
    case 'NCCompare': {
      const a = number(inputs.value)
      const b = number(inputs.reference)
      switch (inputs.op) {
        case '<': return [a < b]
        case '<=': return [a <= b]
        case '==': return [a === b]
        case '!=': return [a !== b]
        case '>=': return [a >= b]
        case '>': return [a > b]
        default: throw new Error('invalid comparison operator')
      }
    }
    case 'NCIf': {
      const condition = required(inputs, 'condition')
      if (typeof condition !== 'boolean') throw new Error('condition must be a boolean')
      const value = required(inputs, 'value')
      return condition ? [value, SKIP] : [SKIP, value]
    }
    case 'NCMerge': {
      const live = ['a', 'b'].filter((name) => Object.hasOwn(inputs, name) && inputs[name] !== SKIP)
      if (live.length > 1) throw new Error('merge requires mutually exclusive branches')
      return [live.length ? inputs[live[0]] : SKIP]
    }
    case 'NCSet': {
      const value = required(inputs, 'value')
      variables.set(variable(inputs), value)
      return [value]
    }
    case 'NCGet': {
      const name = variable(inputs)
      if (!variables.has(name)) throw new Error('unset variable ' + name + ' (wire NCSet to after)')
      return [variables.get(name)]
    }
    default: throw new Error('unsupported control ' + type)
  }
}

// A subgraph is data-only: no imports, free-form source, file references, side effects or recursion.
// References use {"ref":"id","slot":0}, leaving every array literal unambiguous.
const isRef = (item) => item !== null && typeof item === 'object' && Object.hasOwn(item, 'ref')
function compileBody(text) {
  if (typeof text !== 'string' || text.length > 65536) throw new Error('body must be JSON text up to 64 KiB')
  const body = JSON.parse(text)
  if (!Array.isArray(body?.nodes) || body.nodes.length > 64 || !isRef(body.result)) {
    throw new Error('expected body.nodes (up to 64) and a result reference')
  }
  const slots = new Map([['$value', 1], ['$index', 1]])
  function check(input) {
    if (!isRef(input)) return
    const slot = input.slot ?? 0
    if (!slots.has(input.ref) || !Number.isInteger(slot) || slot < 0 || slot >= slots.get(input.ref)) {
      throw new Error('unknown or forward subflow reference (cycle?): ' + input.ref)
    }
  }
  for (const node of body.nodes) {
    if (!node || typeof node.id !== 'string' || !node.id || slots.has(node.id)
        || !FLOW_TYPES.has(node.type) || ['NCLoop', 'NCSubflow', 'NCReview'].includes(node.type)
        || Object.keys(node).some((key) => !['type', 'id', 'inputs'].includes(key))
        || !node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) {
      throw new Error('invalid subflow node: only non-recursive control primitives are allowed')
    }
    Object.values(node.inputs).forEach(check)
    slots.set(node.id, node.type === 'NCIf' ? 2 : 1)
  }
  check(body.result)
  if (body.until !== undefined && !isRef(body.until)) throw new Error('until must be a boolean reference')
  check(body.until)
  return body
}

export async function runControl(type, inputs, run, onIteration) {
  if (type !== 'NCLoop' && type !== 'NCSubflow') return primitive(type, inputs, run.variables)
  const count = type === 'NCLoop' ? inputs.count : 1
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('loop count must be 1..100')
  let value = required(inputs, 'value')
  const body = compileBody(inputs.body)
  // Private locals survive iterations but do not leak into other loops or parent runs.
  const locals = new Map()
  for (let i = 0; i < count; i++) {
    if (i > 0) await new Promise((resolve) => setImmediate(resolve))
    run.abort.signal.throwIfAborted()
    const slots = new Map([['$value', [value]], ['$index', [i]]])
    const resolve = (v) => isRef(v) ? slots.get(v.ref)[v.slot ?? 0] : v
    for (const node of body.nodes) {
      if (--run.flowBudget < 0) throw new Error('subflow budget exceeded (10000 steps per run)')
      const args = Object.fromEntries(Object.entries(node.inputs).map(([k, v]) => [k, resolve(v)]))
      slots.set(node.id, shouldSkip(node.type, args) ? [SKIP, SKIP] : primitive(node.type, args, locals))
    }
    value = resolve(body.result)
    if (value === SKIP) throw new Error('subflow result is on an inactive branch: merge before returning')
    const stop = body.until === undefined ? false : resolve(body.until)
    if (typeof stop !== 'boolean') throw new Error('until must resolve to a boolean')
    onIteration(i + 1)
    if (type === 'NCSubflow') return [value]
    if (stop || i + 1 === count) return [value, i + 1]
  }
}
