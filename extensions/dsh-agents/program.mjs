/**
 * DSH Agents · Canvas Wire 调用节点。
 *
 * 这个程序不发送 HTTP 请求，也不读取或保存任何凭据。真正受认证的调用由
 * Canvas Worker 的 ctx.askAgent 完成，并绑定到卡片保存的 settings.sessionId。
 * 每次运行只调用一次 askAgent，不自动重试。
 */

const PROMPT_PORTS = ['提示词', 'prompt', '文本']
const FILE_PORTS = ['文件', 'files']
const REPLY_PORTS = ['回复', 'reply']

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 解析 `settings` 参数里的 JSON。空值视为 {}；非法内容返回 null。 */
export function parseAgentSettings(raw) {
  if (raw === undefined || raw === null || raw === '') return {}
  if (typeof raw !== 'string') return null
  if (raw.trim() === '') return {}
  try {
    const value = JSON.parse(raw)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function linesFor(ports, names) {
  const out = []
  for (const name of names) {
    const value = ports?.[name]
    if (Array.isArray(value)) out.push(...value)
    else if (value !== undefined && value !== null) out.push(value)
  }
  return out
}

async function receivePrompt(ports) {
  const lines = linesFor(ports, PROMPT_PORTS)
  if (lines.length === 0) return ''
  const values = await Promise.all(lines.map(line => line.receive()))
  if (values.some(value => typeof value !== 'string')) throw Error('「提示词」端点只接受文本')
  return values.filter(value => value.trim() !== '').join('\n\n')
}

async function receiveFiles(ports) {
  const lines = linesFor(ports, FILE_PORTS)
  if (lines.length === 0) return []
  const values = await Promise.all(lines.map(line => line.receive()))
  const files = []
  for (const value of values) {
    if (typeof value === 'string') {
      for (const line of value.split(/\r?\n/)) {
        const path = line.trim()
        if (path) files.push(path)
      }
      continue
    }
    if (!Array.isArray(value)) throw Error('「文件」端点需要路径数组，或每行一条路径的文本')
    for (const item of value) {
      if (typeof item !== 'string') throw Error('「文件」端点需要路径数组，或每行一条路径的文本')
      const path = item.trim()
      if (path) files.push(path)
    }
  }
  return [...new Set(files)]
}

const BUSY = /session[/_-]?busy|\bbusy\b|already running|正忙|正在运行|运行中|已有.*运行/i

function detailOf(error) {
  if (error !== null && typeof error === 'object') {
    const code = typeof error.code === 'string' ? error.code : ''
    const message = typeof error.message === 'string' ? error.message : String(error)
    return { code, message, text: [code, message].filter(Boolean).join('：') }
  }
  return { code: '', message: String(error ?? ''), text: String(error ?? '') }
}

/**
 * 会话正忙时不投递、不重试：给用户一条明确且可执行的提示。
 * 后端如果已经给了“不要重试”的说明，就保留它的原文。
 */
function busyFailure(error, info) {
  if (/(?:请勿|不要|禁止|不能|不可|不会|不自动)\s*重试/.test(info.text)) {
    return new Error(info.text, { cause: error })
  }
  const hint = '目标对话正忙，本次未投递；请等待该对话空闲后再运行，不要重试本次请求。'
  return new Error(info.text ? `${hint}（${info.text}）` : hint, { cause: error })
}

function callFailure(error, info) {
  if (/^对话调用失败/.test(info.text)) return new Error(info.text, { cause: error })
  const detail = info.text || '未知错误'
  return new Error(`对话调用失败：${detail}。本次运行只投递一次，不会自动重试，请先确认目标对话状态。`, { cause: error })
}

/**
 * 单次调用：读取提示词与可选文件 → 调用一次 ctx.askAgent → 仅把完整最终正文交给「回复」。
 */
export async function DSHAgentCall(ctx) {
  const { ports, settings, report, signal } = ctx ?? {}

  const config = parseAgentSettings(settings?.settings)
  if (config === null) throw Error('节点设置无效：请重新在卡片上选择目标对话')
  const sessionId = typeof config.sessionId === 'string' ? config.sessionId.trim() : ''
  if (!sessionId) throw Error('请先在卡片上选择目标对话')
  if (typeof ctx?.askAgent !== 'function') throw Error('当前画布主机不支持 ctx.askAgent，请更新 DSH Canvas 主机后再运行')

  const received = await receivePrompt(ports)
  const fromParameter = typeof settings?.prompt === 'string' ? settings.prompt : ''
  const prompt = received.trim() !== '' ? received : fromParameter
  const files = await receiveFiles(ports)
  if (prompt.trim() === '' && files.length === 0) {
    throw Error('请填写参数提示词，或通过「提示词」「文件」端点提供内容')
  }

  if (typeof signal?.throwIfAborted === 'function') signal.throwIfAborted()

  let answer
  try {
    const request = { prompt }
    if (files.length > 0) request.files = files
    answer = await ctx.askAgent(request)
  } catch (error) {
    const info = detailOf(error)
    if (BUSY.test(`${info.code} ${info.message}`)) throw busyFailure(error, info)
    throw callFailure(error, info)
  }

  if (!isRecord(answer)) throw Error('对话调用失败：没有返回调用结果；未向「回复」端点发送内容')
  if (answer.accepted !== true) throw Error('对话未接受本次请求；未向「回复」端点发送内容')
  if (answer.sessionId !== sessionId) throw Error('无法确认回复归属：返回的会话与所选不一致；未向「回复」端点发送内容')

  const reason = typeof answer.reason === 'string' && answer.reason !== '' ? answer.reason : 'unknown'
  if (reason !== 'done') {
    const label = reason === 'timeout' ? '等待超时'
      : reason === 'input-required' ? '等待用户输入或审批'
        : `结束原因 ${reason}`
    throw Error(`对话未正常结束（${label}）；未向「回复」端点发送不完整正文。本次运行不会重试，请先确认目标对话状态。`)
  }
  if (typeof answer.text !== 'string' || answer.text.trim() === '') {
    throw Error('对话没有返回有效正文；未向「回复」端点发送内容。请先在目标对话确认结果。')
  }

  const text = answer.text
  await Promise.all(linesFor(ports, REPLY_PORTS).map(line => line.send(text)))

  report?.({
    sessionId,
    requestId: typeof answer.requestId === 'string' ? answer.requestId : '',
    accepted: true,
    reason: 'done',
    chars: text.length,
    preview: text.slice(0, 240),
  })
}

export const programs = { DSHAgentCall }
