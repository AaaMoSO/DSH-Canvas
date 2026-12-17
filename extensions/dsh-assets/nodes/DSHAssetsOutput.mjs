import { open, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

function imageData(value) {
  if (typeof value !== 'string') throw Error('图像输入无效')
  const raw = value.replace(/^data:image\/[\w+.-]+;base64,/i, '').replace(/\s/g, '')
  if (!raw || /[^\w+/=]|_|=.+[^=]|={3}/.test(raw) || raw.length % 4 === 1) throw Error('图像编码无效')
  const bytes = Buffer.from(raw, 'base64')
  const head = bytes.subarray(0, 16).toString('hex')
  let ext
  if (head.startsWith('89504e470d0a1a0a')) ext = '.png'
  else if (head.startsWith('ffd8ff')) ext = '.jpg'
  else if (/^52494646.{8}57454250/.test(head)) ext = '.webp'
  else if (/^47494638(37|39)61/.test(head)) ext = '.gif'
  else if (head.startsWith('424d')) ext = '.bmp'
  else if (/^.{8}6674797061766966/.test(head)) ext = '.avif'
  else throw Error('无法识别图像格式，请改接文件端口')
  return { bytes, ext }
}

function bindTarget(settings, info) {
  if (info.canvasIngestVersion !== 1) throw Error('请先更新并重新加载 DSH Assets，以启用目录校验和重名保护')
  if (settings.target === 'collection') {
    const item = info.collections?.find(c => c.id === settings.collectionId)
    if (!item || !info.inbox?.id) throw Error('目标合集不存在，请重新选择')
    return { rootId: info.inbox.id, expectedInbox: true, collectionId: item.id }
  }
  if (settings.target === 'inbox' && info.inbox?.id) return { rootId: info.inbox.id, expectedInbox: true }
  if (settings.target !== 'folder' || !settings.folder || !settings.rootId) throw Error('请选择虚拟文件夹及其链接目录')
  const root = info.roots.find(r => r.id === settings.rootId && r.folders.includes(settings.folder))
  if (!root) throw Error('链接关系已变更，请重新选择文件夹')
  if (!root.online) throw Error('链接目录已离线，请重新连接')
  return { rootId: root.id, expectedFolder: settings.folder }
}

export async function run(inputs, ctx) {
  let config
  try { config = JSON.parse(inputs.settings) } catch {}
  if (!config?.libraryId) throw Error('请在输出资产节点中选择资源库')
  const { libraryId, prefix = '' } = config
  if (typeof prefix !== 'string' || /[<>:"/\\|?*\x00-\x1f]/.test(prefix) || prefix.trim().startsWith('.')) throw Error('请填写文件名前缀，不要包含路径或特殊字符')
  const images = inputs.图像?.images_b64 ?? []
  const text = inputs.文本, files = inputs.文件 ?? []
  if (!Array.isArray(images) || (inputs.图像 != null && !Array.isArray(inputs.图像.images_b64))) throw Error('图像端口需要 IMAGE 数据')
  if (text != null && typeof text !== 'string') throw Error('文本端口只能连接字符串、提示词或文本')
  if (!Array.isArray(files)) throw Error('请连接文件列表')
  const jobs = [
    ...images.map(image => ({ kind: 'image', image })),
    ...(text ? [{ kind: 'text', text }] : []),
    ...files.map(file => ({ file })),
  ]
  if (!jobs.length) throw Error('请至少接入一项图像、文本或文件')
  if (!ctx.origin) throw Error('无法连接 DSH Assets')
  async function action(action, data = {}) {
    const timeout = AbortSignal.timeout(120000)
    const response = await fetch(new URL('/dsh-assets/action', ctx.origin), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-assets': '1' },
      body: JSON.stringify({ libraryId, action, ...data }),
      signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok || !payload?.ok) throw Error(payload?.error || `资产库不可用（HTTP ${response.status}）`)
    return payload.result
  }
  const info = await action('info')
  const target = bindTarget(config, info)
  const destination = config.target === 'collection' ? info.collections.find(c => c.id === config.collectionId).name : config.target === 'folder' ? config.folder : '暂存箱'
  const source = { kind: 'canvas', nodeType: 'DSHAssetsOutput', runId: ctx.runId, workflow: ctx.workflow, nodeId: ctx.nodeId, home: ctx.home }
  const ids = [], failures = []
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
  for (const [index, job] of jobs.entries()) {
    ctx.signal?.throwIfAborted()
    let temporary
    try {
      let ext, original
      if (job.kind === 'image') {
        const data = imageData(job.image)
        ext = data.ext
        job.file = path.join(tmpdir(), 'canvas-assets-' + randomUUID() + ext)
        const file = await open(job.file, 'wx', 0o600)
        temporary = job.file
        try { await file.writeFile(data.bytes, { signal: ctx.signal }) } finally { await file.close() }
      } else if (job.kind === 'text') ext = '.txt'
      else {
        if (typeof job.file !== 'string' || !path.isAbsolute(job.file)) throw Error('文件路径无效')
        original = path.basename(job.file)
        ext = path.extname(original)
      }
      const name = original && !prefix.trim() ? original : `${prefix.trim() || 'Canvas_' + stamp}_${String(index + 1).padStart(4, '0')}${ext}`
      const result = await action('ingest', { ...target, autoNumber: true, name, file: job.file, kind: job.kind, text: job.text, source })
      if (!result?.asset?.id) throw Error('未取得入库结果，请在资产库核对')
      ids.push(result.asset.id)
    } catch (error) {
      ctx.signal?.throwIfAborted()
      failures.push(`第 ${index + 1} 项：${error.message}`)
    } finally {
      if (temporary) await unlink(temporary)
      ctx.report?.({ libraryId, ids: ids.slice(), failed: failures.length, target: destination, total: jobs.length })
    }
  }

  if (failures.length) throw Error(`已保存 ${ids.length} 项，失败 ${failures.length} 项。` + failures.slice(0, 3).join('；'))
  return { libraryId, ids, target: destination }
}
