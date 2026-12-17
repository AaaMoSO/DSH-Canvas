import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ExtensionError, uploadFiles, sourceFile } from './wire-archive.js'

const root = fileURLToPath(new URL('./', import.meta.url))
const bundled = path.join(root, 'extensions'), wire = path.join(root, 'wire-packs')
const registry = path.join(root, 'extensions.json')
const same = (a, b) => path.relative(a, b) === ''
const retired = dir => ['mixed', 'comfyui'].some(id => same(dir, path.join(bundled, id)))

async function state() {
  let raw
  try { raw = JSON.parse(await readFile(registry, 'utf8')) }
  catch (e) { if (e.code !== 'ENOENT') throw e; raw = {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ExtensionError(500, '无效注册表')
  return { extensions: [], order: [], disabled: [], detached: [], removedBuiltins: [], ...raw }
}

// Serialize edits and publish complete snapshots, preserving unrelated settings.
let queue = Promise.resolve()
function edit(work) {
  const op = queue.then(async () => {
    const data = await state()
    const removed = new Map()
    const result = await work(data, await collect(data, removed), removed)
    const tmp = registry + '.' + randomUUID()
    await writeFile(tmp, JSON.stringify(data, null, 2), { flag: 'wx' })
    await rename(tmp, registry)
    return result
  })
  queue = op.catch(() => {})
  return op
}

async function collect(data, removed) {
  const out = new Map()
  function add(id, dir, name, origin) {
    const legacy = retired(dir)
    const entry = { id, path: dir, name: name || id, origin, retired: legacy,
      removable: !legacy, enabled: !legacy && !data.disabled.includes(id) }
    if (origin === 'bundled' && !legacy && data.removedBuiltins.includes(id)) {
      removed?.set(id, { ...entry, enabled: false })
      return
    }
    out.set(id, entry)
  }
  for (const [base, prefix] of [[wire, 'wire-'], [bundled, '']]) {
    const entries = await readdir(base, { withFileTypes: true }).catch(e => { if (e.code !== 'ENOENT') throw e; return [] })
    for (const item of entries) {
      if (!item.isDirectory() || item.name.startsWith('.') || (!prefix && item.name.startsWith('_'))) continue
      const dir = path.join(base, item.name), id = prefix + item.name
      if (out.has(id) || data.detached.some(p => same(p, dir))) continue
      if (!prefix && !retired(dir) && data.extensions.some(e => same(e.path, dir))) continue
      add(id, dir, id, 'bundled')
    }
  }
  for (const entry of data.extensions) {
    if (!entry?.id || !entry.path || out.has(entry.id)) continue
    const dir = path.resolve(entry.path)
    if (retired(dir) || [...out.values()].some(e => same(e.path, dir))) continue
    add(entry.id, dir, entry.name, entry.origin ?? 'path')
  }
  return new Map(orderOf(out, data.order).map(id => [id, out.get(id)]))
}

function orderOf(map, order) { return [...new Set([...order.filter(id => map.has(id)), ...[...map.keys()].sort()])] }
export async function extensionDirs(removed) { return collect(await state(), removed) }

// Only restore a package still discovered under a bundled root, never a caller-supplied path.
export function restoreBuiltin(id) {
  return edit((data, map, removed) => {
    const entry = removed.get(id)
    if (!entry) throw new ExtensionError(404, '没有可恢复的内置拓展')
    if ([...map.values()].some(e => e.id.toLowerCase() === id.toLowerCase() || same(e.path, entry.path))) {
      throw new ExtensionError(409, '拓展标识或目录已被使用')
    }
    data.removedBuiltins = data.removedBuiltins.filter(key => key !== id)
    data.disabled = data.disabled.filter(key => key !== id)
    return { ...entry, enabled: true }
  })
}
export function writeExtensionOrder(order) { return edit((data, map) => data.order = orderOf(map, order)) }

export function setExtensionEnabled(id, enabled) {
  return edit((data, map) => {
    if (typeof enabled !== 'boolean') throw new ExtensionError(400, 'enabled must be boolean')
    const entry = map.get(id)
    if (!entry) throw new ExtensionError(404, 'unknown extension')
    if (entry.retired) throw new ExtensionError(409, '旧拓展已停用')
    data.disabled = data.disabled.filter(key => key !== id)
    if (!enabled) data.disabled.push(id)
    return { ...entry, enabled }
  })
}

export function unregisterExtension(id) {
  return edit((data, map) => {
    const entry = map.get(id)
    if (!entry) throw new ExtensionError(404, 'unknown extension')
    if (!entry.removable) throw new ExtensionError(409, '旧版拓展已退役')
    if (entry.origin === 'bundled') data.removedBuiltins.push(id)
    data.extensions = data.extensions.filter(e => e.id !== id)
    data.disabled = data.disabled.filter(key => key !== id)
    data.order = data.order.filter(key => key !== id)
    // Older uploads were placed beside bundled modules. Prevent rediscovery on restart.
    if (entry.origin !== 'bundled' && same(path.dirname(entry.path), bundled)) data.detached.push(entry.path)
  })
}

export async function readManifest(dir, name = 'extension.json') {
  try {
    const raw = JSON.parse(await sourceFile(dir, name))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  } catch (e) { if (e.status === 404) return null }
  throw new ExtensionError(400, '无效清单 ' + name)
}

export function installExtension(body) {
  return edit(async (data, map, removed) => {
    let manifest, dir, upload
    if (typeof body?.path === 'string' && body.path.trim() && !body.files && !body.format) {
      dir = await realpath(path.resolve(body.path.trim())).catch(() => null)
      if (!dir || !(await lstat(dir)).isDirectory()) throw new ExtensionError(400, '目录不存在')
      if (retired(dir) || [...map.values()].some(e => same(e.path, dir))) throw new ExtensionError(409, '目录已注册')
      if ([...removed.values()].some(e => same(e.path, dir))) throw new ExtensionError(409, '请在拓展管理中恢复此内置拓展')
      manifest = await readManifest(dir) ?? await readManifest(dir, 'pack.json')
      if (!manifest) throw new ExtensionError(400, '缺少拓展清单')
    } else {
      upload = uploadFiles(body ?? {})
      manifest = upload.manifest
    }
    const fallback = dir ? path.basename(dir) : upload.top || body.name
    const id = String(manifest.id || manifest.name || fallback || '').trim().toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 96)
    if (!id || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)) throw new ExtensionError(400, '无效拓展标识')
    if ([...map.keys()].some(key => key.toLowerCase() === id)) throw new ExtensionError(409, '拓展标识已存在：' + id)
    if (upload) {
      const base = path.join(root, 'extensions', '.installed')
      await mkdir(base, { recursive: true })
      if (!same(await realpath(base), base)) throw new ExtensionError(400, '无效安装目录')
      dir = path.join(base, id + '-' + randomUUID())
      await mkdir(dir)
      for (const [rel, bytes] of upload.files) {
        const target = path.join(dir, rel)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, bytes, { flag: 'wx' })
      }
    }
    const entry = { id, path: dir, name: manifest.name || id, origin: upload ? 'upload' : 'path' }
    data.extensions.push(entry)
    data.disabled = data.disabled.filter(key => key !== id)
    return { ...entry, enabled: true, retired: false, removable: true }
  })
}
