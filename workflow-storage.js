/** Local and extension libraries use the same compare-and-swap rules. A backup is
 * the exact previous file, so a user can copy it back even without Canvas. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, lstat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export class WorkflowError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 64 && name === name.trim()
    && !/[\\/:*?"<>|\u0000-\u001f]/.test(name) && !name.startsWith('.') && !name.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)
}

const key = (name) => name.normalize('NFC').toLowerCase()
const revisionOf = (bytes) => createHash('sha256').update(bytes).digest('hex')
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function isGraph(graph) {
  return record(graph) && Array.isArray(graph.nodes) && graph.nodes.every(record)
    && Array.isArray(graph.links) && graph.links.every(record)
}

// Older files can be bare graphs or pre-v4 envelopes. Reading never edits them.
// On the first successful mutation we archive the original bytes and write v4.
function decode(bytes, name, home, codec) {
  let parsed
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new WorkflowError(422, `Unreadable workflow ${name}. Restore a version from .history before editing.`)
  }
  if (codec) {
    try {
      return { format: codec.format, version: codec.version, home, name, graph: codec.decode(parsed) }
    } catch (error) {
      throw new WorkflowError(422, `Cannot open workflow ${name}. ${error.message}`)
    }
  }
  const envelope = record(parsed) && Object.hasOwn(parsed, 'graph')
  const graph = envelope ? parsed.graph : parsed
  if (!isGraph(graph) || (envelope && (parsed.version > 4
      || (parsed.format !== undefined && parsed.format !== 'node-canvas-workflow')))) {
    throw new WorkflowError(422, `Damaged or unsupported workflow ${name}. Original file preserved.`)
  }
  return { ...(envelope ? parsed : {}), format: 'node-canvas-workflow', version: 4, home, name, graph }
}

function checkVersion(current, expected, createAllowed) {
  if (expected === null || expected === undefined) {
    if (createAllowed && current === null) return
    if (expected === undefined) throw new WorkflowError(428, 'expectedRevision required. Reopen the workflow before editing.')
    throw new WorkflowError(409, 'Workflow already exists or needs a revision. Choose another name or reload.')
  }
  if (typeof expected !== 'string' || !expected) throw new WorkflowError(400, 'Invalid expectedRevision')
  if (current?.revision !== expected) throw new WorkflowError(409, 'Workflow changed or was removed. Reload or save a copy.')
}

// One lock per library also serializes two-name operations. All windows and
// Host instances sharing the directory observe the same exclusive lock file.
const queues = new Map()
function mutate(dir, action) {
  const previous = queues.get(dir) ?? Promise.resolve()
  const operation = previous.then(() => locked(dir, action))
  const tail = operation.catch(() => {}).finally(() => {
    if (queues.get(dir) === tail) queues.delete(dir)
  })
  queues.set(dir, tail)
  return operation
}

async function locked(dir, action) {
  await mkdir(dir, { recursive: true })
  const lock = path.join(dir, '.write.lock')
  try {
    await writeFile(lock, JSON.stringify({ pid: process.pid, created: Date.now() }), { flag: 'wx' })
  } catch (error) {
    if (error.code === 'EEXIST') throw new WorkflowError(409, 'Workflow library busy. Retry after the current save. Check .write.lock after an interrupted Host.')
    throw error
  }
  try {
    return await action()
  } finally {
    await unlink(lock)
  }
}

async function archive(dir, name, bytes) {
  const history = path.join(dir, '.history', name)
  await mkdir(history, { recursive: true })
  const file = `${Date.now()}-${randomUUID()}.json`
  await writeFile(path.join(history, file), bytes, { flag: 'wx' })
  // Keep the latest 30 versions per name. A cleanup failure must not turn a
  // successfully archived version into a failed save.
  const versions = (await readdir(history)).filter((item) => /^\d{13}-[a-f0-9-]{36}\.json$/.test(item)).sort()
  for (const old of versions.slice(0, -30)) {
    if (old !== file) await unlink(path.join(history, old)).catch(() => {})
  }
}

export function createWorkflowStorage(dir, home, publish, codec) {
  function encode(document) {
    if (!codec) return JSON.stringify(document, null, 2)
    try {
      return JSON.stringify(codec.encode(document.graph), null, 2)
    } catch (error) {
      throw new WorkflowError(400, error.message)
    }
  }

  const target = (name) => path.join(dir, name + '.json')
  async function names() {
    try {
      return (await readdir(dir)).filter((item) => /\.json$/i.test(item))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }

  async function existing(name) {
    if (!validName(name)) throw new WorkflowError(400, 'Invalid workflow name')
    const matches = (await names()).filter((file) => key(file) === key(name + '.json'))
    if (matches.length > 1 || (matches.length === 1 && matches[0] !== name + '.json')) {
      throw new WorkflowError(409, `Name conflicts with ${matches.join(', ')}`)
    }
    let info
    try {
      info = await lstat(target(name))
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    if (!info.isFile()) throw new WorkflowError(409, 'Workflow path is not a regular file')
    const bytes = await readFile(target(name))
    return { bytes, revision: revisionOf(bytes), document: decode(bytes, name, home, codec) }
  }

  async function read(name) {
    const current = await existing(name)
    if (!current) throw new WorkflowError(404, `No workflow named ${name}`)
    return { ...current.document, revision: current.revision }
  }

  async function list(describe = () => ({})) {
    const rows = []
    for (const file of await names()) {
      const name = file.slice(0, -5)
      try {
        const location = path.join(dir, file)
        const info = await lstat(location)
        if (!info.isFile() || !validName(name)) throw new WorkflowError(422, 'Invalid workflow file')
        const bytes = await readFile(location)
        const document = decode(bytes, name, home, codec)
        rows.push({ name, bytes: bytes.length, mtime: info.mtimeMs, revision: revisionOf(bytes), ...describe(document) })
      } catch (error) {
        if (error.code !== 'ENOENT') rows.push({ name, mtime: 0, error: error.message, revision: null })
      }
    }
    return rows.sort((a, b) => b.mtime - a.mtime)
  }

  async function save(name, document, expected) {
    if (!isGraph(document?.graph)) throw new WorkflowError(400, 'Workflow needs a graph with nodes and links')
    return mutate(dir, async () => {
      const current = await existing(name)
      checkVersion(current, expected, true)
      const next = { ...current?.document, ...document, format: 'node-canvas-workflow', version: 4, name, home }
      delete next.revision
      const bytes = encode(next)
      if (current) await archive(dir, name, current.bytes)
      await publish(target(name), bytes, current === null)
      return { name, revision: revisionOf(bytes) }
    })
  }

  async function renameWorkflow(from, to, expected) {
    return mutate(dir, async () => {
      const current = await existing(from)
      checkVersion(current, expected, false)
      if (from === to) return { name: to, revision: current.revision }
      if (await existing(to)) throw new WorkflowError(409, `A workflow named ${to} already exists`)
      await archive(dir, from, current.bytes)
      const next = { ...current.document, name: to }
      delete next.revision
      const bytes = encode(next)
      await publish(target(to), bytes, true)
      // Preserve both copies if the old file cannot be removed and report the failure.
      await unlink(target(from))
      return { name: to, revision: revisionOf(bytes) }
    })
  }

  async function remove(name, expected) {
    return mutate(dir, async () => {
      const current = await existing(name)
      checkVersion(current, expected, false)
      await archive(dir, name, current.bytes)
      await unlink(target(name))
    })
  }
  return { read, list, save, rename: renameWorkflow, remove }
}
