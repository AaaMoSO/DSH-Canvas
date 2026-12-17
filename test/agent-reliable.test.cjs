// No network, user workflows, or real attachments. This file runs in its own test process.
const assert = require('node:assert/strict')
const path = require('node:path')
const { sourceOf, client, buildFunction } = require('./harness.cjs')
const pack = 'packs/agent调用测试/'
const origin = 'http://canvas.invalid'
const cwd = path.resolve('mock-workspace')
const reply = '完整回复'.repeat(6000) + 'END'
const session = { sessionId: 'id1', title: '模拟对话', cwd, running: false }
const success = { accepted: true, sessionId: 'id1', requestId: 'req1', text: reply, turn: 2, reason: 'done', elapsedMs: 30 }
const response = payload => ({ ok: true, json: async () => ({ ok: true, ...payload }) })
const requests = []
let locks = 0
const context = {
  origin, nodeId: '2', runId: 'run1', signal: new AbortController().signal, log: () => {},
  async lockNode(name) {
    assert.equal(name, 'conversation:id1')
    assert.equal(locks, 0)
    locks++
    return () => { locks-- }
  },
}
const input = { agent: 'id1', prompt: 'test' }

function mock({ target = session, file = { isFile: true, exists: true }, answer = success, state = { running: false } } = {}) {
  requests.length = 0
  global.fetch = async (url, options) => {
    const parsed = new URL(url, origin)
    assert.equal(parsed.origin, origin)
    requests.push({ path: parsed.pathname, body: options.body && JSON.parse(options.body), headers: options.headers, query: parsed.searchParams })
    switch (parsed.pathname) {
      case '/conversation-api/sessions/resolve': return response(target)
      case '/conversation-api/sessions/id1/state': return response(state)
      case '/conversation-api/sessions': return response({ sessions: [target] })
      case '/node-canvas/probe-path': return response(file)
      case '/conversation-api/sessions/id1/ask':
        assert.equal(locks, 1)
        return response(answer)
      default: throw new Error('Unexpected route ' + url)
    }
  }
}

async function iterationSuite() {
  mock()
  const { run } = await import('../packs/agent调用测试/nodes/AgentIterate.mjs')
  const sessions = requests
  const calls = () => sessions.filter(r => r.path.endsWith('/ask'))
  assert.equal(requests.length, 0, 'import must never submit a prompt')
  const def = JSON.parse(sourceOf(pack + 'pack.json')).nodes.find(d => d.type === 'AgentIterate')
  const count = def.inputs.find(item => item.name === 'rounds')
  assert.deepEqual([count.default, count.min, count.max], [1, 1, 8])
  assert.deepEqual(def.outputs.map(p => p.type), ['TEXT', 'AGENT_META'])
  for (const rounds of [0, 9, 2.5, Infinity]) {
    await assert.rejects(run({ ...input, rounds }, context), /轮数/)
  }
  await assert.rejects(run({ ...input, rounds: 2, template: 'repeat' }, context), /previous/)
  await assert.rejects(run({ ...input, rounds: 2, template: '{{previous}} {{bad}}' }, context), /未知/)
  await assert.rejects(run(input, { ...context, signal: AbortSignal.abort() }), /abort/i)
  assert.equal(requests.length, 0)
  assert.equal((await run(input, context))[0], reply)
  assert.equal(calls().length, 1)

  mock({ answer: { ...success, text: 'resume' } })
  const [last, metadata] = await run({ ...input, rounds: 8, files: ['first.txt'] }, context)
  assert.equal(last, 'resume')
  assert.equal(metadata.roundsCompleted, 8)
  assert.equal(metadata.stopReason, 'limit')
  assert.equal(calls().length, 8)
  assert.equal(new Set(calls().map(r => r.headers['idempotency-key'])).size, 8)
  assert.deepEqual(calls()[0].body.files, ['first.txt'])
  assert.ok(calls().slice(1).every(r => !r.body.files.length))
  assert.ok(calls().every(r => r.body.mode === 'queue'))

  mock({ answer: { ...success, text: '$& {{round}}' } })
  const original = global.fetch
  global.fetch = async (url, options) => {
    const response1 = await original(url, options)
    if (url.endsWith('/ask') && calls().length === 2) {
      return response({ ...success, text: 'final [END]', requestId: 'req2' })
    }
    return response1
  }
  const [result, stopped] = await run({ ...input, rounds: 7, template: '{{round}} {{prompt}} {{previous}}', stop_marker: '[END]' }, context)
  assert.equal(calls().length, 2)
  assert.equal(calls()[0].body.prompt, input.prompt)
  assert.equal(calls()[1].body.prompt, '2 test $& {{round}}')
  assert.equal(result, 'final [END]')
  assert.deepEqual(stopped.requests.map(r => r.requestId), ['req1', 'req2'])
  assert.equal(stopped.stopReason, 'marker')

  mock({ answer: { ...success, reason: 'timeout' } })
  await assert.rejects(run({ ...input, rounds: 3 }, context), /第 1 轮终止.*timeout/)
  assert.equal(calls().length, 1)
  mock()
  const controller = new AbortController()
  await assert.rejects(run({ ...input, rounds: 3 }, {
    ...context, signal: controller.signal,
    log: message => { if (message.startsWith('收到正文')) controller.abort() },
  }), /abort/i)
  assert.equal(calls().length, 1)
  assert.equal(locks, 0)
  console.log('Bounded Agent iteration passed (mock only)')
}

async function main() {
  await iterationSuite()
  if (process.argv.includes('--iteration-only')) return
  mock()
  const defs = JSON.parse(sourceOf(pack + 'pack.json')).nodes
  const specifiers = buildFunction(client, 'sourceModuleSpecifiers', {})
  const canPin = buildFunction(client, 'sourceIsSelfContained', { sourceModuleSpecifiers: specifiers })
  const nodes = {}
  for (const definition of defs.filter(d => d.type.startsWith('Agent'))) {
    const src = sourceOf(pack + 'nodes/' + definition.type + '.mjs')
    if (['AgentIterate','AgentBatch'].includes(definition.type)) {
      assert.equal(canPin(src), false, 'composite nodes use the installed sibling AgentCall')
      continue
    }
    assert.ok(canPin(src), definition.type + ' remains portable')
    const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'))
    nodes[definition.type] = mod.run
  }
  const batch = (await import('../packs/agent调用测试/nodes/AgentBatch.mjs')).run
  const files = ['one.txt','two.txt']
  await assert.rejects(batch({...input,files},context),/上限/)
  assert.equal(requests.length,0)
  const [output,info]=await batch({...input,files,limit:2},context)
  assert.deepEqual(JSON.parse(output).map(item=>item.file),files)
  assert.equal(info.requests.length,2)
  assert.deepEqual(requests.filter(r=>r.path.endsWith('/ask')).map(r=>r.headers['idempotency-key']),['canvas:run1:2:batch:1','canvas:run1:2:batch:2'])
  mock({answer:{...success,reason:'timeout'}})
  await assert.rejects(batch({...input,files,limit:2},context),/第 1 个文件/)
  assert.equal(requests.filter(r=>r.path.endsWith('/ask')).length,1)
  mock()
  const call = nodes.AgentCall
  assert.deepEqual(defs.find(d => d.type === 'AgentCall').outputs.map(p => p.type), ['TEXT', 'AGENT_META'])
  const endpoint = 'https://elsewhere.invalid/conversation-api/sessions/id1/prompt'
  const [text, metadata] = await call({ ...input, agent: endpoint, files: ['notes.txt'] }, context)
  assert.equal(text, reply)
  assert.equal(metadata.status, 'done')
  assert.equal(metadata.requestId, 'req1')
  assert.equal(locks, 0)
  assert.deepEqual(requests[0].body, { endpoint })
  assert.equal(requests[1].query.get('path'), path.join(cwd, 'notes.txt'))
  assert.deepEqual(requests[2].body.files, ['notes.txt'])
  assert.equal(requests[2].headers['idempotency-key'], 'canvas:run1:2')
  assert.equal(requests[2].body.waitForIdle, false)
  assert.ok(requests[2].body.timeoutMs <= 600000)
  mock({ target: { ...session, cwd: '' } })
  await call({ ...input, files: ['relative.md'] }, context)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].body.files, ['relative.md'])
  for (const [file, message] of [[{ isDirectory: true }, /目录/], [{ exists: false }, /不存在/]]) {
    mock({ file })
    await assert.rejects(call({ ...input, files: ['foo'] }, context), message)
    assert.ok(!requests.some(r => r.path.endsWith('/ask')))
    assert.equal(locks, 0)
  }
  for (const [answer, message] of [
    [{ reason: 'timeout', text: 'partial' }, /timeout/], [{ reason: 'input-required' }, /input-required/],
    [{ reason: null }, /缺少结束原因/], [{ accepted: false }, /归属/], [{ sessionId: 'other' }, /归属/],
    [{ text: '  ' }, /正文/], [{ ok: false, error: 'test fault' }, /test fault/],
  ]) {
    mock({ answer: { ...success, ...answer } })
    await assert.rejects(call(input, context), message)
    assert.equal(locks, 0)
    assert.equal(requests.filter(r => r.path.endsWith('/ask')).length, 1)
  }
  mock({ target: { ...session, archived: true } })
  await assert.rejects(call(input, context), /归档/)
  mock({ target: { ...session, running: true } })
  await assert.rejects(call({ ...input, mode: 'steer' }, context), /忙碌/)
  assert.equal(requests.length, 1)
  await call(input, context)
  assert.equal(requests.at(-2).path, '/conversation-api/sessions/id1/state')
  assert.equal(requests.at(-1).path, '/conversation-api/sessions/id1/ask')
  mock({ target: { ...session, running: true }, state: { pendingInput: [{}] } })
  await assert.rejects(call(input, context), /等待用户输入/)
  assert.equal(requests.length, 2)
  global.fetch = async () => { throw new Error('offline') }
  await assert.rejects(call(input, context), /offline/)
  await assert.rejects(call({ ...input, agent: '' }, context), /目标对话/)
  await assert.rejects(call({ ...input, timeout_seconds: 0 }, context), /超时秒数/)
  await assert.rejects(call({ ...input, files: [''] }, context), /附件/)
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(call(input, { ...context, signal: cancelled.signal }), /停止等待/)
  const timeout = new AbortController()
  const realTimeout = AbortSignal.timeout
  try {
    AbortSignal.timeout = () => timeout.signal
    global.fetch = async () => { timeout.abort(); return response(session) }
    await assert.rejects(call(input, context), /调用超时/)
  } finally { AbortSignal.timeout = realTimeout }
  assert.equal(locks, 0)
  const controller = new AbortController()
  mock()
  await assert.rejects(call(input, {
    ...context, signal: controller.signal,
    lockNode: () => { controller.abort(); return new Promise(() => {}) },
  }), /停止等待/)
  assert.equal(requests.length, 1)
  const display = buildFunction(sourceOf('executor.js'), 'displayInputsOf', { MAX_DISPLAY_TEXT: 20000 })
  assert.equal(display({ text: reply }, true).text, reply)
  assert.equal(display({ text: reply }).text.length, 20001)

  assert.deepEqual(nodes.AgentTextToPrompt({ text }), [reply])
  assert.throws(() => nodes.AgentTextToPrompt({ text: '' }), /非空/)
  const template = 'A {{text}} B {{ context }} {{text}}'
  assert.equal(nodes.AgentTemplate({ template, text: '{{context}}', context: '$&' })[0], 'A {{context}} B $& {{context}}')
  assert.throws(() => nodes.AgentTemplate({ template, text }), /context/)
  assert.deepEqual(nodes.AgentExtract({ metadata, path: 'elapsedMs' }), ['30'])
  assert.deepEqual(nodes.AgentExtract({ text: '```json\n{"items":[{"done":false}]}\n```', path: 'items.0.done' }), ['false'])
  assert.throws(() => nodes.AgentExtract({ text: '{}', path: 'toString' }), /找不到字段/)
  assert.throws(() => nodes.AgentExtract({ text: 'none' }), /解析/)
  assert.deepEqual(nodes.AgentFileList({ files: ['a'], more: ['b'], text: '["b", "c"]' }), [['a', 'b', 'c'], 'a\nb\nc'])
  assert.throws(() => nodes.AgentFileList({ text: '[1]' }), /无效路径/)

  mock()
  const views = new Map()
  const { setup } = await import('../extensions/agent-views/client.mjs')
  setup({ registerNodeView: view => views.set(view.type, view) })
  const React = { createElement: (type, props, children) => ({ type, props, children }) }
  let agent = ''
  const render = () => views.get('AgentCall').render({
    React, helpers: {}, getWidget: () => agent, notify: assert.fail,
    setWidget: (name, value) => { assert.equal(name, 'agent'); agent = value },
  }).children[0].children
  const [, refresh] = render()
  assert.equal(requests.length, 0)
  await refresh.props.onClick()
  assert.equal(requests[0].path, '/conversation-api/sessions')
  const [select] = render()
  select.props.onChange({ currentTarget: { value: select.children[1].props.value } })
  assert.equal(agent, 'id1')
  assert.equal(requests.length, 1)
  const tree = views.get('AgentReply').render({ React, node: {}, helpers: { run: () => ({ status: 'done' }), runInput: () => reply }, notify: () => {} })
  let copied = ''
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async value => { copied = value } } } })
  tree.children[0].children.find(child => child.type === 'button').props.onClick()
  assert.equal(copied, reply)
  const content = el => typeof el === 'string' ? el : Array.isArray(el) ? el.map(content).join(' ') : el ? content(el.children) : ''
  for (const type of ['AgentFiles', 'AgentCall', 'AgentIterate', 'NumberPass', 'AgentReply']) {
    for (const [status, runStatus, expected] of [
      ['skipped', 'done', '已跳过'], ['skipped', 'error', '已跳过 · 工作流出错'],
      ['skipped', 'cancelled', '已跳过 · 工作流已取消'], ['pending', 'running', '等待调度'],
      ['waiting_resource', 'running', '等待资源'], ['retrying', 'running', '正在重试'],
      ['error', 'running', '运行失败 · 节点错误'], ['cancelled', 'error', '已取消'],
      ['done', 'error', '已完成'],
    ]) {
      const helpers = { run: () => ({ status, runStatus, error: '节点错误' }), runInput: () => 'mock-value' }
      const view = views.get(type).render({ React, helpers, node: { id: type }, getWidget: () => '' })
      const text = content(view)
      assert.ok(text.includes(expected), `${type} ${status} ${text}`)
      if (status !== 'done') {
        assert.ok(!text.includes('mock-value'))
        if (type === 'AgentReply') assert.ok(view.children[0].children.find(el => el.type === 'button').props.disabled)
      }
    }
  }
  console.log('Agent reliability, orchestration, selection, full reply and branch state: passed (mock only)')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
