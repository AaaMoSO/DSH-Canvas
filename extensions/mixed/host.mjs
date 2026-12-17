/** A Mixed library owns its files inside the extension. Use the Host's same
 * storage transactions as Local, adding only the source-specific summary. */
import { mixedWorkflows as storage } from '../../index.js'

const PREFIX = '/workflows'

function originsOf(document) {
  const counts = { local: 0, remote: 0, undecided: 0 }
  const types = new Set()
  for (const node of document.graph.nodes) {
    const origin = typeof node.origin === 'string' ? node.origin : ''
    if (origin === 'local' || origin.startsWith('local:')) counts.local += 1
    else if (origin === 'remote' || origin.startsWith('remote:')) counts.remote += 1
    else counts.undecided += 1
    if (typeof node.type === 'string' && node.type !== '') types.add(node.type)
  }
  return { counts, types: [...types].sort() }
}

export function setup(api) {
  const route = (method, suffix, handler) => {
    api.route(method, PREFIX + suffix, async ({ url, body }) => {
      const tail = suffix ? url.pathname.slice(url.pathname.indexOf(PREFIX + '/') + PREFIX.length + 1) : ''
      const result = await handler(decodeURIComponent(tail), body ?? {})
      return { status: 200, body: { ok: true, ...result } }
    })
  }
  route('GET', '', async () => ({ workflows: await storage.list(originsOf) }))
  route('GET', '/*', async (name) => {
    const document = await storage.read(name)
    return { document, revision: document.revision }
  })
  route('PUT', '/*', (name, body) => storage.save(name, body.document, body.expectedRevision))
  route('DELETE', '/*', (name, body) => storage.remove(name, body.expectedRevision))
  route('POST', '/*', (rest, body) => {
    if (!rest.endsWith('/rename')) return { ok: false, error: 'Unknown workflow operation' }
    return storage.rename(rest.slice(0, -'/rename'.length), body.to, body.expectedRevision)
  })
}
