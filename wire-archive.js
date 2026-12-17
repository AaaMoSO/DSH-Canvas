import path from 'node:path'
import { lstat, readFile, readdir } from 'node:fs/promises'

export class ExtensionError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

const privatePart = /^(?:node_modules|workflows?|history|cache|inbox|logs?|outputs?|temp|tmp|settings|secrets?|credentials?|config|data|storage|backups?)(?:\.|$)/i
const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function safeExtensionPath(value) {
  if (typeof value !== 'string') return null
  const rel = value.replaceAll('\\', '/').replace(/^\.\//, '')
  return rel.split('/').some(s => !s || s.startsWith('.') || /[. ]$|[<>:"|?*\x00-\x1f]/.test(s) || device.test(s) || privatePart.test(s)) ? null : rel
}

// Only code, package manifests and declared artwork travel with an extension.
function shareable(rel, icon) {
  return /\.(?:m?js|cjs|css)$/i.test(rel) || rel === 'extension.json' || path.posix.basename(rel) === 'pack.json'
    || (rel === icon && /\.(?:svg|png|jpe?g|webp|gif)$/i.test(rel))
}

export async function sourceFile(dir, relative, icon) {
  const rel = safeExtensionPath(relative)
  if (!rel || !shareable(rel, icon)) throw new ExtensionError(400, '非法拓展文件')
  let file = dir
  const target = path.join(dir, rel)
  for (const part of rel.split('/')) {
    file = path.join(file, part)
    const info = await lstat(file).catch(() => null)
    if (!info || info.isSymbolicLink() || (file === target && (!info.isFile() || info.nlink > 1))) {
      throw new ExtensionError(404, '找不到拓展文件')
    }
    if (info.isFile()) checkSize(1, info.size, info.size)
  }
  return readFile(file)
}

function checkSize(count, size, total) {
  if (count > 200 || size > 512 * 1024 || total > 8 * 1024 * 1024) throw new ExtensionError(413, '拓展包文件过大或过多')
}

export async function exportExtension(entry) {
  const files = []
  let total = 0
  async function visit(prefix) {
    for (const item of await readdir(path.join(entry.path, prefix), { withFileTypes: true })) {
      const rel = prefix + item.name
      if (safeExtensionPath(rel) !== rel) continue
      if (item.isDirectory()) await visit(rel + '/')
      if (!item.isFile() || !shareable(rel, entry.icon)) continue
      const bytes = await sourceFile(entry.path, rel, entry.icon)
      total += bytes.length
      checkSize(files.length + 1, bytes.length, total)
      files.push({ path: rel, base64: bytes.toString('base64') })
    }
  }
  await visit('')
  if (!files.some(f => ['pack.json', 'extension.json'].includes(f.path))) throw new ExtensionError(400, '缺少拓展清单')
  return { format: 'canvas-extension', version: 1, name: entry.id, files }
}

export function uploadFiles(body) {
  if (body.format !== undefined && (body.format !== 'canvas-extension' || body.version !== 1)) throw new ExtensionError(400, '未知拓展格式')
  if (!Array.isArray(body.files) || !body.files.length) throw new ExtensionError(400, 'body needs { path } or { files }')
  checkSize(body.files.length, 0, 0)
  const paths = body.files.map(f => safeExtensionPath(f?.path))
  if (paths.includes(null)) throw new ExtensionError(400, '非法拓展路径')
  const top = paths[0].split('/')[0]
  const prefix = paths.every(rel => rel.startsWith(top + '/')) ? top + '/' : ''
  const files = new Map(), seen = new Set()
  let total = 0
  for (const [i, file] of body.files.entries()) {
    const rel = paths[i].slice(prefix.length)
    if (seen.has(rel.toLowerCase())) throw new ExtensionError(409, '文件路径重复')
    seen.add(rel.toLowerCase())
    let bytes
    if (typeof file.text === 'string' && file.base64 === undefined) bytes = Buffer.from(file.text)
    else if (typeof file.base64 === 'string' && file.text === undefined) {
      bytes = Buffer.from(file.base64, 'base64')
      if (bytes.toString('base64') !== file.base64) throw new ExtensionError(400, '无效的 base64')
    } else throw new ExtensionError(400, '文件需要 text 或 base64')
    total += bytes.length
    checkSize(files.size + 1, bytes.length, total)
    files.set(rel, bytes)
  }
  let manifest = {}
  for (const rel of ['pack.json', 'extension.json']) {
    if (!files.has(rel)) continue
    try {
      manifest = JSON.parse(files.get(rel))
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error()
    } catch { throw new ExtensionError(400, '无效清单 ' + rel) }
  }
  if (!files.has('extension.json') && !files.has('pack.json')) throw new ExtensionError(400, '缺少拓展清单')
  for (const rel of files.keys()) {
    if (!shareable(rel, safeExtensionPath(manifest.icon))) throw new ExtensionError(400, '不支持的拓展文件：' + rel)
  }
  return { files, manifest, top: prefix ? top : '' }
}
