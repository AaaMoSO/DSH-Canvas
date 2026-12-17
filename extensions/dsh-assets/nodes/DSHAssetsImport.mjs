/**
 * DSH Assets node: import one ordered set of library assets into the canvas.
 *
 * settings (serialized JSON): {libraryId, mode, ids, collectionId}
 *   collection – resolve the current direct members by name at run time.
 *   fixed  – import exactly the frozen IDs in `ids`, in order; the basket is never read.
 *   basket – follow the live selection basket, in add order; `ids` is ignored.
 *
 * Outputs: 0 IMAGE {images_b64:[...]} (ordered image bytes), 1 STRING (text assets merged
 * in order), 2 AGENT_FILES (every resolved real path, so no selected file is dropped).
 *
 * Talks only to the real DSH Assets API (POST /dsh-assets/action, header x-dsh-assets: 1:
 * resolve / text / basket) and imports only node: builtins, so it stays self-contained.
 */

import { readFile } from 'node:fs/promises'

const API_PREFIX = '/dsh-assets'
const TIMEOUT_MS = 30_000
const MAX_ASSETS = 200
const MAX_MISSING_LISTED = 10
const MAX_ID_LENGTH = 256

/** Formats the library reads as UTF-8 text; every other file keeps only its path. */
const TEXT_FORMATS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'log', 'ini', 'cfg', 'conf', 'yaml', 'yml', 'toml',
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'srt', 'vtt', 'xml',
  'html', 'htm', 'csv', 'tsv', 'tex', 'prompt', 'workflow',
])

const TEXT_KINDS = new Set(['text', 'prompt', 'workflow'])

const ACTION_LABELS = { query: '读取合集', resolve: '读取资产', text: '读取资产文本', basket: '读取选择篮' }

/** A per-asset HTTP 400 from the library: that ID is unusable, not the whole library. */
class LibraryActionError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'LibraryActionError'
    this.status = status
  }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function describe(error) {
  return error?.message ?? String(error)
}

function originOf(ctx) {
  const origin = text(ctx?.origin)
  if (origin === '') throw new Error('资产库不可用：当前运行没有可用的画布服务地址')
  return origin.replace(/\/+$/, '')
}

function checkCanceled(ctx) {
  if (ctx?.signal?.aborted === true) throw new Error('已取消')
}

function signalOf(ctx) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  return ctx?.signal === undefined ? timeout : AbortSignal.any([ctx.signal, timeout])
}

async function request(ctx, url, init) {
  const signal = signalOf(ctx)
  try {
    return await fetch(url, { cache: 'no-store', ...init, signal })
  } catch (error) {
    if (ctx?.signal?.aborted === true) throw new Error('已取消')
    if (signal.aborted) throw new Error('资产库请求超时（' + Math.round(TIMEOUT_MS / 1000) + ' 秒）')
    throw new Error('资产库不可用：无法连接 DSH Assets（' + describe(error) + '）。请确认 DSH Assets 已安装并启用。')
  }
}

async function readPayload(response, label) {
  const payload = await response.json().catch(() => null)
  if (response.ok === true && payload?.ok === true) return payload
  if (response.status === 404) throw new Error('资产库不可用：DSH Assets 未在此地址响应（HTTP 404）')
  throw new LibraryActionError(label + '失败：' + (text(payload?.error) || 'HTTP ' + response.status), response.status)
}

async function action(ctx, libraryId, name, params) {
  checkCanceled(ctx)
  const response = await request(ctx, originOf(ctx) + API_PREFIX + '/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-assets': '1' },
    body: JSON.stringify({ libraryId, action: name, ...(params ?? {}) }),
  })
  const payload = await readPayload(response, ACTION_LABELS[name] ?? '资产库操作')
  checkCanceled(ctx)
  return payload.result
}

function checkedIds(value, mode) {
  const fixed = mode === 'fixed'
  const label = fixed ? '固定资产列表' : '选择篮'
  const hint = fixed ? '请在导入资产节点中重新选择资产' : '请刷新选择篮后重新运行'
  if (!Array.isArray(value)) throw new Error(label + '无法识别，' + hint + '。')
  if (value.length === 0) {
    if (!fixed) return []
    throw new Error('固定资产列表为空，请在本节点中选择资产，或切换为跟随选择篮。')
  }
  if (value.length > MAX_ASSETS) throw new Error('一次最多导入 ' + MAX_ASSETS + ' 个资产，请在本节点中减少选择。')
  return value.map((id) => {
    const clean = text(id)
    if (clean === '' || clean.length > MAX_ID_LENGTH) throw new Error(label + '中有无法识别的资产，' + hint + '。')
    return clean
  })
}

function parseSettings(value) {
  const unreadable = '导入资产节点的设置无法读取，请重新在本节点中选择资产和资源库。'
  if (typeof value !== 'string' || value.trim() === '') throw new Error(unreadable)
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error(unreadable)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(unreadable)
  const libraryId = text(parsed.libraryId)
  if (libraryId === '') throw new Error('请在导入资产节点中选择资源库。')
  const mode = text(parsed.mode)
  if (mode === 'collection') {
    if (!text(parsed.collectionId)) throw Error('请选择要导入的合集')
    return { libraryId, mode, collectionId: parsed.collectionId }
  }
  if (mode !== 'fixed' && mode !== 'basket') {
    throw new Error('请在本节点中重新选择资产来源：指定资产或跟随选择篮。')
  }
  return { libraryId, mode, ids: mode === 'fixed' ? checkedIds(parsed.ids, mode) : [] }
}

async function basketIds(ctx, libraryId) {
  const result = await action(ctx, libraryId, 'basket', { op: 'state' })
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('资产库没有返回选择篮，请刷新选择篮后重新运行。')
  }
  if (typeof result.libraryId === 'string' && result.libraryId !== '' && result.libraryId !== libraryId) {
    throw new Error('选择篮属于另一个资源库，请在导入资产节点中重新选择资源库。')
  }
  if (!Array.isArray(result.ids)) throw new Error('资产库没有返回选择篮，请刷新选择篮后重新运行。')
  return checkedIds(result.ids, 'basket')
}

async function resolveAsset(ctx, libraryId, id) {
  const result = await action(ctx, libraryId, 'resolve', { id })
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('资产库没有返回资产信息：' + id)
  }
  const path = text(result.path)
  if (path === '') throw new Error('资产库没有返回可读路径：' + id)
  const asset = result.asset
  if (asset === null || typeof asset !== 'object' || Array.isArray(asset)) {
    throw new Error('资产库没有返回资产信息：' + id)
  }
  const assetId = text(asset.id)
  if (assetId !== '' && assetId !== id) throw new Error('资产库返回了另一个资产：' + id)
  return { id, path, kind: text(asset.kind) || 'other', name: text(asset.name), trashed: asset.trashed === true }
}

function extensionOf(name) {
  const base = String(name).replace(/\\/g, '/').split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : ''
}

function wantsText(item) {
  const extension = extensionOf(item.name)
  return TEXT_FORMATS.has(extension) || (extension === '' && TEXT_KINDS.has(item.kind))
}

async function readAssetText(ctx, libraryId, item) {
  const result = await action(ctx, libraryId, 'text', { id: item.id })
  const value = typeof result === 'string' ? result : result?.text
  if (typeof value !== 'string') throw new Error('资产库没有返回文本内容：' + item.id)
  return { value, truncated: result?.truncated === true }
}

function missingMessage(mode, failures) {
  const shown = failures.slice(0, MAX_MISSING_LISTED)
  const lines = shown.map((failure) => '· ' + failure.id + '：' + failure.reason)
  if (failures.length > shown.length) lines.push('· …另有 ' + (failures.length - shown.length) + ' 项不可用')
  const hint = mode === 'basket' ? '请刷新选择篮后重新运行。' : '请在导入资产节点中重新选择资产后重试。'
  return '资产库中有 ' + failures.length + ' 项资产不可用（未导入任何内容）：\n' + lines.join('\n') + '\n' + hint
}

export async function run(inputs, ctx) {
  const settings = parseSettings(inputs?.settings)
  checkCanceled(ctx)

  let ordered = settings.mode === 'basket' ? await basketIds(ctx, settings.libraryId) : settings.ids
  if (settings.mode === 'collection') {
    const result = await action(ctx, settings.libraryId, 'query', { collectionId: settings.collectionId, limit: MAX_ASSETS, sort: 'name' })
    if (result.total > MAX_ASSETS) throw Error('合集超过 200 项，请使用选择篮分批导入')
    if (!result.items?.length) throw Error('此合集没有可用的直属资产，请选择其他合集或子合集')
    ordered = checkedIds(result.items.map(item => item.id), 'fixed')
  }
  if (ordered.length === 0) {
    throw new Error('选择篮为空，请先在资产库中选择资产，或把本节点切换为指定资产。')
  }

  const resolved = []
  const failures = []
  for (const id of ordered) {
    checkCanceled(ctx)
    try {
      const item = await resolveAsset(ctx, settings.libraryId, id)
      if (item.trashed) {
        failures.push({ id, reason: '资产已移入回收站' })
        continue
      }
      resolved.push(item)
    } catch (error) {
      checkCanceled(ctx)
      if (error instanceof LibraryActionError && error.status === 400) {
        const reason = error.message.replace(/^读取资产失败：/, '')
        failures.push({ id, reason: /trashed/i.test(reason) ? '资产已移入回收站' : reason })
        continue
      }
      throw error
    }
  }
  if (failures.length > 0) throw new Error(missingMessage(settings.mode, failures))

  const images = []
  const blocks = []
  const files = []
  let skippedText = 0
  for (const item of resolved) {
    checkCanceled(ctx)
    files.push(item.path)

    if ((!ctx.ports || ctx.ports.文本?.length) && wantsText(item)) {
      let read
      try {
        read = await readAssetText(ctx, settings.libraryId, item)
      } catch (error) {
        checkCanceled(ctx)
        if (error instanceof LibraryActionError && error.status === 400 && /不是 UTF-8 文本/.test(error.message)) {
          skippedText++
          if (typeof ctx?.log === 'function') {
            ctx.log('跳过非文本内容 ' + item.id + '：文件不是 UTF-8 文本（路径仍保留在 AGENT_FILES）')
          }
          read = undefined
        } else {
          throw error
        }
      }
      if (read !== undefined) {
        if (read.value.trim() !== '') blocks.push(read.value)
        if (read.truncated && typeof ctx?.log === 'function') {
          ctx.log('资产文本超出完整读取上限，已导入前 2 MiB：' + item.id)
        }
      }
    }

    if (item.kind === 'image' && (!ctx.ports || ctx.ports.图像?.length)) {
      checkCanceled(ctx)
      let bytes
      try {
        bytes = await readFile(item.path, {signal:ctx.signal})
      } catch (error) {
        throw new Error('读取原件失败：' + item.path + '（' + describe(error) + '）。原件可能已移动或被替换，请重新扫描目录')
      }
      if (bytes.length === 0) throw new Error('资产文件是空文件：' + item.path)
      images.push(Buffer.from(bytes).toString('base64'))
    }
  }

  if (typeof ctx?.log === 'function') {
    ctx.log('导入 ' + resolved.length + ' 个资产：图像 ' + images.length
      + '，文本块 ' + blocks.length + '，文件 ' + files.length
      + (skippedText > 0 ? '（跳过 ' + skippedText + ' 个非文本内容）' : ''))
  }
  return [{ images_b64: images }, blocks.join('\n\n'), files]
}
