import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

function fail(status, message) {
  throw Object.assign(new Error(message), { status })
}

function workflowName(name) {
  if (typeof name !== 'string' || !name || name.trim() !== name || name.length > 120 ||
    /[\\/:*?"<>|\u0000-\u001f]|^\.|\.$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
    fail(400, '无效的工作流名称。')
  }
  return name
}

const revisionOf = (text) => createHash('sha256').update(text).digest('hex')

async function read(file) {
  const text = await readFile(file, 'utf8')
  return { text, revision: revisionOf(text) }
}

async function checkRevision(file, expected) {
  if (expected === undefined) return
  if (typeof expected !== 'string' || !expected) fail(400, '请提供工作流版本。')
  const current = await read(file).catch((error) => {
    if (error.code === 'ENOENT') fail(409, '文件已被移走，请重新打开或另存为。')
    throw error
  })
  if (current.revision !== expected) fail(409, '文件已更改，请重新打开或另存为。')
}

// All tabs use the same Host. Recheck the disk revision *inside* the queue, after staging.
// A hard link publishes a complete new file only if its name is still free.
let pending = Promise.resolve()
function mutate(action) {
  const result = pending.then(action)
  pending = result.catch(() => {})
  return result
}

async function publish(file, text, expected) {
  if (expected === undefined) fail(428, '缺少工作流版本。请重新打开或另存为。')
  await mkdir(path.dirname(file), { recursive: true })
  const temp = file + '.new-' + randomUUID()
  try {
    await writeFile(temp, text, { flag: 'wx' })
    if (expected === null) await link(temp, file)
    else {
      await checkRevision(file, expected)
      await rename(temp, file)
    }
  } finally {
    await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error })
  }
}

export function registerWorkflows(api, settings) {
  function route(method, action, handle) {
    api.route(method, '/workflow/' + action, async ({ body = {}, query } = {}) => {
      try {
        const { comfyuiRoot } = await settings()
        if (!comfyuiRoot) fail(400, 'settings.json 缺少 comfyuiRoot')
        const dir = path.join(comfyuiRoot, 'user', 'default', 'workflows')
        const file = (name) => path.join(dir, workflowName(name) + '.json')
        const perform = () => handle({ dir, file, body, query })
        const data = await (method === 'GET' ? perform() : mutate(perform))
        return { status: 200, body: { ok: true, ...data } }
      } catch (error) {
        const status = error.status ?? (error.code === 'EEXIST' ? 409 : error.code === 'ENOENT' ? 404 : 500)
        return { status, body: { ok: false, error: error.code === 'EEXIST' ? '已有同名工作流，请另选名称。' : error.message } }
      }
    })
  }
  route('GET', 'read', async ({ file, query }) => {
    const name = query.get('name')
    return { name, ...await read(file(name)) }
  })
  route('GET', 'list', async ({ dir }) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const workflows = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -5)).sort()
    return { workflows, dir }
  })
  route('POST', 'write', async ({ file, body }) => {
    const { name, workflow, expectedRevision } = body
    if (!Array.isArray(workflow?.nodes) || !Array.isArray(workflow.links)) fail(400, '工作流缺少节点或连线。')
    const text = JSON.stringify(workflow, null, 2)
    const target = file(name)
    await publish(target, text, expectedRevision)
    return { name, file: target, revision: revisionOf(text) }
  })
  route('POST', 'rename', async ({ file, body }) => {
    const { from, to, expectedRevision } = body
    const source = file(from)
    const target = file(to)
    await checkRevision(source, expectedRevision)
    if (source !== target) {
      await link(source, target)
      await unlink(source)
    }
    return { name: to, revision: (await read(target)).revision }
  })
  route('POST', 'delete', async ({ file, body }) => {
    const target = file(body.name)
    await checkRevision(target, body.expectedRevision)
    await unlink(target)
    return { name: body.name }
  })
}
