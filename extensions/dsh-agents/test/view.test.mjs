import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  SESSION_CATALOG_PATH, agentSessionOptions, loadSessions, normalizeSessions,
  parseAgentSettings, sessionLabel, views,
} from '../view.mjs'
import { describe } from '../../../wire-views.mjs'

const pack = JSON.parse(await readFile(new URL('../pack.json', import.meta.url)))
const definition = describe({ ...pack.nodes[0], display_name: pack.nodes[0].title, localType: pack.nodes[0].type })
const ALPHA = 'session-alpha-12345678'
const BETA = 'session-beta-87654321'
const MISSING = 'session-archived-0000'
const payloadSessions = [
  { sessionId: ALPHA, title: '整理提示词', cwd: 'D:\\work\\alpha', running: false },
  { sessionId: BETA, title: '', cwd: 'D:\\work\\beta', running: true },
]
const noisySessions = [
  ...payloadSessions,
  { sessionId: ALPHA, title: '重复项' },
  { sessionId: '', title: '无效' },
  null,
]

/** A tiny React hook runtime: enough to mount the real view, run effects and re-render after updates. */
function createApp(initial = {}) {
  const props = {
    definition,
    params: { settings: '', prompt: '' },
    title: undefined,
    result: undefined,
    status: undefined,
    error: undefined,
    running: false,
    connected: [],
    ...initial,
  }
  const changes = []
  const ports = []
  const hooks = []
  const controls = { selects: [], inputs: [], buttons: [] }
  let cursor = 0
  let dirty = false
  let tree = null
  let pendingEffects = []

  const React = {
    Fragment: Symbol('fragment'),
    useState(initialValue) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { kind: 'state', value: typeof initialValue === 'function' ? initialValue() : initialValue }
      const slot = hooks[index]
      return [slot.value, next => {
        slot.value = typeof next === 'function' ? next(slot.value) : next
        dirty = true
      }]
    },
    useEffect(fn, deps) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { kind: 'effect' }
      hooks[index].fn = fn
      hooks[index].deps = deps
      pendingEffects.push(index)
    },
    useRef(initialValue) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { kind: 'ref', current: initialValue }
      return hooks[index]
    },
    createElement(type, elementProps, ...children) {
      const own = elementProps || {}
      const flat = children.flat(Infinity).filter(child => child !== null && child !== undefined && typeof child !== 'boolean')
      if (typeof type === 'function') return type({ ...own, children: flat })
      const node = { type, props: own, children: flat }
      if (type === 'select') controls.selects.push(node)
      else if (type === 'input') controls.inputs.push(node)
      else if (type === 'button') controls.buttons.push(node)
      return node
    },
  }

  props.update = patch => {
    changes.push(patch)
    props.params = { ...props.params, ...patch }
    dirty = true
  }
  const Port = portProps => {
    ports.push({ id: portProps.id, side: definition.ports.find(port => port.id === portProps.id)?.side })
    return { type: 'port', props: portProps, children: [] }
  }

  function renderNow() {
    cursor = 0
    pendingEffects = []
    controls.selects.length = 0
    controls.inputs.length = 0
    controls.buttons.length = 0
    ports.length = 0
    dirty = false
    tree = views.DSHAgentCall({ ...props, React, Port })
    for (const index of pendingEffects) {
      const slot = hooks[index]
      const same = Array.isArray(slot.deps) && Array.isArray(slot.prevDeps)
        && slot.deps.length === slot.prevDeps.length
        && slot.deps.every((value, at) => Object.is(value, slot.prevDeps[at]))
      if (same) continue
      slot.prevDeps = slot.deps
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = slot.fn()
    }
  }

  async function settle() {
    renderNow()
    for (let round = 0; round < 10; round += 1) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (dirty) renderNow()
    }
    return tree
  }

  return { props, changes, ports, controls, settle, get tree() { return tree } }
}

function stubCatalog(t, handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = (url, init) => {
    calls.push({ url, init })
    return handler(url, init, calls.length)
  }
  t.after(() => { globalThis.fetch = original })
  return calls
}
const serve = sessions => async () => ({ ok: true, status: 200, json: async () => ({ ok: true, sessions }) })

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children || []) {
    const hit = findNode(child, predicate)
    if (hit) return hit
  }
  return null
}
const textOf = node => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children || []).map(textOf).join(' ')
}
const byClass = (node, className) => findNode(node, item => (
  typeof item.props?.className === 'string' && item.props.className.split(/\s+/).includes(className)
))
const stageText = app => textOf(byClass(app.tree, 'da-stage'))
const buttonByClass = (app, className) => app.controls.buttons.find(button => (
  String(button.props.className || '').split(/\s+/).includes(className)
))
const selectOptions = select => select.children
  .filter(child => child?.type === 'option')
  .map(option => ({ value: option.props.value, label: textOf(option), disabled: option.props.disabled === true }))

test('settings and catalog helpers are defensive and keep only safe session fields', () => {
  assert.deepEqual(parseAgentSettings(''), {})
  assert.deepEqual(parseAgentSettings(undefined), {})
  assert.deepEqual(parseAgentSettings('   '), {})
  assert.deepEqual(parseAgentSettings(JSON.stringify({ sessionId: ALPHA, extra: 1 })), { sessionId: ALPHA, extra: 1 })
  assert.equal(parseAgentSettings('{bad'), null)
  assert.equal(parseAgentSettings('[]'), null)
  assert.equal(parseAgentSettings(42), null)

  assert.deepEqual(normalizeSessions({ ok: true, sessions: noisySessions }), [
    { sessionId: ALPHA, title: '整理提示词', cwd: 'D:\\work\\alpha', running: false },
    { sessionId: BETA, title: '', cwd: 'D:\\work\\beta', running: true },
  ])
  assert.throws(() => normalizeSessions({ ok: false, error: '目录不可用' }), /目录不可用/)
  assert.throws(() => normalizeSessions(null), /对话目录响应无效/)
  assert.throws(() => normalizeSessions({ ok: true, sessions: 'nope' }), /对话目录响应无效/)

  assert.equal(sessionLabel({ sessionId: ALPHA, title: '整理提示词' }), '整理提示词 · …12345678')
  assert.equal(sessionLabel({ sessionId: BETA, title: '', running: true }), '运行中 · 未命名对话 · …87654321')
  assert.equal(sessionLabel({ sessionId: 'short', title: '  ' }), '未命名对话 · short')

  const missing = agentSessionOptions([{ sessionId: ALPHA, title: '可用', running: false }], MISSING)
  assert.deepEqual(missing[0], { value: MISSING, label: '已保存的对话 · 当前不可用', title: MISSING, running: false })
  assert.deepEqual(missing[1], { value: ALPHA, label: '可用 · …12345678', title: '可用', running: false })
  assert.equal(agentSessionOptions(payloadSessions, ALPHA).length, 2, 'a saved live id needs no placeholder')
})

test('loadSessions only issues an authenticated same-origin GET to the catalog', async () => {
  const calls = []
  const signal = new AbortController().signal
  const list = await loadSessions(signal, async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ ok: true, sessions: noisySessions }) }
  })
  assert.deepEqual(list.map(session => session.sessionId), [ALPHA, BETA])
  assert.equal(calls.length, 1)
  assert.equal(SESSION_CATALOG_PATH, '/conversation-api/sessions')
  assert.equal(calls[0].url, SESSION_CATALOG_PATH)
  const init = calls[0].init
  assert.equal(init.method, 'GET')
  assert.equal(init.credentials, 'same-origin')
  assert.equal(init.cache, 'no-store')
  assert.equal(init.redirect, 'error')
  assert.equal(init.signal, signal)
  assert.deepEqual(init.headers, { accept: 'application/json' })
  assert.equal('body' in init, false)
  assert.ok(!Object.keys(init.headers).some(key => /authorization|token|cookie/i.test(key)))
})

test('catalog failures surface the server message and malformed payloads are rejected', async () => {
  await assert.rejects(
    loadSessions(undefined, async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: '需要登录页面会话' }) })),
    /需要登录页面会话/,
  )
  await assert.rejects(
    loadSessions(undefined, async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthenticated' }) })),
    /unauthenticated/,
  )
  await assert.rejects(
    loadSessions(undefined, async () => ({ ok: true, status: 200, json: async () => null })),
    /无法读取对话列表/,
  )
  await assert.rejects(
    loadSessions(undefined, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, sessions: 'nope' }) })),
    /对话目录响应无效/,
  )
})

test('the card renders the saved selection, all three ports, prompt and the non-retry footer', async t => {
  const calls = stubCatalog(t, serve(payloadSessions))
  let cardProps
  const UI = {
    StudioCard: props => {
      cardProps = props
      return { type: 'card', props, children: props.children }
    },
  }
  const app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA, keep: 'yes' }), prompt: '总结一下' },
    title: '自定义标题',
    connected: ['提示词', '回复'],
    UI,
  })
  await app.settle()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/conversation-api/sessions')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.deepEqual(app.ports, [
    { id: '提示词', side: 'left' },
    { id: '文件', side: 'left' },
    { id: '回复', side: 'right' },
  ])
  assert.ok(cardProps, 'the card uses UI.StudioCard')
  assert.equal(cardProps.title, '自定义标题')
  assert.equal(cardProps.className, 'nc-agents')
  assert.equal(cardProps.badge, '待运行')
  assert.equal(cardProps.active, false)
  assert.equal(cardProps.icon.type, 'svg')
  assert.ok(cardProps.actions)
  assert.equal(app.tree.props.badge, '待运行')

  const select = app.controls.selects[0]
  assert.equal(select.props.value, ALPHA)
  const options = selectOptions(select)
  assert.equal(options[0].label, '请选择目标对话')
  assert.ok(options.some(option => option.value === ALPHA && option.label === '整理提示词 · …12345678'))
  assert.ok(options.some(option => option.value === BETA && option.label === '运行中 · 未命名对话 · …87654321'))
  const input = app.controls.inputs[0]
  assert.equal(input.props.value, '总结一下')
  assert.match(input.props.placeholder, /参数提示词/)
  const refresh = buttonByClass(app, 'da-refresh')
  assert.equal(refresh.props['aria-label'], '刷新对话列表')
  assert.equal(refresh.props.disabled, false)
  assert.match(stageText(app), /运行后等待最终回复/)
  assert.match(textOf(byClass(app.tree, 'da-foot')), /不自动重试/)
  assert.deepEqual(app.changes, [])
})

test('choosing a conversation saves settings.sessionId, keeps other keys and warns about a busy catalog row', async t => {
  stubCatalog(t, serve(payloadSessions))
  const app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA, keep: 'yes' }), prompt: 'x' },
    connected: ['回复'],
  })
  await app.settle()
  app.controls.selects[0].props.onChange({ target: { value: BETA } })
  await app.settle()
  assert.equal(app.changes.length, 1)
  assert.deepEqual(JSON.parse(app.changes[0].settings), { sessionId: BETA, keep: 'yes' })
  assert.equal(app.controls.selects[0].props.value, BETA)
  assert.equal(app.tree.props.badge, '对话正忙')
  assert.match(stageText(app), /正在运行/)
  assert.match(stageText(app), /请勿重试/)

  app.controls.selects[0].props.onChange({ target: { value: BETA } })
  assert.equal(app.changes.length, 1, 'picking the same conversation again writes nothing')

  app.controls.selects[0].props.onChange({ target: { value: ALPHA } })
  await app.settle()
  assert.deepEqual(JSON.parse(app.changes[1].settings), { sessionId: ALPHA, keep: 'yes' })
  assert.equal(app.tree.props.badge, '待运行')
})

test('refresh reads the catalog again and recovers after a catalog/auth error', async t => {
  const calls = stubCatalog(t, async (url, init, count) => {
    if (count === 1) return { ok: true, status: 200, json: async () => ({ ok: false, error: '需要登录页面会话' }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, sessions: payloadSessions }) }
  })
  const app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: 'x' },
    connected: ['回复'],
  })
  await app.settle()
  assert.equal(calls.length, 1)
  let alert = findNode(app.tree, node => node.props?.role === 'alert')
  assert.ok(alert)
  assert.match(textOf(alert), /无法读取对话列表/)
  assert.match(textOf(alert), /需要登录页面会话/)
  assert.equal(app.controls.selects[0].props.disabled, true)
  const refresh = buttonByClass(app, 'da-refresh')
  assert.equal(refresh.props.title, '重试读取对话列表')
  refresh.props.onClick()
  await app.settle()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].init.method, 'GET')
  assert.equal(calls[1].init.credentials, 'same-origin')
  assert.equal(findNode(app.tree, node => node.props?.role === 'alert'), null)
  assert.ok(selectOptions(app.controls.selects[0]).some(option => option.value === ALPHA))
  assert.match(stageText(app), /运行后等待最终回复/)
  assert.deepEqual(app.changes, [])
})

test('empty, missing and invalid selections keep the saved ID and explain the next step', async t => {
  stubCatalog(t, serve([{ sessionId: ALPHA, title: '可用', running: false }]))
  let app = createApp({
    params: { settings: JSON.stringify({ sessionId: MISSING }), prompt: 'x' },
    connected: ['回复'],
  })
  await app.settle()
  let options = selectOptions(app.controls.selects[0])
  assert.equal(options[0].label, '请选择目标对话')
  const unavailable = options.find(option => option.value === MISSING)
  assert.ok(unavailable)
  assert.match(unavailable.label, /当前不可用/)
  assert.equal(app.controls.selects[0].props.value, MISSING)
  assert.match(stageText(app), /不在当前未归档列表/)
  assert.deepEqual(app.changes, [], 'refresh/loading never overwrites the saved sessionId silently')

  app = createApp({ params: { settings: '', prompt: '' } })
  await app.settle()
  assert.equal(app.controls.selects[0].props.value, '')
  assert.equal(selectOptions(app.controls.selects[0])[0].label, '请选择目标对话')
  assert.equal(app.tree.props.badge, '未选择')
  assert.match(stageText(app), /请选择目标对话/)

  app = createApp({ params: { settings: '{broken', prompt: 'x' } })
  await app.settle()
  assert.match(stageText(app), /已保存的设置无效/)
  app.controls.selects[0].props.onChange({ target: { value: ALPHA } })
  await app.settle()
  assert.deepEqual(JSON.parse(app.changes[0].settings), { sessionId: ALPHA })
  assert.match(stageText(app), /连接「回复」端点/)
})

test('an empty catalog disables selection while refresh stays available', async t => {
  stubCatalog(t, serve([]))
  const app = createApp({ params: { settings: '', prompt: '' } })
  await app.settle()
  assert.equal(app.controls.selects[0].props.disabled, true)
  assert.equal(selectOptions(app.controls.selects[0])[0].label, '没有可用的未归档对话')
  assert.equal(buttonByClass(app, 'da-refresh').props.disabled, false)
})

test('the prompt parameter is edited locally and saved on blur or Enter', async t => {
  stubCatalog(t, serve(payloadSessions))
  const app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: '旧提示词' },
    connected: ['回复'],
  })
  await app.settle()
  assert.equal(app.controls.inputs[0].props.value, '旧提示词')

  app.controls.inputs[0].props.onChange({ target: { value: '新提示词' } })
  await app.settle()
  assert.equal(app.controls.inputs[0].props.value, '新提示词')
  assert.equal(app.changes.length, 0, 'typing alone does not write the workflow on every keystroke')
  app.controls.inputs[0].props.onBlur()
  await app.settle()
  assert.deepEqual(app.changes[0], { prompt: '新提示词' })
  assert.equal(app.props.params.prompt, '新提示词')

  app.controls.inputs[0].props.onBlur()
  assert.equal(app.changes.length, 1, 'blur without changes writes nothing')

  app.controls.inputs[0].props.onChange({ target: { value: '回车提交' } })
  await app.settle()
  let blurred = false
  app.controls.inputs[0].props.onKeyDown({
    key: 'Enter',
    nativeEvent: { isComposing: false },
    currentTarget: { blur: () => { blurred = true; app.controls.inputs[0].props.onBlur() } },
  })
  assert.equal(blurred, true)
  await app.settle()
  assert.deepEqual(app.changes.at(-1), { prompt: '回车提交' })
})

test('receipts, errors, running and done states render in the card', async t => {
  stubCatalog(t, serve(payloadSessions))
  let app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: 'x' },
    connected: ['回复'],
    result: { sessionId: ALPHA, requestId: 'request-1234567890', chars: 300, preview: '这是一段预览' },
  })
  await app.settle()
  let stage = stageText(app)
  assert.match(stage, /上次回复 · 300 字/)
  assert.match(stage, /这是一段预览…/)
  assert.match(stage, /请求/)
  assert.equal(app.tree.props.badge, '待运行')

  app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: 'x' },
    connected: ['回复'],
    result: { sessionId: BETA, chars: 3, preview: '别的对话' },
  })
  await app.settle()
  assert.doesNotMatch(stageText(app), /别的对话/)
  assert.match(stageText(app), /运行后等待最终回复/)

  app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: 'x' },
    connected: ['回复'],
    running: true,
  })
  await app.settle()
  assert.equal(app.tree.props.badge, '运行中')
  assert.equal(app.tree.props.active, true)
  assert.match(stageText(app), /正在等待对话回复/)

  const busy = '目标对话正忙，本次未投递；请等待该对话空闲后再运行，不要重试本次请求。'
  app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: 'x' },
    connected: ['回复'],
    error: busy,
    status: 'error',
  })
  await app.settle()
  const alert = findNode(app.tree, node => node.props?.role === 'alert')
  assert.ok(alert)
  assert.match(textOf(alert), /正忙/)
  assert.match(textOf(alert), /不要重试/)
  assert.equal(app.tree.props.badge, '失败')

  app = createApp({
    params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: 'x' },
    connected: [],
    status: 'done',
  })
  await app.settle()
  assert.match(stageText(app), /已收到最终回复/)
  assert.equal(app.tree.props.badge, '完成')
})

test('the card explains missing prompt input and a missing reply endpoint', async t => {
  stubCatalog(t, serve(payloadSessions))
  let app = createApp({ params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: '' } })
  await app.settle()
  assert.match(stageText(app), /填写参数提示词/)

  app = createApp({ params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: 'x' }, connected: [] })
  await app.settle()
  assert.match(stageText(app), /连接「回复」端点/)

  app = createApp({ params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: '' }, connected: ['提示词'] })
  await app.settle()
  assert.match(stageText(app), /连接「回复」端点/)

  app = createApp({ params: { settings: JSON.stringify({ sessionId: ALPHA }), prompt: '' }, connected: ['文件'] })
  await app.settle()
  assert.match(stageText(app), /连接「回复」端点/)
})
