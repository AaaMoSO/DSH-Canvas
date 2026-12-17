/** Explicit serial batch. Each file has an independent idempotency key; never retry a delivery. */
import { run as callAgent } from './AgentCall.mjs'

export async function run(inputs, ctx) {
  const { files, prompt, limit = 1, timeout_seconds } = inputs
  if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== 'string' || !file.trim())) {
    throw new Error('请连接一份有效的文件列表。')
  }
  if (!ctx.runId || !ctx.nodeId || !prompt?.trim()) throw new Error('缺少批处理任务信息或提示词。')
  if (!Number.isInteger(limit) || limit < 1 || limit > 24 || files.length > limit) {
    throw new Error(`收到 ${files.length} 个文件，请核对并明确设置投递上限（1–24）。`)
  }
  if (new Set(files).size !== files.length) throw new Error('文件列表重复，请核对后再运行。')
  let agent = inputs.agent
  const results = []
  const requests = []
  for (const [index, file] of files.entries()) {
    ctx.signal?.throwIfAborted()
    const nth = index + 1
    ctx.log(`Agent 文件批处理 ${nth}/${files.length}`)
    try {
      const [text, meta] = await callAgent({ agent, files: [file], prompt, timeout_seconds, mode: 'queue' },
        { ...ctx, nodeId: `${ctx.nodeId}:batch:${nth}` })
      agent = meta.sessionId
      results.push({ index: nth, file, text })
      requests.push({ index: nth, requestId: meta.requestId, elapsedMs: meta.elapsedMs })
    } catch (error) {
      throw new Error(`第 ${nth} 个文件未完成，已处理 ${index} 个文件。${error.message}`, { cause: error })
    }
  }
  return [JSON.stringify(results, null, 2), { status: 'done', success: true, sessionId: agent, requests }]
}
