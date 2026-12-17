import { lstat, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extensionDirs } from './wire-registry.js'

const legacyRoot = fileURLToPath(new URL('./wire-packs', import.meta.url))

function segment(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value === '.' || value === '..' || /[\\/\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid identifier: ${value}`)
  }
  return value
}

// Inspect every component, including junctions and individual entry files.
async function entry(path, { directory, optional } = {}) {
  let info
  try { info = await lstat(path) } catch (error) {
    if (optional && error.code === 'ENOENT') return null
    throw error
  }
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error(`Invalid pack path: ${basename(path)}`)
  return info
}

async function childDirectory(root, relative) {
  if (typeof relative !== 'string' || relative.includes(':')) throw new Error('Invalid pack directory')
  for (const part of relative.split(/[\\/]/)) {
    root = join(root, segment(part))
    await entry(root, { directory: true })
  }
  return root
}

function sources(pack) {
  const value = pack.sources ?? pack.source ?? []
  const names = (Array.isArray(value) ? value : [value]).filter(s => typeof s === 'string').map(s => s.trim())
  return [...new Set(names.filter(Boolean))]
}

async function addPack(result, extension, base, legacy, fallback) {
  const manifest = join(base, 'pack.json')
  await entry(manifest)
  const pack = JSON.parse(await readFile(manifest, 'utf8'))
  const id = legacy ? extension.id : `${extension.id}/${segment(pack.id ?? fallback)}`
  if (result.packs.some(p => p.id === id)) throw new Error(`Duplicate pack: ${id}`)
  const program = join(base, 'program.mjs')
  // Pre-Wire packages keep one module per node under nodes/.
  if (!await entry(program, { optional: true })) {
    if (await entry(join(base, 'nodes'), { directory: true, optional: true })) return
    throw new Error(`Missing program.mjs: ${id}`)
  }
  const url = pathToFileURL(program).href
  const pending = new Map()
  const nodes = pack.nodes.map(({ type: localType, title, description, ports = [], fields = [], width, height, minWidth, minHeight, view, frame }) => {
    segment(localType)
    const type = legacy ? localType : `${id}/${localType}`
    if (pending.has(type) || result.types.has(type)) throw new Error(`Duplicate program: ${type}`)
    const names = new Set()
    for (const { name } of [...ports, ...fields]) {
      if (!name?.trim() || names.has(name)) throw new Error(`${type}: invalid or duplicate name ${name}`)
      names.add(name)
    }
    pending.set(type, { url, localType, ports: new Set(ports.map(p => p.name)) })
    // These columns are presentation hints for the designer only.
    const sockets = ports.map(p => ({ name: p.name, type: p.type ?? '*', side: p.side }))
    return { type, localType, description, display_name: title || localType, width, height, minWidth, minHeight, wire: true,
      view, frame, ports, fields,
      inputs: [...sockets.filter(p => p.side !== 'right'), ...fields.map(f => ({ ...f, widget: true }))],
      outputs: sockets.filter(p => p.side === 'right') }
  })
  const custom = nodes.filter(n => n.view && n.view !== 'standard')
  if (custom.length) {
    const viewFile = join(base, 'view.mjs')
    const info = await entry(viewFile, { optional: true })
    if (info) {
      result.views.set(id, pathToFileURL(viewFile))
      for (const node of custom) node.viewVersion = info.mtimeMs
    }
  }
  for (const [type, spec] of pending) result.types.set(type, spec)
  result.packs.push({ id, extension: extension.id, name: pack.name || fallback, sources: sources(pack), nodes })
}

// Only trusted, enabled installations supply code. Documents carry type IDs only.
export async function catalog() {
  const result = { packs: [], types: new Map(), views: new Map() }
  for (const extension of (await extensionDirs()).values()) {
    if (!extension.enabled || extension.retired) continue
    const { id, name, path } = extension
    const fail = (error, label = name) => result.packs.push({ id: `${id}/!error/${result.packs.length}`,
      extension: id, name: label, sources: [], nodes: [], error: error.message })
    try {
      segment(id)
      const root = resolve(path)
      await entry(root, { directory: true })
      const legacy = dirname(root) === legacyRoot && id === 'wire-' + basename(root)
      if (await entry(join(root, 'pack.json'), { optional: true })) {
        try { await addPack(result, extension, root, legacy, legacy ? basename(root) : 'main') }
        catch (error) { fail(error) }
      }
      const file = join(root, 'extension.json')
      if (!await entry(file, { optional: true })) continue
      const { packs = [] } = JSON.parse(await readFile(file, 'utf8'))
      if (!Array.isArray(packs)) throw new Error('Expected a list of pack directories')
      for (const relative of packs) {
        try {
          const base = await childDirectory(root, relative)
          await addPack(result, extension, base, false, basename(base))
        } catch (error) { fail(error, typeof relative === 'string' ? relative : name) }
      }
    } catch (error) { fail(error) }
  }
  return result
}
