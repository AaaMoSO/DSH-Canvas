import test from 'node:test'
import assert from 'node:assert/strict'
import { DSHAgentCall, parseAgentSettings, programs } from '../program.mjs'

const SESSION = 'session-alpha-0001'
const encode = value => JSON.stringify(value)
const input = value => ({ receive: async () => value })
const output = sent => ({ send: async value => { sent.push(value) } })

function context(overrides = {}) {
  const calls = [], sent = [], reports = []
  const answer = {
    sessionId: SESSION,
    accepted: true,
    requestId: 'request-0001',
    text: '最终回复正文\n第二行',
    reason: 'done',
  }
  const ctx = {
    settings: { settings: encode({ sessionId: SESSION }), prompt: '你好，请总结' },
    ports: { '回复': [output(sent)] },
    report: value => reports.push(value),
    askAgent: async request => { calls.push(request); return { ...answer } },
    ...overrides,
  }
  return { ctx, calls, sent, reports, answer }
}

test('settings JSON keeps only a trimmed sessionId for the Worker', () => {
  assert.deepEqual(parseAgentSettings(''), {})
  assert.deepEqual(parseAgentSettings(undefined), {})
  assert.deepEqual(parseAgentSettings('   '), {})
  assert.equal(parseAgentSettings('{bad'), null)
  assert.equal(parseAgentSettings('[]'), null)
  assert.equal(parseAgentSettings('null'), null)
  assert.deepEqual(parseAgentSettings(encode({ sessionId: SESSION, extra: true })), { sessionId: SESSION, extra: true })
})

test('one run calls askAgent once, sends only the final text downstream and reports a small receipt', async () => {
  const { ctx, calls, sent, reports, answer } = context()
  await DSHAgentCall(ctx)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { prompt: '你好，请总结' })
  assert.equal(Object.hasOwn(calls[0], 'sessionId'), false, 'the backend binds the saved settings.sessionId')
  assert.deepEqual(sent, [answer.text])
  assert.equal(reports.length, 1)
  assert.deepEqual(reports[0], {
    sessionId: SESSION,
    requestId: 'request-0001',
    accepted: true,
    reason: 'done',
    chars: answer.text.length,
    preview: answer.text,
  })
})

test('the prompt port takes precedence, joins several lines with a blank line and falls back to the parameter', async () => {
  const prompted = context({
    settings: { settings: encode({ sessionId: SESSION }), prompt: '参数被覆盖' },
    ports: {
      '提示词': [input('第一个提示'), input('第二个提示')],
      '回复': [],
    },
  })
  await DSHAgentCall(prompted.ctx)
  assert.deepEqual(prompted.calls[0], { prompt: '第一个提示\n\n第二个提示' })
  assert.deepEqual(prompted.sent, [], 'no reply port means no downstream send, but the call still runs once')
  assert.equal(prompted.reports.length, 1)

  const fallback = context({
    settings: { settings: encode({ sessionId: SESSION }), prompt: '参数提示词' },
    ports: { '提示词': [input('   \n  ')], '回复': [] },
  })
  await DSHAgentCall(fallback.ctx)
  assert.deepEqual(fallback.calls[0], { prompt: '参数提示词' })
})

test('optional files arrive as path arrays or newline-separated text and are deduplicated in order', async () => {
  const fromArray = context({
    ports: {
      '提示词': [input('看图')],
      '文件': [input(['C:\\work\\a.png', ' C:\\work\\b.txt ', 'C:\\work\\a.png'])],
      '回复': [],
    },
  })
  await DSHAgentCall(fromArray.ctx)
  assert.deepEqual(fromArray.calls[0], {
    prompt: '看图',
    files: ['C:\\work\\a.png', 'C:\\work\\b.txt'],
  })

  const fromText = context({
    settings: { settings: encode({ sessionId: SESSION }), prompt: '看文本' },
    ports: { '文件': [input('C:\\work\\c.txt\r\n\r\nC:\\work\\d.pdf\nC:\\work\\c.txt')], '回复': [] },
  })
  await DSHAgentCall(fromText.ctx)
  assert.deepEqual(fromText.calls[0], {
    prompt: '看文本',
    files: ['C:\\work\\c.txt', 'C:\\work\\d.pdf'],
  })
})

test('files alone are accepted while an empty prompt with no files is refused before any call', async () => {
  const filesOnly = context({
    settings: { settings: encode({ sessionId: SESSION }), prompt: '' },
    ports: { '文件': [input(['C:\\work\\only.png'])], '回复': [] },
  })
  await DSHAgentCall(filesOnly.ctx)
  assert.deepEqual(filesOnly.calls[0], { prompt: '', files: ['C:\\work\\only.png'] })

  const empty = context({
    settings: { settings: encode({ sessionId: SESSION }), prompt: '   ' },
    ports: {},
  })
  await assert.rejects(DSHAgentCall(empty.ctx), /请填写参数提示词/)
  assert.equal(empty.calls.length, 0)
})

test('the saved settings.sessionId is required before any call', async () => {
  for (const settings of [
    { settings: '', prompt: 'x' },
    { settings: encode({}), prompt: 'x' },
    { settings: encode({ sessionId: '   ' }), prompt: 'x' },
    { settings: encode({ sessionId: 42 }), prompt: 'x' },
  ]) {
    const { ctx, calls } = context({ settings })
    await assert.rejects(DSHAgentCall(ctx), /请先在卡片上选择目标对话/)
    assert.equal(calls.length, 0)
  }
  const broken = context({ settings: { settings: '{bad', prompt: 'x' } })
  await assert.rejects(DSHAgentCall(broken.ctx), /节点设置无效/)
  assert.equal(broken.calls.length, 0)
})

test('a Worker without ctx.askAgent is reported instead of falling back to HTTP', async () => {
  const { ctx, calls } = context({ askAgent: undefined })
  await assert.rejects(DSHAgentCall(ctx), /不支持 ctx\.askAgent/)
  assert.equal(calls.length, 0)
})

test('invalid port values are refused before calling the Agent', async () => {
  const badPrompt = context({ ports: { '提示词': [input(42)], '回复': [] } })
  await assert.rejects(DSHAgentCall(badPrompt.ctx), /只接受文本/)
  assert.equal(badPrompt.calls.length, 0)

  const badFiles = context({ ports: { '文件': [input([42])], '回复': [] } })
  await assert.rejects(DSHAgentCall(badFiles.ctx), /路径数组/)
  assert.equal(badFiles.calls.length, 0)
})

test('a busy conversation is reported clearly and is never retried or delivered twice', async () => {
  const attempts = [], sent = [], reports = []
  const ctx = {
    settings: { settings: encode({ sessionId: SESSION }), prompt: '忙时调用' },
    ports: { '回复': [output(sent)] },
    report: value => reports.push(value),
    askAgent: async request => {
      attempts.push(request)
      throw Object.assign(new Error('session/busy: that conversation is already running'), { code: 'session/busy' })
    },
  }
  await assert.rejects(DSHAgentCall(ctx), error => {
    assert.match(error.message, /正忙/)
    assert.match(error.message, /未投递/)
    assert.match(error.message, /不要重试|请勿重试|不会重试/)
    return true
  })
  assert.equal(attempts.length, 1, 'exactly one attempt, no automatic retry')
  assert.deepEqual(sent, [])
  assert.deepEqual(reports, [])

  // A backend message that already forbids retrying is preserved.
  const explicit = context({
    askAgent: async () => { throw Error('目标对话正忙（session/busy）：未投递，请勿重试。') },
  })
  await assert.rejects(DSHAgentCall(explicit.ctx), error => {
    assert.equal(error.message, '目标对话正忙（session/busy）：未投递，请勿重试。')
    return true
  })
})

test('other askAgent failures are wrapped once without pretending the session was busy', async () => {
  let attempts = 0
  const ctx = {
    settings: { settings: encode({ sessionId: SESSION }), prompt: 'x' },
    ports: {},
    askAgent: async () => {
      attempts += 1
      throw Object.assign(new Error('session/not-found: no such conversation'), { code: 'session/not-found' })
    },
  }
  await assert.rejects(DSHAgentCall(ctx), error => {
    assert.match(error.message, /对话调用失败/)
    assert.match(error.message, /session\/not-found/)
    assert.doesNotMatch(error.message, /正忙/)
    return true
  })
  assert.equal(attempts, 1)
})

test('incomplete or mismatched answers never reach downstream', async () => {
  const cases = [
    [{ sessionId: SESSION, accepted: true, requestId: 'r', text: '部分正文', reason: 'timeout' }, /等待超时/],
    [{ sessionId: SESSION, accepted: true, requestId: 'r', text: '等待批准', reason: 'input-required' }, /等待用户输入或审批/],
    [{ sessionId: 'session-other', accepted: true, requestId: 'r', text: '错人', reason: 'done' }, /无法确认回复归属/],
    [{ sessionId: SESSION, accepted: false, requestId: 'r', text: '未接受', reason: 'done' }, /未接受本次请求/],
    [{ sessionId: SESSION, accepted: true, requestId: 'r', text: '', reason: 'done' }, /没有返回有效正文/],
    [{ sessionId: SESSION, accepted: true, requestId: 'r', text: '   ', reason: 'done' }, /没有返回有效正文/],
    [null, /没有返回调用结果/],
  ]
  for (const [answer, pattern] of cases) {
    const sent = [], reports = []
    let attempts = 0
    const ctx = {
      settings: { settings: encode({ sessionId: SESSION }), prompt: 'x' },
      ports: { '回复': [output(sent)] },
      report: value => reports.push(value),
      askAgent: async () => {
        attempts += 1
        return answer
      },
    }
    await assert.rejects(DSHAgentCall(ctx), pattern)
    assert.equal(attempts, 1, 'a failed answer is not retried')
    assert.deepEqual(sent, [], 'partial text is never passed downstream')
    assert.deepEqual(reports, [])
  }
})

test('the final text reaches every connected reply line exactly once and no HTTP client is used', async t => {
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = () => {
    fetchCalls += 1
    throw Error('the program must not perform HTTP itself')
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const one = [], two = []
  const { ctx, calls, reports } = context({
    ports: { '回复': [output(one), output(two)] },
  })
  await DSHAgentCall(ctx)
  assert.equal(fetchCalls, 0)
  assert.equal(calls.length, 1)
  assert.equal(one.length, 1)
  assert.equal(two.length, 1)
  assert.equal(one[0], two[0])
  assert.equal(one[0], '最终回复正文\n第二行')
  assert.equal(reports.length, 1)
})

test('english prompt/reply aliases work for direct program calls while the declared ports stay Chinese', async () => {
  const sent = []
  const prompts = []
  const { ctx } = context({
    settings: { settings: encode({ sessionId: SESSION }), prompt: '' },
    ports: { prompt: [input('alias prompt')], reply: [output(sent)] },
    askAgent: async request => { prompts.push(request); return context().answer },
  })
  await DSHAgentCall(ctx)
  assert.deepEqual(prompts[0], { prompt: 'alias prompt' })
  assert.deepEqual(sent, ['最终回复正文\n第二行'])
})
