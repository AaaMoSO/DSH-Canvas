/** Canvas Wire Host — persistent libraries, extension routes and network lifecycle. */

import { readdir, readFile, stat, writeFile, mkdir, unlink, lstat, rename, link } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { WorkflowError, createWorkflowStorage } from './workflow-storage.js'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { WireHost } from './wire-host.js'
import { extensionDirs, installExtension, unregisterExtension, restoreBuiltin, setExtensionEnabled, writeExtensionOrder, readManifest } from './wire-registry.js'
import { ExtensionError, safeExtensionPath, exportExtension, sourceFile } from './wire-archive.js'
import { catalog } from './wire-catalog.js'
import { wireCodec, toWireDocument, fromWireDocument } from './wire-document.js'

const PREFIX = '/node-canvas'
const PACKS_DIR = fileURLToPath(new URL('./packs/', import.meta.url))
// Extension packages registered at runtime: `extensions/<id>/` for uploaded ones, or any folder
// the user points at. Each is a pack with an optional `extension.json` manifest.
const EXTENSIONS_DIR = fileURLToPath(new URL('./extensions/', import.meta.url))
// What an extension may serve to the canvas: its own code, data and a square icon.
const EXTENSION_FILE_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}
// Saved workflows: one `<name>.json` per workflow, holding the canvas document itself.
const WORKFLOWS_DIR = fileURLToPath(new URL('./wire-workflows/', import.meta.url))
// Programs for nodes that belong to no pack live here, keyed by node type.
const FALLBACK_PROGRAMS = fileURLToPath(new URL('./nodes/', import.meta.url))
// Files a browser dropped land here; their absolute paths are what the canvas hands to a backend.
const INBOX_DIR = fileURLToPath(new URL('./inbox/', import.meta.url))
const MAX_INBOX_BYTES = 64 * 1024 * 1024
const networks = new WireHost(
  () => pluginCtx?.webServer.getOrigin?.(),
  async ({ runId, nodeId, settings, payload }, signal) => {
    const ctx = pluginCtx
    const api = ctx?.get('conversationApi')
    if (!api || typeof api.ask !== 'function') {
      throw new WorkflowError(503, 'DSH Agents 未启用，请先启用 DSH Agents 插件')
    }
    let sessionId
    try {
      const value = JSON.parse(settings?.settings ?? '{}')
      sessionId = typeof value?.sessionId === 'string' ? value.sessionId : ''
    } catch {
      sessionId = ''
    }
    if (!sessionId) throw new WorkflowError(400, '请先在 DSH Agents 节点选择目标对话')
    return api.ask(sessionId, payload, {
      signal,
      idempotencyKey: `canvas:${runId}:${nodeId}`,
    })
  },
)
// Extension host modules register their routes once per file version, and are told to close what
// they opened before a new version replaces them.
const extensionHosts = new Map()
const extensionHostLoads = new Map()
// A load that finishes after its extension was disposed, reconfigured or removed must not write
// its module into the cache. Every such action bumps a generation; a load compares what it read
// when it started with the generation at the moment it would publish.
const extensionHostGenerations = new Map()
// A load registers itself here synchronously, before reading file versions, so the plugin unload
// path can invalidate it even when it has not produced a promise yet. Counted, not a Set: two
// concurrent callers may be in this window for the same extension.
const pendingLoadCounts = new Map()
// Set once the plugin is unloading: a load starting after that point has no owner to finish for.
let pluginClosing = false

function extensionGeneration(id) {
  return extensionHostGenerations.get(id) ?? 0
}

function bumpExtensionGeneration(id) {
  extensionHostGenerations.set(id, extensionGeneration(id) + 1)
}

/** Ids cached, loading, or seen by a loader that is still reading file versions. */
export function hostExtensionIds() {
  return [...new Set([...extensionHosts.keys(), ...extensionHostLoads.keys(), ...pendingLoadCounts.keys()])]
}

// A cleanup that never settles must not stall a settings save, an extension removal or the whole
// plugin unload. Waiting is bounded; the runaway promise is left running and reported.
const CLEANUP_DEADLINE_MS = 3000

/**
 * Wait for `work`, but only up to `ms`. Striking the deadline stops the caller from waiting; it
 * cannot terminate the work itself (JavaScript has no way to cancel a promise), so a stuck cleanup
 * is reported and then ignored.
 */
async function withDeadline(work, ms, label) {
  let timer = null
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  const result = await Promise.race([
    Promise.resolve().then(work).then(
      () => 'done',
      (error) => {
        console.log('[node-canvas] ' + label + ' failed: '
          + (error instanceof Error ? error.message : String(error)))
        return 'failed'
      },
    ),
    deadline,
  ])
  if (timer !== null) clearTimeout(timer)
  if (result === 'timeout') {
    console.log('[node-canvas] ' + label + ' is still running after ' + ms + 'ms; '
      + 'continuing without waiting for it')
  }
  return result
}

/**
 * Drop one extension's host module, giving it the chance to clean up first. An external caller
 * (settings save, removal, plugin unload) must also invalidate loads in flight; the version
 * replacement inside a load is the one case that must not, or the loader would discard its own
 * fresh module.
 */
export async function disposeExtensionHost(id, options) {
  const invalidate = options?.invalidate !== false
  if (invalidate === true) bumpExtensionGeneration(id)
  const cached = extensionHosts.get(id)
  extensionHosts.delete(id)
  if (cached === undefined || typeof cached.dispose !== 'function') return
  await withDeadline(() => cached.dispose(), CLEANUP_DEADLINE_MS, 'dispose of extension ' + id)
}

/**
 * What a caller gets from a finished load: the entry, unless the extension was invalidated while
 * the caller was waiting. The owner and every sharer use the same rule, so a dispose that lands
 * after the cache write but before a caller resumes can never hand out a disposed entry.
 */
export async function settleLoad(operation, stale) {
  const loaded = await operation
  return stale() === true ? null : loaded
}

/** Wait for a module load already in flight before removing or replacing its registration. */
async function settleExtensionLoad(id) {
  const loading = extensionHostLoads.get(id)
  if (loading !== undefined) {
    // A module whose top-level await never settles would otherwise hold the request forever.
    await withDeadline(() => loading, CLEANUP_DEADLINE_MS, 'load of extension ' + id)
  }
}
async function invalidateExtension(id) {
  await disposeExtensionHost(id)
  await settleExtensionLoad(id)
}
const MAX_PACK_BYTES = 4 * 1024 * 1024
const MAX_RUN_BODY = 16 * 1024 * 1024

export const inject = ['webServer']

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// The account service is optional: the canvas shows an avatar when DSH is signed in.
let pluginCtx = null

export function apply(ctx) {
  pluginClosing = false
  pluginCtx = ctx
  ctx.effect(() => {
    return async () => {
      await networks.cancelAll()
      if (pluginCtx === ctx) pluginCtx = null
      // Closing is set before the snapshot: a load that starts from now on has no one to finish for.
      pluginClosing = true
      const ids = hostExtensionIds()
      for (const id of ids) bumpExtensionGeneration(id)
      await Promise.allSettled(ids.map(async (id) => {
        await settleExtensionLoad(id)
        await disposeExtensionHost(id)
      }))
    }
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: (req, res) => {
      void handle(req, res)
    },
  }))
}

/**
 * The signed-in DSH account, reduced to what an avatar needs. Every failure is reported as "no
 * profile": the canvas is fully usable while signed out.
 */
async function readAccount(url) {
  const account = pluginCtx === null ? undefined : pluginCtx.get('deepseekAccount')
  if (account === undefined || account === null || typeof account.getProfile !== 'function') {
    return { signedIn: false, profile: null }
  }
  const locale = url.searchParams.get('locale') ?? 'zh-CN'
  try {
    const result = await account.getProfile({
      version: '0.1.0',
      locale,
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    })
    if (result === null || result === undefined || result.status !== 'ready') {
      return { signedIn: false, profile: null }
    }
    const value = result.value ?? {}
    const avatarUrl = typeof value.avatarUrl === 'string' && value.avatarUrl !== '' ? value.avatarUrl : null
    return {
      signedIn: true,
      profile: {
        id: typeof value.id === 'string' ? value.id : null,
        name: typeof value.name === 'string' ? value.name : null,
        avatarUrl,
      },
    }
  } catch (error) {
    return { signedIn: false, profile: null, error: error instanceof Error ? error.message : String(error) }
  }
}

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  try {
    if (['/node-canvas/wire/wire-views.mjs', '/node-canvas/wire/wire-kit.mjs', '/node-canvas/wire/view.mjs'].includes(url.pathname)) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      const file = url.pathname.endsWith('/view.mjs')
        ? (await catalog()).views.get(url.searchParams.get('pack'))
        : new URL('./' + path.basename(url.pathname), import.meta.url)
      if (!file) throw new HttpError(404, 'Missing view module')
      const source = await readFile(file)
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      res.end(source)
      return
    }
    if (url.pathname === `${PREFIX}/wire/packs` || url.pathname === `${PREFIX}/wire/packs/`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      send(res, 200, { ok: true, packs: (await catalog()).packs })
      return
    }
    if (url.pathname === `${PREFIX}/account`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      send(res, 200, { ok: true, ...(await readAccount(url)) })
      return
    }
    if (url.pathname === `${PREFIX}/inbox`) {
      if (req.method !== 'POST') throw new HttpError(405, 'use POST')
      send(res, 200, { ok: true, file: await readInbox(req, url) })
      return
    }
    if (url.pathname === `${PREFIX}/files`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      const root = url.searchParams.get('root') ?? ''
      const folder = url.searchParams.get('folder') ?? ''
      send(res, 200, { ok: true, files: await readModelFiles(root, folder) })
      return
    }
    if (url.pathname === `${PREFIX}/output`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      const root = url.searchParams.get('root') ?? ''
      const prefix = url.searchParams.get('prefix') ?? ''
      send(res, 200, { ok: true, files: await readOutputImages(root, prefix) })
      return
    }
    if (url.pathname === `${PREFIX}/output-file`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      const root = url.searchParams.get('root') ?? ''
      const name = url.searchParams.get('name') ?? ''
      sendImage(res, root, name)
      return
    }
    if (url.pathname === PREFIX + '/document') {
      if (req.method !== 'POST') throw new HttpError(405, 'use POST')
      const body = await readJson(req)
      if (body?.document) send(res, 200, { ok: true, graph: fromWireDocument(body.document) })
      else send(res, 200, { ok: true, document: toWireDocument(body?.graph) })
      return
    }
    if (url.pathname === PREFIX + '/wire/workflows') {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      send(res, 200, { ok: true, workflows: await localWorkflows.list() })
      return
    }
    const renameMatch = /^\/node-canvas\/wire\/workflows\/(.+)\/rename$/.exec(url.pathname)
    if (renameMatch !== null) {
      if (req.method !== 'POST') throw new HttpError(405, 'use POST')
      const from = decodeURIComponent(renameMatch[1])
      const body = await readJson(req)
      send(res, 200, { ok: true, ...await localWorkflows.rename(from, body?.to, body?.expectedRevision) })
      return
    }
    const workflowMatch = /^\/node-canvas\/wire\/workflows\/(.+)$/.exec(url.pathname)
    if (workflowMatch !== null) {
      const name = decodeURIComponent(workflowMatch[1])
      if (req.method === 'DELETE') {
        const body = await readJson(req)
        await localWorkflows.remove(name, body?.expectedRevision)
        send(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET') {
        const { home, graph, revision } = await localWorkflows.read(name)
        send(res, 200, { ok: true, name, home, graph, revision })
        return
      }
      if (req.method === 'PUT') {
        const body = await readJson(req)
        if (body?.home !== undefined && body.home !== 'local') throw new HttpError(400, 'Expected a local workflow')
        const result = await localWorkflows.save(name, { graph: body?.graph }, body?.expectedRevision)
        send(res, 200, { ok: true, ...result })
        return
      }
      throw new HttpError(405, 'use GET or PUT')
    }
    const extensionRoute = /^\/node-canvas\/ext\/([^/]+)(\/[^?]*)?$/.exec(url.pathname)
    if (extensionRoute !== null) {
      const id = decodeURIComponent(extensionRoute[1])
      const rest = extensionRoute[2] ?? '/'
      const generation = extensionGeneration(id)
      const extension = (await extensionDirs()).get(id)
      if (!extension?.enabled || generation !== extensionGeneration(id)) throw new HttpError(404, 'unknown or disabled extension ' + id)
      const host = await loadExtensionHost(extension)
      if (host === null) throw new HttpError(404, 'extension ' + id + ' has no host module')
      const route = host.routes.find((item) => item.method === req.method
        && (item.path.endsWith('*') ? rest.startsWith(item.path.slice(0, -1)) : item.path === rest))
      if (route === undefined) throw new HttpError(404, 'no route ' + req.method + ' ' + rest)
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readJson(req)
      if (generation !== extensionGeneration(id)) throw new HttpError(409, 'extension changed')
      const result = await route.handler({ url, query: url.searchParams, body, id, log: console.log })
      const status = typeof result?.status === 'number' ? result.status : 200
      send(res, status, result !== null && typeof result === 'object' && 'body' in result ? result.body : result ?? { ok: true })
      return
    }
    if (url.pathname === `${PREFIX}/extensions`) {
      if (req.method === 'GET') {
        const listed = await listExtensions()
        send(res, 200, { ok: true, ...listed })
        return
      }
      if (req.method === 'POST') {
        const body = await readJson(req)
        send(res, 200, { ok: true, extension: await describeExtension(await installExtension(body)) })
        return
      }
      throw new HttpError(405, 'use GET or POST')
    }
    if (url.pathname === PREFIX + '/extensions/restore' && req.method === 'POST') {
      const body = await readJson(req)
      send(res, 200, { ok: true, extension: await describeExtension(await restoreBuiltin(body?.id)) })
      return
    }
    if (url.pathname === PREFIX + '/extensions/enabled' && req.method === 'POST') {
      const body = await readJson(req)
      const entry = await setExtensionEnabled(body?.id, body?.enabled)
      if (!entry.enabled) await invalidateExtension(entry.id)
      send(res, 200, { ok: true, extension: await describeExtension(entry) })
      return
    }
    if (url.pathname === PREFIX + '/extensions/export' && req.method === 'GET') {
      const entry = (await extensionDirs()).get(url.searchParams.get('id'))
      if (!entry || entry.retired) throw new HttpError(404, 'unknown or retired extension')
      send(res, 200, { ok: true, archive: await exportExtension(await describeExtension(entry)) })
      return
    }
    if (url.pathname === `${PREFIX}/pick-path`) {
      if (req.method !== 'POST') throw new HttpError(405, 'use POST')
      const body = await readJson(req)
      const dialog = await electronDialog()
      // A probe lets the page know whether a native picker exists at all, without showing one.
      if (body?.probe === true) {
        send(res, 200, { ok: true, available: dialog !== null })
        return
      }
      if (dialog === null) throw new HttpError(503, 'no native file dialog in this Host')
      const kind = body?.kind === 'file' ? 'file' : 'directory'
      const options = {
        title: typeof body?.title === 'string' && body.title !== '' ? body.title.slice(0, 120) : undefined,
        defaultPath: typeof body?.defaultPath === 'string' && body.defaultPath !== '' ? body.defaultPath : undefined,
        properties: kind === 'file' ? ['openFile'] : ['openDirectory', 'createDirectory'],
      }
      if (kind === 'file' && Array.isArray(body?.filters)) {
        options.filters = body.filters.slice(0, 8).filter((filter) => filter !== null
          && typeof filter === 'object'
          && typeof filter.name === 'string'
          && Array.isArray(filter.extensions)).map((filter) => ({
          name: filter.name.slice(0, 60),
          extensions: filter.extensions.filter((ext) => typeof ext === 'string').slice(0, 12),
        }))
      }
      const picked = await dialog.showOpenDialog(options)
      const value = picked?.canceled === true ? null : (picked?.filePaths?.[0] ?? null)
      send(res, 200, { ok: true, canceled: picked?.canceled === true, value })
      return
    }
    if (url.pathname === `${PREFIX}/list-dir`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      send(res, 200, await listDirectory(String(url.searchParams.get('path') ?? '').trim()))
      return
    }
    if (url.pathname === `${PREFIX}/probe-path`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      const target = String(url.searchParams.get('path') ?? '').trim()
      if (target === '') {
        send(res, 200, { ok: true, exists: false, isDirectory: false, isFile: false })
        return
      }
      try {
        const info = await stat(target)
        send(res, 200, { ok: true, exists: true, isDirectory: info.isDirectory(), isFile: info.isFile() })
      } catch {
        send(res, 200, { ok: true, exists: false, isDirectory: false, isFile: false })
      }
      return
    }
    if (req.method !== 'DELETE' && url.pathname === `${PREFIX}/extensions/settings`) {
      const id = url.searchParams.get('id')
      if (id === null) throw new HttpError(400, 'extension id required')
      const extension = (await extensionDirs()).get(id)
      if (extension === undefined) throw new HttpError(404, 'unknown extension ' + id)
      if (extension.retired) throw new HttpError(409, 'retired extension')
      const file = path.join(extension.path, 'settings.json')
      const info = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e })
      if (info && (!info.isFile() || info.nlink > 1)) throw new HttpError(400, 'invalid settings file')
      if (req.method === 'GET') {
        let values = {}
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8'))
          if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed) !== true) values = parsed
        } catch {
          values = {}
        }
        send(res, 200, { ok: true, values })
        return
      }
      if (req.method === 'PUT') {
        const body = await readJson(req)
        const raw = body?.values
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new HttpError(400, 'body.values must be an object')
        }
        // The canvas form only expresses flat values; anything else is dropped here.
        const values = {}
        for (const [key, value] of Object.entries(raw)) {
          if (/^[A-Za-z0-9_-]{1,64}$/.test(key) !== true) continue
          if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') values[key] = value
          else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) values[key] = value
        }
        await mkdir(extension.path, { recursive: true })
        const tmp = file + '.' + randomUUID()
        await writeFile(tmp, JSON.stringify(values, null, 2) + '\n', { flag: 'wx' })
        await rename(tmp, file)
        // The extension's host module is cached by version: drop it so new settings are used.
        await invalidateExtension(id)
        send(res, 200, { ok: true, values })
        return
      }
      throw new HttpError(405, 'use GET or PUT')
    }
    if (req.method !== 'DELETE' && url.pathname === `${PREFIX}/extensions/order`) {
      if (req.method !== 'PUT') throw new HttpError(405, 'use PUT')
      const body = await readJson(req)
      const requested = Array.isArray(body?.order) ? body.order.filter((id) => typeof id === 'string') : null
      if (requested === null) throw new HttpError(400, 'body.order must be an array of ids')
      send(res, 200, { ok: true, order: await writeExtensionOrder(requested) })
      return
    }
    const extensionMatch = /^\/node-canvas\/extensions\/([^/]+)$/.exec(url.pathname)
    if (extensionMatch !== null) {
      if (req.method !== 'DELETE') throw new HttpError(405, 'use DELETE')
      const id = decodeURIComponent(extensionMatch[1])
      await unregisterExtension(id)
      await invalidateExtension(id)
      send(res, 200, { ok: true })
      return
    }
    if (url.pathname === `${PREFIX}/extension-file`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      const id = url.searchParams.get('id') ?? ''
      const rel = safeExtensionPath(url.searchParams.get('path') ?? '')
      if (rel === null) throw new HttpError(400, 'invalid path')
      const extension = (await extensionDirs()).get(id)
      if (extension === undefined) throw new HttpError(404, 'unknown extension ' + id)
      if (!extension.enabled) throw new HttpError(404, 'disabled extension')
      const type = EXTENSION_FILE_TYPES[path.extname(rel).toLowerCase()]
      if (type === undefined) throw new HttpError(400, 'unsupported file type')
      const content = await sourceFile(extension.path, rel, (await describeExtension(extension)).icon)
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
      res.end(content)
      return
    }
    if (url.pathname === `${PREFIX}/programs`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      send(res, 200, { ok: true, programs: [...(await catalog()).types.keys()] })
      return
    }
    if (url.pathname === `${PREFIX}/runs`) {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      send(res, 200, { ok: true, runs: networks.list() })
      return
    }
    if (url.pathname === `${PREFIX}/run`) {
      if (req.method !== 'POST') throw new HttpError(405, 'use POST')
      const body = await readJson(req)
      send(res, 200, { ok: true, runId: await networks.start(localWorkflows, body) })
      return
    }
    const runMatch = /^\/node-canvas\/run\/([0-9a-f-]+)(?:\/(cancel|action))?$/.exec(url.pathname)
    if (runMatch !== null) {
      const [, runId, action] = runMatch
      if (action !== undefined) {
        if (req.method !== 'POST') throw new HttpError(405, 'use POST')
        if (action === 'action') {
          const body = await readJson(req)
          const result = await networks.call(runId, body?.nodeId, body?.action, body?.payload)
          send(res, 200, { ok: true, result })
          return
        }
        send(res, 200, { ok: true, cancelled: networks.cancel(runId) })
        return
      }
      if (req.method !== 'GET') throw new HttpError(405, 'use GET')
      const state = networks.state(runId)
      if (state === null) throw new HttpError(404, 'unknown run ' + runId)
      send(res, 200, { ok: true, run: state })
      return
    }
    throw new HttpError(404, `unknown route: ${url.pathname}`)
  } catch (error) {
    const status = error instanceof ExtensionError || error instanceof HttpError || error instanceof WorkflowError ? error.status : 500
    send(res, status, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Host-side half of an extension: `host.mjs` next to `extension.json` receives a small API and
 * registers routes under `/node-canvas/ext/<id>/…`. Cached per file version, so editing it takes
 * effect on the next request.
 */
export async function loadExtensionHost(extension) {
  if (pluginClosing || extension.retired || extension.enabled === false) return null
  // Captured before the first await. Reading the file version yields at least once, and a settings
  // save, a removal or a plugin unload that lands in that window must still be able to invalidate
  // this load; capturing afterwards would adopt the bumped generation and resurrect the extension.
  const generation = extensionGeneration(extension.id)
  const stale = () => extensionGeneration(extension.id) !== generation
  pendingLoadCounts.set(extension.id, (pendingLoadCounts.get(extension.id) ?? 0) + 1)
  try {
    return await loadHostVersion(extension, stale)
  } finally {
    const remaining = (pendingLoadCounts.get(extension.id) ?? 1) - 1
    if (remaining > 0) pendingLoadCounts.set(extension.id, remaining)
    else pendingLoadCounts.delete(extension.id)
  }
}

async function loadHostVersion(extension, stale) {
  const file = path.join(extension.path, 'host.mjs')
  let version = 0
  try {
    const info = await lstat(file)
    if (!info.isFile()) return null
    version = info.mtimeMs
  } catch {
    return null
  }
  // Editing an extension's settings restarts its host module too, so the new values are used.
  try {
    const settingsVersion = (await stat(path.join(extension.path, 'settings.json'))).mtimeMs
    if (settingsVersion > version) version = settingsVersion
  } catch {
    // No settings file: the host module version alone decides.
  }
  const loading = extensionHostLoads.get(extension.id)
  if (loading !== undefined) {
    try {
      return await settleLoad(loading, stale)
    } catch {
      // Retry below so a request after a failed load can heal without a Host restart.
    }
  }
  const operation = (async () => {
    if (stale() === true) return null
    const cached = extensionHosts.get(extension.id)
    if (cached !== undefined && cached.version === version) return cached
    // A stale module is disposed before the new one is imported; otherwise its timers, child
    // processes and listeners outlive the code that owns them.
    if (cached !== undefined) {
      // A newer file replacing an older module is not an external invalidation: this very load
      // owns the fresh module, so bumping the generation here would make it discard itself.
      await disposeExtensionHost(extension.id, { invalidate: false })
    }
    const routes = []
    const module = await import(pathToFileURL(file).href + '?v=' + version)
    if (stale() === true) {
      console.log('[node-canvas:' + extension.id + '] load finished after the extension was '
        + 'disposed; the module is discarded')
      return null
    }
    let dispose = null
    if (typeof module.setup === 'function') {
      const returned = await module.setup({
        id: extension.id,
        name: extension.name,
        // Bumped when the contract gains something an extension must know about.
        apiVersion: 2,
        rootDir: extension.path,
        config: await readConfigFile(),
        route: (method, routePath, handler) => {
          if (typeof method !== 'string' || typeof routePath !== 'string' || typeof handler !== 'function') return
          routes.push({
            method: method.toUpperCase(),
            path: routePath.startsWith('/') ? routePath : '/' + routePath,
            handler,
          })
        },
        log: (message) => console.log('[node-canvas:' + extension.id + '] ' + message),
      })
      if (typeof returned === 'function') dispose = returned
      else if (returned !== null && typeof returned === 'object' && typeof returned.dispose === 'function') {
        dispose = () => returned.dispose()
      }
    }
    if (stale() === true) {
      // The extension was removed or reconfigured while setup ran: close what it just opened.
      if (typeof dispose === 'function') {
        await withDeadline(() => dispose(), CLEANUP_DEADLINE_MS, 'late dispose of extension ' + extension.id)
      }
      console.log('[node-canvas:' + extension.id + '] setup finished after the extension was '
        + 'disposed; its cleanup ran and nothing was registered')
      return null
    }
    const entry = { version, routes, dispose }
    extensionHosts.set(extension.id, entry)
    return entry
  })()
  extensionHostLoads.set(extension.id, operation)
  try {
    return await settleLoad(operation, stale)
  } finally {
    if (extensionHostLoads.get(extension.id) === operation) extensionHostLoads.delete(extension.id)
  }
}

/**
 * One level of the file system for the canvas' own picker: drives on an empty Windows path, a
 * file's folder when a file was passed, otherwise its children. Directories come first.
 */
async function listDirectory(target) {
  const windows = process.platform === 'win32'
  let dir = target
  let file = null
  if (dir === '') {
    if (windows !== true) return { ok: true, path: '/', parent: null, entries: (await children('/')) }
    const entries = []
    for (let code = 65; code <= 90; code += 1) {
      const drive = String.fromCharCode(code) + ':\\'
      try {
        if ((await stat(drive)).isDirectory()) entries.push({ name: drive.slice(0, 2), path: drive, isDirectory: true })
      } catch {
        // No such drive.
      }
    }
    return { ok: true, path: '', parent: null, entries }
  }
  try {
    const info = await stat(dir)
    if (info.isFile()) {
      file = dir
      dir = path.dirname(dir)
    } else if (info.isDirectory() !== true) {
      return { ok: false, error: 'not a folder' }
    }
  } catch {
    return { ok: false, error: 'no such folder: ' + dir }
  }
  try {
    const entries = await children(dir)
    const parent = path.dirname(dir)
    return {
      ok: true,
      path: dir,
      parent: parent === dir ? null : parent,
      entries,
      ...(file === null ? {} : { selected: file }),
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Visible children of one folder, directories first. */
async function children(dir) {
  const listed = await readdir(dir, { withFileTypes: true })
  const entries = []
  for (const entry of listed) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    entries.push({ name: entry.name, path: full, isDirectory: entry.isDirectory() })
  }
  entries.sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1
    return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' })
  })
  return entries
}

/**
 * The native picker of the desktop app, or null when this Host has none (a plain Node process,
 * for instance). Resolved per call so a plugin loaded before the app is ready still works.
 */
async function electronDialog() {
  try {
    const { createRequire } = await import('node:module')
    const requireFromHere = createRequire(import.meta.url)
    const electron = requireFromHere('electron')
    const dialog = electron?.dialog ?? electron?.remote?.dialog
    if (dialog !== null && dialog !== undefined && typeof dialog.showOpenDialog === 'function') return dialog
  } catch {
    // Not running inside Electron: the canvas falls back to typing the path.
  }
  return null
}

async function readConfigFile() {
  try {
    return JSON.parse(await readFile(path.join(fileURLToPath(new URL('./', import.meta.url)), 'config.json'), 'utf8'))
  } catch {
    return {}
  }
}

async function describeExtension(entry) {
  let present = false
  let hasPack = false
  try {
    present = (await stat(entry.path)).isDirectory()
  } catch {
    present = false
  }
  if (present === true) {
    try {
      hasPack = (await stat(path.join(entry.path, 'pack.json'))).isFile()
    } catch {
      hasPack = false
    }
  }
  const manifest = await readManifest(entry.path).catch(() => null) ?? {}
  if (Array.isArray(manifest.packs) && manifest.packs.length) hasPack = true
  const pack = !manifest.name && hasPack ? await readManifest(entry.path, 'pack.json').catch(() => null) : null
  const name = typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : pack?.name ?? entry.name
  const client = entry.enabled && /\.m?js$/i.test(manifest.client) ? safeExtensionPath(manifest.client) : null
  // A square icon is optional; it only has to be a relative path to an image.
  const icon = typeof manifest.icon === 'string' ? safeExtensionPath(manifest.icon) : null
  // A short blurb for the hover tooltip; long manifests must not produce a wall of text.
  const description = typeof manifest.description === 'string'
    ? manifest.description.replace(/\s+/g, ' ').trim().slice(0, 280)
    : ''
  // The newest mtime of anything the canvas loads from this extension. The client appends it to
  // those URLs, so editing an extension takes effect on the next load instead of being cached.
  let version = 0
  for (const candidate of ['extension.json', client, icon].filter((value) => typeof value === 'string')) {
    try {
      const info = await stat(path.join(entry.path, candidate))
      if (info.mtimeMs > version) version = info.mtimeMs
    } catch {
      // A missing optional file simply does not contribute.
    }
  }
  return {
    ...entry,
    name: typeof name === 'string' && name !== '' ? name : entry.id,
    description: description === '' ? null : description,
    version: Math.round(version),
    present,
    hasPack,
    client,
    icon: icon !== null && /\.(svg|png|jpe?g|webp|gif)$/i.test(icon) ? icon : null,
    // What this extension wants the user to fill in: declared in its own manifest, drawn by the
    // canvas' settings window. Empty when the extension needs no input.
    settings: settingsFields(manifest.settings),
  }
}

/**
 * Normalise an extension's declared settings fields. The manifest owns the format; this only
 * refuses entries the window could not draw.
 */
function settingsFields(raw) {
  if (Array.isArray(raw) !== true) return []
  const types = new Set(['text', 'path', 'number', 'boolean', 'select'])
  const fields = []
  for (const entry of raw.slice(0, 40)) {
    if (entry === null || typeof entry !== 'object') continue
    const key = typeof entry.key === 'string' ? entry.key.trim() : ''
    if (/^[A-Za-z0-9_-]{1,64}$/.test(key) !== true) continue
    const type = types.has(entry.type) ? entry.type : 'text'
    const field = { key, type }
    if (typeof entry.label === 'string') field.label = entry.label
    else if (entry.label !== null && typeof entry.label === 'object') {
      field.label = {}
      for (const language of ['en', 'zh']) {
        if (typeof entry.label[language] === 'string') field.label[language] = entry.label[language].slice(0, 120)
      }
    }
    if (typeof entry.hint === 'string') field.hint = entry.hint.slice(0, 240)
    else if (entry.hint !== null && typeof entry.hint === 'object') {
      field.hint = {}
      for (const language of ['en', 'zh']) {
        if (typeof entry.hint[language] === 'string') field.hint[language] = entry.hint[language].slice(0, 240)
      }
    }
    if (typeof entry.placeholder === 'string') field.placeholder = entry.placeholder.slice(0, 200)
    if (entry.pick === 'directory' || entry.pick === 'file') field.pick = entry.pick
    else if (type === 'path') field.pick = 'directory'
    if (entry.validate !== null && typeof entry.validate === 'object') {
      const validate = {}
      if (entry.validate.required === true) validate.required = true
      if (typeof entry.validate.min === 'number') validate.min = entry.validate.min
      if (typeof entry.validate.max === 'number') validate.max = entry.validate.max
      if (typeof entry.validate.pattern === 'string' && entry.validate.pattern.length <= 200) {
        try {
          new RegExp(entry.validate.pattern)
          validate.pattern = entry.validate.pattern
        } catch {
          // A broken pattern is ignored rather than breaking the whole form.
        }
      }
      if (entry.validate.path === 'directory' || entry.validate.path === 'file') validate.path = entry.validate.path
      if (Object.keys(validate).length > 0) field.validate = validate
    }
    if (typeof entry.default === 'string' || typeof entry.default === 'number' || typeof entry.default === 'boolean') {
      field.default = entry.default
    }
    if (type === 'select' && Array.isArray(entry.options)) {
      field.options = entry.options.slice(0, 40).map((option) => {
        if (typeof option === 'string') return { value: option.slice(0, 120), label: option.slice(0, 120) }
        if (option === null || typeof option !== 'object') return null
        const value = String(option.value ?? '')
        if (value === '') return null
        const label = option.label !== null && typeof option.label === 'object' ? option.label : String(option.label ?? value)
        return { value: value.slice(0, 120), label: typeof label === 'string' ? label.slice(0, 120) : label }
      }).filter((option) => option !== null)
    }
    fields.push(field)
  }
  return fields
}

async function listExtensions() {
  const removed = new Map()
  const entries = await extensionDirs(removed)
  const removedBuiltins = await Promise.all([...removed.values()].map(async entry => {
    const { id, name } = await describeExtension(entry)
    return { id, name }
  }))
  return { extensions: await Promise.all([...entries.values()].map(describeExtension)), order: [...entries.keys()], removedBuiltins }
}

/** Every directory under `packs/` becomes one pack entry, sorted by id. */
async function readPacks() {
  let entries
  try {
    entries = await readdir(PACKS_DIR, { withFileTypes: true })
  } catch {
    return []
  }
  const packs = []
  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue
    packs.push(await readPack(entry.name))
  }
  // Registered and bundled extensions contribute their own node definitions.
  for (const extension of (await extensionDirs()).values()) {
    if (!extension.enabled) continue
    try {
      if ((await stat(path.join(extension.path, 'pack.json'))).isFile() !== true) continue
    } catch {
      continue
    }
    const pack = await readPack(extension.id, extension.path)
    pack.extension = extension.id
    packs.push(pack)
  }
  packs.sort((left, right) => left.id.localeCompare(right.id))
  return packs
}

async function readPack(id, dir = path.join(PACKS_DIR, id)) {
  const file = path.join(dir, 'pack.json')
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { id, name: id, nodes: [], error: 'pack.json 缺失' }
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_PACK_BYTES) {
    return { id, name: id, nodes: [], error: 'pack.json 过大' }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { id, name: id, nodes: [], error: `pack.json 不是合法 JSON：${error.message}` }
  }
  const pack = normalizePack(id, raw)
  if (id === 'comfyui-sdcpp' || id === 'comfyui-core') {
    const config = await readConfigFile()
    if (id === 'comfyui-sdcpp' && typeof config?.sdCppRoot === 'string' && config.sdCppRoot.trim()) {
      pack.modelsRoot = config.sdCppRoot.trim()
    }
    if (id === 'comfyui-core' && typeof config?.outputDir === 'string' && config.outputDir.trim()) {
      pack.outputRoot = config.outputDir.trim()
    }
  }
  await attachPrograms(dir, pack.nodes)
  applyNodeOptions(pack.nodes, await readNodeOptions(dir))
  return pack
}

/**
 * A pack may ship node programs in `packs/<pack>/nodes/<Type>.mjs`. The source is attached to the
 * node definition so the client can carry it on the node itself: from then on the node runs
 * without the pack, independent of its name and its location.
 */
async function attachPrograms(dir, nodes) {
  for (const node of nodes) {
    if (typeof node.type !== 'string' || node.type === '') continue
    if (node.program !== undefined) continue
    for (const candidate of [
      path.join(dir, 'nodes', node.type + '.mjs'),
      path.join(FALLBACK_PROGRAMS, node.type + '.mjs'),
    ]) {
      try {
        const source = await readFile(candidate, 'utf8')
        if (source.trim() !== '') node.program = { source }
        break
      } catch {
        // Try the next location.
      }
    }
  }
  return nodes
}

/**
 * `options.json` beside `pack.json` carries per-type settings the converter must not manage:
 *
 *   { "SDCppKSampler": { "concurrency": "exclusive", "resource": "sd-server" } }
 *
 * It is read after the definitions so a regenerated `pack.json` keeps them.
 */
async function readNodeOptions(dir) {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, 'options.json'), 'utf8'))
    return raw !== null && typeof raw === 'object' && Array.isArray(raw) !== true ? raw : {}
  } catch {
    return {}
  }
}

function applyNodeOptions(nodes, options) {
  for (const node of nodes) {
    const extra = options[node.type]
    if (extra === null || typeof extra !== 'object') continue
    if (extra.concurrency === 'exclusive' || extra.concurrency === 'shared') {
      node.concurrency = extra.concurrency
      if (typeof extra.resource === 'string' && extra.resource !== '') node.resource = extra.resource
    }
  }
  return nodes
}

/** Keep only the fields the canvas uses, so a malformed pack cannot poison the client. */
function normalizePack(id, raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const nodes = []
  for (const item of Array.isArray(source.nodes) ? source.nodes : []) {
    const node = normalizeNode(item)
    if (node !== null) nodes.push(node)
  }
  return {
    id,
    name: text(source.name) || id,
    // A pack may name the model root its dropdowns read from (the sd.cpp pack does).
    ...(text(source.modelsRoot) === '' ? {} : { modelsRoot: text(source.modelsRoot) }),
    // …and the directory a preview node reads images from.
    ...(text(source.outputRoot) === '' ? {} : { outputRoot: text(source.outputRoot) }),
    nodes,
    error: nodes.length === 0 ? 'pack.json 里没有可用的节点定义' : null,
  }
}

function normalizeNode(item) {
  if (item === null || typeof item !== 'object') return null
  const type = text(item.type)
  if (type === '') return null
  const inputs = []
  for (const input of Array.isArray(item.inputs) ? item.inputs : []) {
    if (input === null || typeof input !== 'object') continue
    const name = text(input.name)
    if (name === '') continue
    inputs.push({
      name,
      type: text(input.type) || '*',
      widget: input.widget === true,
      ...(input.default === undefined ? {} : { default: json(input.default) }),
      ...(Array.isArray(input.options) ? { options: input.options.map((value) => String(value)) } : {}),
      ...(typeof input.step === 'number' ? { step: input.step } : {}),
      ...(typeof input.min === 'number' ? { min: input.min } : {}),
      ...(typeof input.max === 'number' ? { max: input.max } : {}),
      ...(typeof input.precision === 'number' ? { precision: input.precision } : {}),
      ...(input.multiline === true ? { multiline: true } : {}),
      // Kept but not drawn: the node view shows it its own way.
      ...(input.hidden === true ? { hidden: true } : {}),
      ...(typeof input.folder === 'string' && input.folder !== '' ? { folder: input.folder } : {}),
      ...(input.isOptional === true ? { optional: true } : {}),
    })
  }
  const outputs = []
  for (const output of Array.isArray(item.outputs) ? item.outputs : []) {
    if (output === null || typeof output !== 'object') continue
    const name = text(output.name)
    if (name === '') continue
    outputs.push({ name, type: text(output.type) || '*' })
  }
  return {
    type,
    display_name: text(item.display_name) || type,
    category: text(item.category),
    description: text(item.description),
    // An optional image area on the node body (ComfyUI's SaveImage preview).
    ...(item.preview !== null && typeof item.preview === 'object'
      ? {
          preview: {
            type: text(item.preview.type) || 'image',
            prefixFrom: text(item.preview.prefixFrom),
          },
        }
      : {}),
    // A program written straight into pack.json; files under nodes/ are attached later.
    ...(item.program !== null && typeof item.program === 'object'
      && typeof item.program.source === 'string' && item.program.source.trim() !== ''
      ? { program: { source: item.program.source } }
      : {}),
    // A node may ask for more room than the default box; the canvas honours it when placing one.
    ...(typeof item.width === 'number' && item.width >= 120 ? { width: Math.round(item.width) } : {}),
    ...(typeof item.height === 'number' && item.height >= 60 ? { height: Math.round(item.height) } : {}),
    // Declared concurrency: an exclusive node claims its resource for a whole run.
    ...(item.concurrency === 'exclusive' || item.concurrency === 'shared'
      ? { concurrency: item.concurrency }
      : {}),
    ...(typeof item.resource === 'string' && item.resource !== '' ? { resource: item.resource } : {}),
    inputs,
    outputs,
  }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function json(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

/**
 * `GET /node-canvas/files?root=<abs>&folder=<name>`: model files behind a dropdown. The node
 * carries the root itself, so no pack has to be installed for its choices to work.
 */
async function readModelFiles(root, folder) {
  if (typeof root !== 'string' || root === '' || path.isAbsolute(root) !== true) return []
  if (/^[A-Za-z0-9_-]+$/.test(folder) !== true) return []
  const models = path.join(root, 'models')
  const dir = path.join(models, folder)
  if (dir.startsWith(models + path.sep) !== true) return []
  const files = []
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile() !== true) continue
      if (MODEL_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) !== true) continue
      const full = path.join(entry.parentPath ?? entry.path, entry.name)
      const relative = path.relative(models, full).replace(/\\/g, '/')
      // Caches and scratch folders are not choices a workflow should be able to pick.
      if (relative.split('/').some((part) => part.startsWith('_') || part.startsWith('.'))) continue
      files.push(relative)
    }
  } catch {
    return []
  }
  files.sort((left, right) => left.localeCompare(right))
  return files.slice(0, 500)
}

const MODEL_EXTENSIONS = new Set(['.gguf', '.safetensors', '.sft', '.ckpt', '.pt', '.pth'])
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** `GET /node-canvas/output?root=&prefix=`: newest images matching a SaveImage prefix. */
async function readOutputImages(root, prefix) {
  if (typeof root !== 'string' || root === '' || path.isAbsolute(root) !== true) return []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const names = []
  for (const entry of entries) {
    if (entry.isFile() !== true) continue
    if (prefix !== '' && entry.name.startsWith(prefix) !== true) continue
    if (IMAGE_TYPES[path.extname(entry.name).toLowerCase()] === undefined) continue
    names.push(entry.name)
  }
  // ComfyUI names outputs with a zero-padded counter, so the newest file sorts last by name.
  names.sort((left, right) => right.localeCompare(left))
  const files = []
  for (const name of names.slice(0, 12)) {
    try {
      files.push({ name, mtime: (await stat(path.join(root, name))).mtimeMs })
    } catch {
      // A file that vanished mid-listing is simply skipped.
    }
  }
  return files
}

/** `GET /node-canvas/output-file?root=&name=`: one image, only from that exact directory. */
async function sendImage(res, root, name) {
  if (typeof root !== 'string' || root === '' || path.isAbsolute(root) !== true) {
    send(res, 400, { ok: false, error: 'invalid root' })
    return
  }
  if (/^[^\\/:*?"<>|]+\.(png|jpe?g|webp|gif)$/i.test(name) !== true) {
    send(res, 400, { ok: false, error: 'invalid name' })
    return
  }
  const file = path.join(root, name)
  if (path.dirname(file) !== path.resolve(root)) {
    send(res, 400, { ok: false, error: 'invalid name' })
    return
  }
  try {
    const data = await readFile(file)
    res.writeHead(200, {
      'content-type': IMAGE_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-store',
    })
    res.end(data)
  } catch {
    send(res, 404, { ok: false, error: 'not found' })
  }
}

/** Read and parse a JSON request body, refusing anything over `MAX_RUN_BODY`. */
/**
 * Take one dropped file and keep it, so a browser without a path can still name where it is.
 * The answer is the absolute host path the canvas gives to whatever needs to read that file.
 */
async function readInbox(req, url) {
  const raw = url.searchParams.get('name') ?? 'file'
  const name = path.basename(raw).replace(/[\u0000-\u001f]/g, '').trim() || 'file'
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_INBOX_BYTES) throw new HttpError(413, 'file too large (64 MB)')
    chunks.push(chunk)
  }
  if (size === 0) throw new HttpError(400, 'empty file')
  await mkdir(INBOX_DIR, { recursive: true })
  const stamp = Date.now().toString(36)
  const target = path.join(INBOX_DIR, stamp + '-' + name)
  await writeFile(target, Buffer.concat(chunks))
  return { path: target, name, bytes: size }
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_RUN_BODY) throw new HttpError(413, 'request body too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid JSON body')
  }
}

const localWorkflows = createWorkflowStorage(WORKFLOWS_DIR, 'local', writeWorkflow, wireCodec)
// Only the bundled Mixed adapter imports this fixed-directory store. setup(api) stays unchanged.
export const mixedWorkflows = createWorkflowStorage(path.join(EXTENSIONS_DIR, 'mixed', 'workflows'), 'mixed', writeWorkflow)

/** Stage a complete document beside the destination. Creating via hard link
 * refuses an existing target even if another writer just created it. */
async function writeWorkflow(target, bytes, create) {
  const staged = target + '.new-' + randomUUID()
  try {
    await writeFile(staged, bytes, { flag: 'wx' })
    if (create) await link(staged, target)
    else await rename(staged, target)
  } catch (error) {
    if (error.code === 'EEXIST') throw new WorkflowError(409, 'A workflow with that name already exists')
    throw error
  } finally {
    await unlink(staged).catch(() => {})
  }
}

function send(res, status, body) {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}
