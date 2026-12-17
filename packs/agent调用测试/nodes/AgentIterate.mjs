/** 显式放置、显式运行。所有轮次复用同一套投递、超时和会话锁规则。 */
import { run as callAgent } from './AgentCall.mjs'

export async function run(inputs, ctx) {
  const {
    rounds = 1, stop_marker: marker = '', prompt: initial = '', files,
    template = '请继续改进上一轮的回答：\n{{previous}}',
  } = inputs
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 8) throw new Error('迭代轮数必须是 1–8 的整数')
  if (typeof marker !== 'string' || (marker && !marker.trim())) throw new Error('结束标记必须是文字或留空')
  const fields = /\{\{\s*(\w+)\s*\}\}/g
  if (rounds > 1) {
    if (typeof template !== 'string' || !/\{\{\s*previous\s*\}\}/.test(template)) {
      throw new Error('多轮迭代模板必须包含 {{previous}}')
    }
    for (const [, name] of template.matchAll(fields)) {
      if (!['round', 'prompt', 'previous'].includes(name)) throw new Error('未知迭代模板字段 ' + name)
    }
  }
  if (!ctx.runId || !ctx.nodeId) throw new Error('有限迭代需要运行 ID 和节点 ID')
  const requests = []
  let previous = ''
  let agent = inputs.agent
  for (let round = 1; round <= rounds; round++) {
    ctx.signal?.throwIfAborted()
    const values = { round, prompt: initial, previous }
    const prompt = round === 1 ? initial : template.replace(fields, (_, name) => String(values[name]))
    ctx.log(`Agent 迭代 ${round}/${rounds}`)
    let answer
    try {
      answer = await callAgent({
        agent, prompt, files: round === 1 ? files : [], mode: 'queue', timeout_seconds: inputs.timeout_seconds,
      }, { ...ctx, nodeId: `${ctx.nodeId}:round:${round}` })
    } catch (error) {
      throw new Error(`Agent 第 ${round} 轮终止：${error.message}`, { cause: error })
    }
    ctx.signal?.throwIfAborted()
    const [text, metadata] = answer
    previous = text
    agent = metadata.sessionId
    requests.push({ round, requestId: metadata.requestId, elapsedMs: metadata.elapsedMs, turn: metadata.turn })
    const matched = marker !== '' && text.includes(marker)
    if (matched || round === rounds) {
      ctx.log(matched ? '回复包含结束标记，迭代结束' : '已完成指定轮数')
      return [text, {
        ...metadata, roundsCompleted: round, stopReason: matched ? 'marker' : 'limit', requests,
      }]
    }
  }
}
