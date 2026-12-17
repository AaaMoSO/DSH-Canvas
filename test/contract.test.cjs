// The contracts other code (and every extension) builds on. Each case takes the real declaration
// out of the shipped source, so a renamed field or a dropped argument fails here instead of in a
// user's panel.
const { client, host, executor, grabFunction, buildFunction, ok, eq, report } = require('./harness.cjs')

// Source labels are searchable independently of pack or node identity.
const filter = buildFunction(client, 'filterPacks', {})
const packs = [{ id: 'A/main', name: 'Tools', sources: ['OpenCV'], nodes: [{ type: 'A/main/Echo' }, { type: 'A/main/Other' }] },
  { id: 'B/main', name: 'Studio', nodes: [{ type: 'B/main/Echo' }] }]
eq('all packs in one library', filter(packs, ''), packs)
eq('source match returns the whole pack', filter(packs, ' opencv '), [packs[0]])
eq('a node may match across packs', filter(packs, 'echo').map(p => p.nodes[0].type), ['A/main/Echo','B/main/Echo'])
eq('search only changes the presented subset', packs[0].nodes.length, 2)
eq('unknown searches yield an empty library', filter(packs, 'impossible'), [])

// ---- the window-state switch: what a press means --------------------------------------------
const windowStep = buildFunction(client, 'windowStep', {})
eq('a press while the sheet travels is ignored', windowStep('opening', false, false), 'busy')
eq('an open sheet closes on a press', windowStep('open', false, false), 'close')
eq('...even when the window already looks full', windowStep('open', true, false), 'close')
eq('a hidden sidebar without a sheet only comes back', windowStep('idle', true, false), 'restore')
eq('a plain press opens the sheet', windowStep('idle', false, false), 'open')

// Extensions can convert documents, without owning a workflow or dispatching it to a backend.
const importer = grabFunction(client,'localImporter')
ok('native networks skip format adapters', importer.includes("parsed?.format !== 'canvas-wire'"))
ok('an adapter returns a validated network', importer.includes('await adapter.parse(') && importer.includes('await convertWire({ document })'))
ok('the designer uses a single store and never restores cached backend packs', !/loadRemotePacks|loadSourceWorkflows|sourceOfHome|runBackendWorkflow/.test(client))

// ---- what a node view is handed -------------------------------------------------------------
const viewStart = client.indexOf('function renderNodeView')
const viewBody = client.slice(viewStart, viewStart + 900)
for (const name of ['node', 'skin', 'React', 'helpers', 'setWidget', 'getWidget', 'notify']) {
  ok('a node view is handed ' + name, new RegExp('(^|[\\s{,])' + name + '[:,]', 'm').test(viewBody))
}

// ---- what a node program is handed ----------------------------------------------------------
const programContext = executor.slice(executor.indexOf('const context = {'), executor.indexOf('const underlying ='))
for (const name of ['nodeId', 'origin', 'runId', 'workflow', 'signal', 'config', 'workspace', 'log', 'lock']) {
  ok('a node program is handed ' + name, programContext.includes(name + ':'))
}

// ---- a created node carries its program, so the workflow is self-contained ------------------
const nodeForType = grabFunction(client, 'nodeForType')
ok('a created node copies the program source it was defined with', nodeForType.includes('program: { source: programSource }'))
ok('...but keeps the definition in the pack', nodeForType.includes('hydrateNode'))

// ---- a workflow write replaces the file, never truncates it --------------------------------
const writeWorkflow = grabFunction(host, 'writeWorkflow')
ok('a workflow is written to a staging name first', /\.new-/.test(writeWorkflow) && writeWorkflow.includes('writeFile(staged'))
ok('...and renamed over the target', writeWorkflow.includes('rename(staged, target)'))

// ---- an extension is told when the canvas is done with it ---------------------------------
ok('the host passes an api version', host.includes('apiVersion: 2'))
ok('the client passes one too', client.includes('apiVersion: 2'))
ok('a replaced host module is disposed first',
  host.includes('disposeExtensionHost(extension.id, { invalidate: false })'))
ok('...without invalidating the load that owns the replacement',
  host.includes('const invalidate = options?.invalidate !== false'))
const removeExtensionHost = grabFunction(host, 'invalidateExtension')
ok('a removed host module is disposed', removeExtensionHost.includes('disposeExtensionHost(id)') && /await unregisterExtension\(id\)\s+await invalidateExtension\(id\)/.test(host))
ok('a setup return value becomes a disposer', host.includes('dispose = returned') && client.includes('cleanup.push(returned)'))
ok('the client runs its disposers on unmount', client.includes('void disposeExtensionList(disposers)'))

// ---- a crashed panel explains itself instead of going blank -------------------------------
ok('the canvas is wrapped in an error boundary', client.includes('class PanelBoundary extends React.Component'))
ok('...and the slot registers the wrapper', client.includes('}, CanvasPanel))'))
ok('the crash card offers a reload', client.includes("location.reload()"))

// ---- a view's own controls keep their clicks ----------------------------------------------
ok('the view area is marked for the pointer handlers', client.includes("'data-nc-view': '1'"))
ok('a press inside a view is left to the view', client.includes('function pressInView(event)'))
ok('the shell does not capture a press that started in a view',
  client.includes('if (pressInView(event)) return'))
ok('the node does not start a gesture from a view either',
  /pressInView\(event\)\) return\n        event\.stopPropagation\(\)/.test(client))

// ---- the kernel owns a general settings section, with the language in it -----------------
const sectionScope = { CORE_SECTION:'/general', EXTENSIONS_SECTION:'/extensions', tr:key=>key,
  extensions:[{id:'core',enabled:false,settings:[]},{id:'another',settings:[{key:'path'}]},{id:'old',retired:true}] }
sectionScope.coreSection = buildFunction(client, 'coreSection', sectionScope)
const sections = buildFunction(client, 'settingsSections', sectionScope)()
eq('general settings first, then tools and each current extension once', sections.map(item=>item.id), ['/general','/extensions','core','another'])
const fieldExpression = client.match(/const fieldOwner = (.+)/)[1]
const ownerFor = new Function('settingsSectionItem', 'return ' + fieldExpression)
eq('only declared fields request values from the host', sections.map(ownerFor), [null,null,null,'another'])
ok('an empty section skips the host read', client.includes('if (!fieldOwner) return undefined'))
ok('it offers a language choice', client.includes("h('option', { key: 'zh', value: 'zh-CN' }")
  && client.includes("h('option', { key: 'en', value: 'en' }"))
ok('the choice is remembered', client.includes("const LANGUAGE_KEY = 'dsh.node-canvas.language'"))
ok('an explicit choice wins over the app locale', client.includes("if (languageOverride === 'zh-CN') return true"))
ok('the choice bypasses the locale service binding',
  client.includes("if (languageOverride !== '') {") && client.includes('const chosen = languageOverride'))
ok('extension-declared labels follow the choice too', client.includes('const chinese = prefersChinese()'))

// ---- a component that moved out of the canvas must be handed everything it calls ----------
function bodyOf(source, header) {
  const start = source.indexOf(header)
  if (start < 0) throw new Error('no ' + header)
  let depth = 0
  let index = source.indexOf('{', start)
  for (let cursor = index; cursor < source.length; cursor += 1) {
    if (source[cursor] === '{') depth += 1
    else if (source[cursor] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(index, cursor + 1)
    }
  }
  throw new Error('unbalanced ' + header)
}

/** Code only: the prose in these files is full of words followed by parentheses. */
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
}

function missingProps(source, header) {
  const body = stripComments(bodyOf(source, header))
  const local = new Set()
  for (const match of body.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) local.add(match[1])
  for (const match of body.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)) local.add(match[1])
  const provided = new Set(['props', 'React', 'h', 'tr', 'S', 'Glyph', 'UNNAMED_KEY'])
  const destructure = /const\s*\{([\s\S]*?)\}\s*=\s*props/.exec(body)
  if (destructure !== null) {
    for (const name of destructure[1].split(',')) {
      const clean = name.trim()
      if (clean !== '') provided.add(clean)
    }
  }
  const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'function',
    'of', 'in', 'instanceof', 'new', 'await', 'yield', 'else', 'do', 'case', 'delete', 'throw',
    'String', 'Number', 'Math', 'JSON', 'Object', 'Array', 'Boolean', 'parseInt', 'isNaN', 'void'])
  const missing = new Set()
  for (const match of body.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1]
    if (provided.has(name) || local.has(name) || keywords.has(name)) continue
    missing.add(name)
  }
  return [...missing].sort()
}

ok('no source ownership gates or execution backend registration', !/registerSource:|registerBackend:|rejectMixedNode|documentAllowsMixed/.test(client))
eq('the workflow list is handed every helper it calls',
  missingProps(client, 'function WorkflowList(props)'), [])

// ---- pinning refuses programs that cannot stand alone ------------------------------------
ok('pinning checks the program before copying it', client.includes('sourceIsSelfContained(programSource)'))
ok('...and says so when it refuses', client.includes("tr('notice.pinSkipped')"))
ok('hydrating from a pack uses the same rule', client.includes('sourceIsSelfContained(definitionProgram)'))
ok('the detector tokenizes instead of stripping with a few regexes',
  client.includes('function sourceModuleSpecifiers')
  && client.includes('sourceModuleSpecifiers(source)'))
ok('...letting node: builtins through and rejecting the rest',
  client.includes("specifier.startsWith('node:')"))

// ---- the execution model is stated, not implied ------------------------------------------
ok('run-start records the isolation mode', executor.includes('isolation: this.usesIsolation()'))
ok('local runs use a saved network and never a submitted execution plan', host.includes('networks.start(localWorkflows, body)') && !host.includes('executor.start('))

// ---- a pinned node has an explicit way back to its pack ------------------------------------
ok('the node menu offers a refresh', client.includes("tr('menu.refresh')"))
ok('...which re-reads the definition and the pinning rule',
  client.includes('function refreshNodeFromDefinition(node)')
  && client.includes('sourceIsSelfContained(programSource)'))
ok('...and is disabled when the pack is gone',
  client.includes('disabled: definitionFor(node) === undefined'))

// ---- pinned copies already in a file are audited when it is opened ------------------------
ok('hydration only trusts an inline copy that can run', client.includes('usableInlineProgram(node)'))
ok('...and drops one it cannot', client.includes('delete hydrated.program'))
ok('opening a file counts the copies it must drop', client.includes('pendingPinnedAudit += rejected'))
ok('...and the panel says so once', client.includes("tr('notice.programsRejected'"))
ok('bracket access on import.meta is treated as unverifiable', client.includes('metaBrackets > plainUrlBrackets'))

// ---- a node view can ask for its own redraw ---------------------------------------------
ok('views receive a redraw helper', client.includes('redraw: redrawView'))
ok('...backed by a canvas state bump', client.includes('const redrawView = React.useCallback'))
ok('a view that changes its own state calls it', require('node:fs').readFileSync(
  require('node:path').join(__dirname, '..', 'extensions/agent-views/client.mjs'), 'utf8')
  .includes('helpers.redraw'))

// ---- a view displays a run value through the run state -----------------------------------
ok('views can ask for the newest run', client.includes('run: () => (runDetail === null'))
ok('...and the value their node received', client.includes("runInput: (name) =>"))
ok('the run state carries node inputs', executor.includes('inputs: Object.fromEntries(run.display)'))
ok('the agent views share one extension', require('node:fs').existsSync(
  require('node:path').join(__dirname, '..', 'extensions/agent-views/extension.json')))

// ---- a new node starts from its definition's values --------------------------------------
ok('specs carry the definition default', client.includes('spec.default === undefined ? {} : { default: spec.default }'))
ok('...and hydration writes it into the store', client.includes('function valuesFor(store, specs)'))
ok('the module defines the json helper it uses', client.includes('function json(value)'))

// ---- an import resolves control names before the nodes have an origin --------------------
ok('a type resolves its widget names for an adapter', client.includes('function widgetNamesForType('))
ok('...and the adapter context falls back to it', client.includes('widgetNamesForType(node?.type, libraries)'))
ok('positional import values are repaired on load', client.includes("const match = /^widget_(\\d+)$/.exec(key)"))

report('contract')
