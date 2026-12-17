window.__ModuleLoader__.load({
  id: '@local/node-canvas',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'node-canvas'
    function documentKey(home, name) { return JSON.stringify([home, name]) }

    // Writes for a document are serialized. A revision belongs to the snapshot submitted,
    // even if the user edits again or switches panels before the response arrives.
    function createDocumentStore() {
      const documents = new Map()
      const queues = new Map()
      function record(home, name) {
        const key = documentKey(home, name)
        if (!documents.has(key)) documents.set(key, { key, home, name, revision: null, saved: null, graph: null, history: null })
        return documents.get(key)
      }
      function enqueue(doc, action) {
        const ready = queues.get(doc.key) ?? Promise.resolve()
        const result = ready.then(() => action(doc))
        const done = result.catch(() => {}).finally(() => {
          if (queues.get(doc.key) === done) queues.delete(doc.key)
        })
        queues.set(doc.key, done)
        return result
      }
      return { record, enqueue, documents, queues, active: null, opening: 0, pending: null, running: new Set() }
    }

    const STORE_KEY = 'dsh.node-canvas.wire.graph.v1'
// The saved copy of the workflow this canvas came from, so the dirty state survives a reload.
const BASELINE_KEY = 'dsh.node-canvas.wire.baseline.v1'
// Label the canvas run carries on the Host; only one temporary workflow exists at a time.
// Every run now belongs to a library workflow, so there is no temporary run label any more.
// How long a tile is held before it becomes a drag handle. Kept tiny: the movement itself is
// what distinguishes a drag from a click, not the length of the press.
const EXTENSION_ARM_MS = 30
// A backend run outlives the panel: the panel is unmounted when the sidebar shows the chat.
const REMOTE_RUN_KEY = 'dsh.node-canvas.remoteRun.v1'
const REMOTE_RUN_MAX_AGE = 6 * 60 * 60 * 1000
const RUNS_POLL_MS = 2500
const REMOTE_POLL_MS = 800
const SERVICE_POLL_MS = 1500

/** The same service state, field by field: a poll that learned nothing must not redraw. */
function sameServiceState(left, right) {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  return left.status === right.status
    && (left.startedAt ?? 0) === (right.startedAt ?? 0)
    && (left.error ?? '') === (right.error ?? '')
}

/**
 * The run domain, owned outside the panel.
 *
 * The panel unmounts whenever the sidebar shows the conversation (the main slot is keyed), so
 * polling, following and remembering runs cannot live in a component effect. This controller is
 * created once per page and reports snapshots to whatever panel happens to be mounted.
 */
function createRunController() {
  const listeners = new Set()
  let runs = []
  let remoteRun = null
  let submitting = false
  let services = {}
  let backends = []
  let serviceTimer = 0
  let runsTimer = 0
  // While a workflow runs, the poll speeds up so the highlighted node follows the executor.
  let fastTimer = 0
  let runsSignature = ''
  let followToken = 0
  let started = false

  function snapshot() {
    return { runs, remoteRun, services }
  }

  /** Merge a patch into the service map; the panel keeps calling this like a state setter. */
  function updateServices(mutator) {
    const next = typeof mutator === 'function' ? mutator(services) : mutator
    if (next === null || typeof next !== 'object') return
    services = next
    emit()
    scheduleServicePoll()
  }

  function setService(id, value) {
    // Polling runs on a timer; reporting the same state again would redraw the panel for nothing.
    if (sameServiceState(services[id], value)) return
    updateServices((current) => ({ ...current, [id]: value }))
  }

  function emit() {
    const value = snapshot()
    for (const listener of [...listeners]) {
      try {
        listener(value)
      } catch {
        // A broken subscriber must not stop the others.
      }
    }
  }

  function subscribe(listener) {
    listeners.add(listener)
    listener(snapshot())
    return () => {
      listeners.delete(listener)
    }
  }

  function remember(note) {
    try {
      if (note === null) localStorage.removeItem(REMOTE_RUN_KEY)
      else localStorage.setItem(REMOTE_RUN_KEY, JSON.stringify(note))
    } catch {
      // Losing the note only costs the automatic resume.
    }
  }

  function readNote() {
    try {
      const raw = localStorage.getItem(REMOTE_RUN_KEY)
      return raw === null ? null : JSON.parse(raw)
    } catch {
      return null
    }
  }

  function setRemoteRun(next) {
    remoteRun = next
    if (next === null || next.status !== 'running') remember(null)
    else remember({ id: next.id, backendId: next.backend, label: next.label ?? null, startedAt: next.startedAt, status: 'running' })
    emit()
  }

  /** What a backend says about its service, normalized across providers. */
  async function probeBackend(backend) {
    if (typeof backend.status === 'function') {
      try {
        const info = await backend.status()
        if (info === null || typeof info !== 'object') return null
        return {
          starting: info.starting === true,
          ready: info.ready === true || info.reachable === true || info.status === 'ready',
          startedAt: typeof info.startedAt === 'number' ? info.startedAt : undefined,
          error: typeof info.error === 'string' ? info.error : undefined,
        }
      } catch {
        return null
      }
    }
    if (typeof backend.probe === 'function') {
      try {
        return { starting: false, ready: (await backend.probe()) === true, startedAt: undefined, error: undefined }
      } catch {
        return null
      }
    }
    return null
  }

  /** Adopt what each backend already reports: a running service counts as started, a boot is followed. */
  async function trackServices() {
    for (const backend of backends) {
      if (Object.prototype.hasOwnProperty.call(services, backend.id)) continue
      const info = await probeBackend(backend)
      if (info === null) {
        setService(backend.id, { status: 'idle', startedAt: 0 })
      } else if (info.starting === true) {
        setService(backend.id, { status: 'starting', startedAt: info.startedAt ?? Date.now() })
      } else if (info.ready === true) {
        setService(backend.id, { status: 'ready', startedAt: info.startedAt ?? Date.now() })
      } else {
        setService(backend.id, { status: 'idle', startedAt: 0 })
      }
    }
  }

  /** Ask again while something boots; the panel may be unmounted for the whole boot. */
  function scheduleServicePoll() {
    const booting = Object.values(services).some((state) => state !== null && typeof state === 'object' && state.status === 'starting')
    if (booting !== true) {
      if (serviceTimer !== 0) {
        clearInterval(serviceTimer)
        serviceTimer = 0
      }
      return
    }
    if (serviceTimer !== 0) return
    serviceTimer = setInterval(() => {
      void pollServices()
    }, SERVICE_POLL_MS)
  }

  async function pollServices() {
    for (const backend of backends) {
      if (services[backend.id]?.status !== 'starting') continue
      const info = await probeBackend(backend)
      if (info === null || info.starting === true) continue
      if (info.ready === true) {
        setService(backend.id, { status: 'ready', startedAt: info.startedAt ?? services[backend.id]?.startedAt ?? Date.now() })
      } else {
        setService(backend.id, { status: 'idle', startedAt: 0, error: info.error ?? null })
      }
    }
  }

  async function refreshRuns() {
    try {
      const response = await fetch('/node-canvas/runs', { cache: 'no-store' })
      if (response.ok !== true) return
      const payload = await response.json()
      if (Array.isArray(payload.runs) !== true) return
      // A running workflow also reports the node it is on, and only that may change between polls.
      const signature = payload.runs.map((run) => run.id + ':' + run.status + ':' + (run.finishedAt ?? 0)
        + ':' + (run.revision ?? 0) + ':' + !!run.paused + ':' + !!run.cleaning + ':' + !!run.cancelling + ':' + (run.current === null || run.current === undefined ? '' : run.current.node)).join('|')
      const running = payload.runs.some((run) => run.status === 'running')
      if (signature !== runsSignature) {
        runsSignature = signature
        runs = payload.runs
        emit()
      }
      if (running === true && fastTimer === 0) {
        fastTimer = setTimeout(() => {
          fastTimer = 0
          void refreshRuns()
        }, 250)
      }
    } catch {
      // A Host that is not answering leaves the dots at their last state.
    }
  }

  function start() {
    if (started === true) return
    started = true
    void refreshRuns()
    runsTimer = setInterval(() => {
      void refreshRuns()
    }, RUNS_POLL_MS)
    if (remoteRun?.status === 'running') {
      const owner = backends.find((item) => item.id === remoteRun.backend)
      if (owner) void follow(owner, remoteRun.id)
    } else restoreRemote()
    void trackServices()
  }

  function stop() {
    started = false
    if (runsTimer !== 0) {
      clearInterval(runsTimer)
      runsTimer = 0
    }
    if (fastTimer !== 0) {
      clearTimeout(fastTimer)
      fastTimer = 0
    }
    followToken += 1
    if (serviceTimer !== 0) {
      clearInterval(serviceTimer)
      serviceTimer = 0
    }
  }

  function setBackends(list) {
    backends = Array.isArray(list) ? list : []
    if (remoteRun === null) restoreRemote()
    void trackServices()
  }

  /** Pick up a run that was still going when the panel went away. */
  function restoreRemote() {
    const stored = readNote()
    if (stored === null || typeof stored !== 'object') return
    if (stored.status !== 'running' || typeof stored.id !== 'string') {
      remember(null)
      return
    }
    if (typeof stored.startedAt === 'number' && Date.now() - stored.startedAt > REMOTE_RUN_MAX_AGE) {
      remember(null)
      return
    }
    const backend = backends.find((item) => item.id === stored.backendId)
    if (backend === undefined) return // Extensions can register after the panel starts.
    setRemoteRun({
      id: stored.id,
      backend: backend.id,
      status: 'running',
      startedAt: stored.startedAt,
      error: null,
      label: typeof stored.label === 'string' ? stored.label : null,
      images: 0,
    })
    void follow(backend, stored.id)
  }

  async function startRemoteRun(backend, prompt, label) {
    if (submitting || remoteRun?.status === 'running' || readNote()?.status === 'running') {
      throw new Error(tr('notice.busyRemote'))
    }
    submitting = true
    try {
      const job = await backend.start({ prompt, label })
      if (!job || typeof job.id !== 'string' || !job.id) throw new Error('Missing remote task ID')
      setRemoteRun({ id: job.id, backend: backend.id, status: 'running', startedAt: Date.now(), error: null, label, images: 0 })
      void follow(backend, job.id)
    } finally { submitting = false }
  }

  async function cancelRemoteRun() {
    const current = remoteRun
    if (!current || current.status !== 'running' || current.cancelling) return
    const backend = backends.find((item) => item.id === current.backend)
    if (!backend?.cancel) throw new Error(tr('notice.homeUnavailable'))
    await backend.cancel(current.id)
    if (remoteRun?.id === current.id && remoteRun.status === 'running') {
      setRemoteRun({ ...remoteRun, cancelling: true })
    }
  }

  async function follow(backend, id) {
    const token = ++followToken
    // Backends own their queueing; polling is enough and needs no streaming channel.
    let failures = 0
    while (token === followToken) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(15000, REMOTE_POLL_MS * 2 ** Math.min(5, failures))))
      if (token !== followToken) return
      const current = remoteRun
      if (current === null || current.id !== id || current.status !== 'running') return
      let state = null
      try {
        state = await backend.poll(id)
        if (token !== followToken) return
        if (failures && remoteRun?.error) setRemoteRun({ ...remoteRun, error: null })
        failures = 0
      } catch (error) {
        if (token !== followToken) return
        if (++failures === 3) setRemoteRun({ ...remoteRun, error: error.message })
        continue
      }
      if (state === null || state.status === 'queued' || state.status === 'running') continue
      if (token !== followToken) return
      setRemoteRun({
        ...current,
        status: state.status,
        error: state.error ?? null,
        images: Array.isArray(state.images) ? state.images.length : 0,
      })
      return
    }
  }

  return {
    start,
    stop,
    subscribe,
    snapshot,
    refreshRuns,
    setBackends,
    updateServices,
    startRemoteRun,
    cancelRemoteRun,
  }
}

/**
 * The panel's shared state, owned outside React.
 *
 * The main slot is keyed: switching to the conversation unmounts this panel. Everything a
 * remount needs (the canvas document, the libraries, the sources, the extension tables) lives
 * here, so a remount renders the same view instead of rebuilding it. Purely transient UI (menus,
 * dialogs, drags, previews) stays in component state.
 */
function createCanvasStore() {
  const values = new Map()
  const listeners = new Set()
  const keyListeners = new Map()
  let version = 0

  return {
    ensure(key, initial) {
      if (values.has(key) !== true) values.set(key, typeof initial === 'function' ? initial() : initial)
      return values.get(key)
    },
    get(key) {
      return values.get(key)
    },
    set(key, next) {
      const current = values.get(key)
      const value = typeof next === 'function' ? next(current) : next
      if (Object.is(value, current)) return
      values.set(key, value)
      version += 1
      const notify = (group) => {
        for (const listener of [...group]) {
          try {
            listener(version)
          } catch {
            // A broken subscriber must not stop the others.
          }
        }
      }
      notify(listeners)
      const forKey = keyListeners.get(key)
      if (forKey !== undefined) notify(forKey)
    },
    /** Watch one key only: a value that changes often does not have to redraw everything. */
    subscribeKey(key, listener) {
      let group = keyListeners.get(key)
      if (group === undefined) {
        group = new Set()
        keyListeners.set(key, group)
      }
      group.add(listener)
      return () => {
        group.delete(listener)
        if (group.size === 0) keyListeners.delete(key)
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    version() {
      return version
    },
  }
}

let canvasStore = null

function getCanvasStore() {
  if (canvasStore === null) canvasStore = createCanvasStore()
  return canvasStore
}

/** One shared value: the panel is a view over it, and a remount reads what is already there. */
function useStored(key, initial) {
  const store = getCanvasStore()
  const [, bump] = React.useReducer((value) => value + 1, 0)
  React.useEffect(() => store.subscribeKey(key, () => bump()), [store, key])
  const setValue = React.useCallback((next) => store.set(key, next), [store, key])
  return [store.ensure(key, initial), setValue]
}

/** An explicitly read-only view is the same key-bound subscription. */
function useStoredValue(key, initial) {
  return useStored(key, initial)
}

/** Writing a value without listening to it: a producer does not need to re-render on every write. */
function useStoredSetter(key) {
  const store = getCanvasStore()
  return React.useCallback((next) => store.set(key, next), [store, key])
}

      /** The miniature itself: ports on both sides, widget bars underneath. */
      function previewRows(def) {
        const fields = Array.isArray(def.inputs) ? def.inputs : []
        const inputs = def.wire ? fields.filter(p => !p.widget) : fields
        const outputs = Array.isArray(def.outputs) ? def.outputs : []
        const rows = []
        const portCount = Math.min(Math.max(inputs.length, outputs.length), 8)
        for (let index = 0; index < portCount; index += 1) {
          const input = inputs[index]
          const output = outputs[index]
          rows.push(h('div', { key: 'port:' + index, style: S.previewRow }, [
            input === undefined ? null : h('span', { key: 'in', style: S.previewPort }, [
              h('span', { key: 'dot', style: { ...S.previewDot, background: typeColor(input.type) } }),
              h('span', { key: 'text', style: S.previewPortText }, input.name),
            ]),
            output === undefined ? null : h('span', { key: 'out', style: S.previewPortOut }, [
              h('span', { key: 'text', style: S.previewPortText }, output.name),
              h('span', { key: 'dot', style: { ...S.previewDot, background: typeColor(output.type) } }),
            ]),
          ]))
        }
        const widgets = fields.filter((input) => input.widget === true).slice(0, 6)
        for (const widget of widgets) {
          rows.push(h('div', { key: 'widget:' + widget.name, style: S.previewWidgetRow }, [
            h('span', { key: 'bar', style: S.previewWidgetBar }),
            h('span', { key: 'text', style: S.previewPortText }, widget.name),
          ]))
        }
        if (rows.length === 0) {
          rows.push(h('div', { key: 'empty', style: S.previewEmpty }, tr('library.noPorts')))
        }
        return rows
      }

/**
 * The hover card of a library node. It reads the preview itself, so moving the pointer across rows
 * redraws the card alone instead of the whole canvas.
 */
// Work in page coordinates, including when the panel is partly off screen.
function nodePreviewBounds(page, viewportWidth, viewportHeight) {
  const left = Math.max(0, -page.left) + 8
  const top = Math.max(0, -page.top) + 8
  const right = Math.min(page.width, viewportWidth - page.left) - 8
  const bottom = Math.min(page.height, viewportHeight - page.top) - 8
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

function nodePreviewPlacement(bounds, row, width, height) {
  const scale = Math.min(1, bounds.width / Math.max(1, width), bounds.height / Math.max(1, height))
  const w = width * scale, h = height * scale
  const right = bounds.left + bounds.width, bottom = bounds.top + bounds.height
  const beside = row.right + 8
  const alternate = row.left - w - 8
  const fitsRight = beside + w <= right
  const fitsLeft = alternate >= bounds.left
  const x = fitsRight ? beside : fitsLeft ? alternate : right - w
  let y = row.top
  if (!fitsRight && !fitsLeft) {
    const above = row.top - 8 - h
    const below = row.bottom + 8
    if (above >= bounds.top) y = above
    else if (below + h <= bottom) y = below
  }
  return {
    left: Math.max(bounds.left, x),
    top: Math.max(bounds.top, Math.min(y, bottom - h)),
    scale,
  }
}

function NodePreviewCard(props) {
  const [preview] = useStoredValue('nodePreview', null)
  const cardRef = React.useRef(null)
  React.useLayoutEffect(() => {
    const card = cardRef.current, anchor = props.anchor.current
    if (!card || !anchor || !preview || props.hidden) return
    const page = card.offsetParent || card.parentElement
    const list = anchor.closest('.nc-menu-scroll')
    function place() {
      if (!anchor.isConnected || !anchor.getClientRects().length) {
        card.style.visibility = 'hidden'
        return
      }
      const rect = page.getBoundingClientRect(), row = anchor.getBoundingClientRect()
      const bounds = nodePreviewBounds(rect, window.innerWidth, window.innerHeight)
      const clip = list?.getBoundingClientRect() ?? rect
      if (!bounds.width || !bounds.height || row.bottom <= clip.top || row.top >= clip.bottom) {
        card.style.visibility = 'hidden'
        return
      }
      card.style.width = Math.min(PREVIEW_W, bounds.width) + 'px'
      // Reserve the header and port rows before limiting a long description.
      const description = card.querySelector('[data-preview-description]')
      if (description) {
        const fixedHeight = card.offsetHeight - description.offsetHeight
        const style = getComputedStyle(description)
        const room = bounds.height - fixedHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
        const lines = Math.max(1, Math.floor(room / parseFloat(style.lineHeight)))
        description.style.webkitLineClamp = String(lines)
      }
      const pos = nodePreviewPlacement(bounds, {
        left: row.left - rect.left, right: row.right - rect.left, top: row.top - rect.top, bottom: row.bottom - rect.top,
      }, card.offsetWidth, card.offsetHeight)
      card.style.left = pos.left + 'px'
      card.style.top = pos.top + 'px'
      card.style.transform = 'scale(' + pos.scale + ')'
      card.style.visibility = 'visible'
    }
    place()
    const observer = new ResizeObserver(place)
    for (const el of [card, page, anchor, list]) if (el) observer.observe(el)
    list?.addEventListener('animationend', place)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      observer.disconnect()
      list?.removeEventListener('animationend', place)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [preview, props.hidden, props.anchor])
  if (preview === null || props?.hidden === true) return null
  return h('div', {
    key: 'node-preview', ref: cardRef,
    style: {
      position: 'absolute',
      visibility: 'hidden',
      boxSizing: 'border-box',
      transformOrigin: 'top left',
      width: PREVIEW_W + 'px',
      zIndex: 26,
      pointerEvents: 'none',
      background: 'var(--dsw-alias-bg-layer-1)',
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: '12px',
      boxShadow: 'var(--nc-shadow)',
      overflow: 'hidden',
    },
  }, [
    h('div', { key: 'head', style: S.previewHead }, preview.def.display_name || preview.def.type),
    preview.def.description ? h('div', { key: 'description', 'data-preview-description': '', style: { fontSize: '11px', lineHeight: 1.4,
      color: 'var(--dsw-alias-label-secondary)', padding: '6px 10px', overflowWrap: 'anywhere',
      display: '-webkit-box', WebkitBoxOrient: 'vertical', overflow: 'hidden' } }, preview.def.description) : null,
    h('div', { key: 'body', style: S.previewBody }, previewRows(preview.def)),
  ])
}

/**
 * The floating run control of the hovered workflow row. It reads the hover itself, so moving the
 * pointer down the list redraws one small button instead of the canvas.
 */
function RunControl(props) {
  const [hover] = useStoredValue('runHover', null)
  if (hover === null || props?.hidden === true || props?.section !== 'workflows') return null
  const running = props.runStateOf(hover.name, hover.home) === 'running'
  const remote = props.isRemote(hover.name)
  const stop = (event) => event.stopPropagation()
  return h('div', {
    key: 'workflow-run',
    style: {
      position: 'absolute',
      left: props.width,
      top: hover.top + 'px',
      height: hover.height + 'px',
      display: 'flex',
      alignItems: 'center',
      paddingLeft: '4px',
      gap: '4px',
      zIndex: 27,
    },
    onPointerEnter: props.onEnter,
    onPointerLeave: props.onLeave,
  }, [
    h('button', {
      key: 'control',
      type: 'button',
      title: running ? tr('workflow.stop') : tr('workflow.run'),
      'aria-label': running ? tr('workflow.stop') : tr('workflow.run'),
      style: S.runButton,
      onPointerDown: stop,
      onClick: (event) => {
        event.stopPropagation()
        props.onControl(hover, remote)
      },
    }, Glyph(running ? 'pause' : 'play', 12)),
  ])
}

/** Search applies only to presentation. Pack IDs and sources never gate a connection. */
function filterPacks(packs, text) {
  const q = text.trim().toLowerCase()
  if (!q) return packs
  const matches = value => typeof value === 'string' && value.toLowerCase().includes(q)
  return packs.flatMap(pack => {
    if ([pack.name, pack.id, ...(pack.sources || [])].some(matches)) return [pack]
    const nodes = pack.nodes.filter(n => [n.display_name, n.type, n.description].some(matches))
    return nodes.length ? [{ ...pack, nodes }] : []
  })
}

/**
 * The workflow list of the band: one row per workflow of the active source, the line that explains
 * an empty list, and the two dashed slots at the bottom. It builds markup only; every action and
 * every value comes from the canvas, which keeps owning the state.
 */
function WorkflowList(props) {
  const {
    activeSource,
    currentWorkflow,
    currentHome,
    pendingSource,
    newWorkflowAsk,
    setNewWorkflowAsk,
    canStartWorkflow,
    importerOf,
    pickWorkflowFile,
    startPendingWorkflow,
    openPendingWorkflow,
    discardPendingWorkflow,
    deleteWorkflow,
    renameWorkflow,
    setDialog,
    setRunHover,
    scheduleRunHide,
    cancelRunHide,
    readingCapsule,
    workflowRunState,
    pageRef,
    openMenu,
    workflows,
    workflowsReady,
    openWorkflow,
    readingOf,
  } = props
      const rows = []
      // The workflow the plus started: it is in the list before it is on disk.
      if (pendingSource !== null && activeSource === pendingSource) {
        rows.push(h('button', {
          key: 'workflow-pending', className: 'nc-library-row',
          type: 'button',
          title: tr('workflow.unnamed'),
          style: currentWorkflow === null
            ? { ...S.nodeRow, ...S.workflowRow, ...S.workflowRowActive }
            : { ...S.nodeRow, ...S.workflowRow },
          onClick: () => openPendingWorkflow(),
          onPointerEnter: (event) => {
            const page = pageRef.current
            if (page === null) return
            const rect = event.currentTarget.getBoundingClientRect()
            const pageRect = page.getBoundingClientRect()
            cancelRunHide()
            setRunHover({
              name: UNNAMED_KEY,
              pending: true,
              top: Math.round(rect.top - pageRect.top),
              height: Math.round(rect.height),
            })
          },
          onPointerLeave: scheduleRunHide,
          onContextMenu: (event) => {
            event.preventDefault()
            event.stopPropagation()
            openMenu(event, [{ glyph: 'trash', danger: true, label: tr('workflow.discard'), run: discardPendingWorkflow }], tr('workflow.unnamed'))
          },
        }, [
          h('span', {
            key: 'dot',
            style: { ...S.workflowDot, background: 'var(--dsw-alias-state-warn-primary)' },
          }),
          h('span', { key: 'text', style: S.nodeName }, tr('workflow.unnamed')),
          h('span', {
            key: 'state',
            style: {
              ...S.workflowState,
              background: 'color-mix(in srgb, var(--dsw-alias-label-tertiary) 18%, var(--dsw-alias-bg-base))',
              color: 'var(--dsw-alias-label-secondary)',
            },
          }, tr('workflow.unsaved')),
        ]))
      }
      for (const item of (activeSource === 'local' ? workflows : [])) {
        const active = item.name === currentWorkflow && currentHome === 'local'
        const state = workflowRunState(item.name)
        rows.push(h('button', {
          key: 'workflow:' + item.name, className: 'nc-library-row',
          type: 'button',
          title: item.name,
          style: active
            ? { ...S.nodeRow, ...S.workflowRow, ...S.workflowRowActive }
            : { ...S.nodeRow, ...S.workflowRow },
          onClick: () => {
            void openWorkflow(item.name)
          },
          onPointerEnter: (event) => {
            const page = pageRef.current
            if (page === null) return
            const rect = event.currentTarget.getBoundingClientRect()
            const pageRect = page.getBoundingClientRect()
            cancelRunHide()
            setRunHover({
              name: item.name,
              home: 'local',
              top: Math.round(rect.top - pageRect.top),
              height: Math.round(rect.height),
            })
          },
          onPointerLeave: scheduleRunHide,
          onContextMenu: (event) => {
            event.preventDefault()
            event.stopPropagation()
            openMenu(event, [
              {
                glyph: 'edit', label: tr('menu.renameWorkflow'),
                run: () => setDialog({ mode: 'rename', origin: item.name, value: item.name, error: null }),
              },
              { separator: true },
              {
                glyph: 'trash', danger: true, label: tr('menu.deleteWorkflow'),
                run: () => setDialog({ mode: 'delete', value: item.name, error: null }),
              },
            ], item.name)
          },
        }, [
          h('span', {
            key: 'dot',
            style: state === 'running'
              ? { ...S.workflowDot, background: 'var(--dsw-alias-state-success-primary)' }
              : state === 'error'
                ? { ...S.workflowDot, background: 'var(--dsw-alias-state-error-primary)' }
                : S.workflowDot,
          }),
          h('span', { key: 'text', style: S.nodeName }, item.name),
          // This row's own run, described where the row is.
          state === 'running' || state === 'error'
            ? h('span', {
                key: 'state',
                style: state === 'running'
                  ? {
                      ...S.workflowState,
                      background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, var(--dsw-alias-bg-base))',
                      color: 'var(--dsw-alias-state-success-primary)',
                    }
                  : {
                      ...S.workflowState,
                      background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, var(--dsw-alias-bg-base))',
                      color: 'var(--dsw-alias-state-error-primary)',
                    },
              }, state === 'running' ? tr('workflow.running') : tr('workflow.failed'))
            : null,
        ]))
      }
      const hintAt = rows.length
      if (activeSource === 'local' && workflowsReady !== true) {
        rows.push(h('div', { key: 'workflow-loading', style: S.libraryHint }, tr('library.loading')))
      } else if (rows.length === 0) {
        const hint = tr('library.workflows.empty')
        rows.push(h('div', { key: 'workflow-empty', style: S.libraryHint }, hint))
      }
      const slotAt = rows.length
      // The bottom of the list: a dashed slot that starts a new workflow. Its plus becomes a
      // confirm/cancel pair, so a stray click never leaves an empty workflow behind.
      if (canStartWorkflow(activeSource) === true) {
        rows.push(h('div', { key: 'workflow-new', style: S.workflowNew }, newWorkflowAsk !== true
          ? h('button', {
              key: 'plus',
              type: 'button',
              title: tr('workflow.new'),
              'aria-label': tr('workflow.new'),
              style: S.workflowNewButton,
              onClick: () => setNewWorkflowAsk(true),
            }, Glyph('plus', 14))
          : [
              h('button', {
                key: 'confirm',
                type: 'button',
                title: tr('workflow.create'),
                'aria-label': tr('workflow.create'),
                style: {
                  ...S.workflowAsk,
                  background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 22%, transparent)',
                  color: 'var(--dsw-alias-state-success-primary)',
                },
                onClick: () => {
                  void startPendingWorkflow()
                },
              }, Glyph('check', 13)),
              h('button', {
                key: 'cancel',
                type: 'button',
                title: tr('dialog.cancel'),
                'aria-label': tr('dialog.cancel'),
                style: {
                  ...S.workflowAsk,
                  background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent)',
                  color: 'var(--dsw-alias-state-error-primary)',
                },
                onClick: () => setNewWorkflowAsk(false),
              }, Glyph('close', 12)),
            ]))
      }
      // Under the plus: the same dashed slot, for a file instead of an empty canvas. It exists only
      // where the source knows what to do with a file, which is what keeps every import the
      // property of the source that owns it.
      if (importerOf(activeSource) !== null) {
        rows.push(h('div', { key: 'workflow-import', style: S.workflowNew }, h('button', {
          key: 'import',
          type: 'button',
          title: tr('workflow.import'),
          'aria-label': tr('workflow.import'),
          style: S.workflowNewButton,
          onClick: () => pickWorkflowFile(activeSource),
        }, Glyph('importWorkflow', 14))))
      }

  return { rows, hintAt, slotAt }
}

/**
 * The module specifiers a program asks for. This is a small tokenizer rather than a regular
 * expression: comments, strings, regex literals and template *text* hide the words import/require,
 * while the expressions inside `${…}` are real code and must still be seen. Anything that
 * cannot be read statically (a dynamic import of a variable, for example) is reported as
 * unresolved, because a pinned copy cannot be trusted to run it.
 */
function sourceModuleSpecifiers(source) {
  const text = String(source ?? '')
  const literals = []
  let skeleton = ''
  let last = ''
  let index = 0
  const modes = ['code']
  const braces = []
  const expressionStarters = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}',
    ';', '+', '-', '*', '%', '^', '~', '<', '>'])
  const wordStarters = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'new',
    'throw', 'else', 'do', 'yield', 'await'])
  const push = (token) => {
    skeleton += token
    last = token
  }
  const literal = (value) => {
    literals.push(value)
    skeleton += '\u0001' + (literals.length - 1) + '\u0001'
    last = '"'
  }
  const regexAllowed = () => expressionStarters.has(last) || wordStarters.has(last)

  while (index < text.length) {
    // Inside a template's text: only `${…}` returns to code, everything else is literal.
    if (modes[modes.length - 1] === 'template') {
      const char = text[index]
      if (char === '\\') {
        index += 2
      } else if (char === '`') {
        index += 1
        modes.pop()
        push('\u0001tpl\u0001')
      } else if (char === '$' && text[index + 1] === '{') {
        index += 2
        modes.push('code')
        braces.push(0)
        push('(')
      } else {
        index += 1
      }
      continue
    }
    const char = text[index]
    if (char === '/' && text[index + 1] === '/') {
      index += 2
      while (index < text.length && text[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    if (char === "'" || char === '"') {
      const quote = char
      let value = ''
      index += 1
      while (index < text.length) {
        const current = text[index]
        if (current === '\\') {
          value += text[index + 1] ?? ''
          index += 2
          continue
        }
        if (current === quote) {
          index += 1
          break
        }
        value += current
        index += 1
      }
      literal(value)
      continue
    }
    if (char === '`') {
      index += 1
      modes.push('template')
      continue
    }
    if (char === '/' && regexAllowed()) {
      let inClass = false
      index += 1
      while (index < text.length) {
        const current = text[index]
        if (current === '\\') {
          index += 2
          continue
        }
        if (current === '[') inClass = true
        else if (current === ']') inClass = false
        else if (current === '/' && inClass !== true) {
          index += 1
          break
        } else if (current === '\n') {
          break
        }
        index += 1
      }
      push('\u0002')
      continue
    }
    if (braces.length > 0) {
      if (char === '{') braces[braces.length - 1] += 1
      else if (char === '}') {
        if (braces[braces.length - 1] === 0) {
          braces.pop()
          modes.pop()
          index += 1
          push(')')
          continue
        }
        braces[braces.length - 1] -= 1
      }
    }
    if (/[A-Za-z_$]/.test(char)) {
      let word = ''
      while (index < text.length && /[A-Za-z0-9_$]/.test(text[index])) {
        word += text[index]
        index += 1
      }
      push(word)
      continue
    }
    if (/\s/.test(char)) {
      index += 1
      push(' ')
      continue
    }
    push(char)
    index += 1
  }

  const fromLiteral = (index) => literals[Number(index)] ?? ''
  const hits = []
  // Static import/export forms need no whitespace: `import{x}from'./x'` and `export*from'./x'`
  // are legal, so the parenthesis-free forms cannot require a space after the keyword. `[^;]*?`
  // also lets a form spread over several lines. `(?![.\w$])` keeps `import.meta` out.
  const patterns = [
    /(?<![.\w$])import\s*\(\s*\u0001(\d+)\u0001\s*\)/g,
    /(?<![.\w$])import\s*\u0001(\d+)\u0001/g,
    /(?<![.\w$])import(?![.\w$])[^;]*?\bfrom\s*\u0001(\d+)\u0001/g,
    /(?<![.\w$])export(?![.\w$])[^;]*?\bfrom\s*\u0001(\d+)\u0001/g,
  ]
  for (const pattern of patterns) {
    for (const match of skeleton.matchAll(pattern)) hits.push({ at: match.index, value: fromLiteral(match[1]) })
  }
  // Report them in the order the source reads, one entry per literal.
  hits.sort((left, right) => left.at - right.at)
  const specifiers = []
  const seen = new Set()
  for (const hit of hits) {
    if (seen.has(hit.at) === true) continue
    seen.add(hit.at)
    specifiers.push(hit.value)
  }
  let unresolved = false
  if (/(?<![.\w$])import\s*\(\s*(?!\u0001)/.test(skeleton) === true) unresolved = true
  // The pinned copy is an ES module loaded from a data: URL: it has no CommonJS `require`, and
  // `createRequire(import.meta.url)` cannot accept a data: URL either. Neither can be verified.
  if (/(?<![.\w$])require\s*\(/.test(skeleton) === true) unresolved = true
  if (/(?<![.\w$])createRequire\s*\(/.test(skeleton) === true) unresolved = true
  // A relative resolve depends on a directory the pinned copy does not have. Property access can
  // also be spelled `import.meta['resolve']`; only a literal `['url']` is known to be harmless,
  // and anything computed (concatenation, template expression) cannot be read at all.
  if (/(?<![.\w$])import\s*\.\s*meta\s*\.\s*resolve\b/.test(skeleton) === true) unresolved = true
  let metaBrackets = 0
  for (const unused of skeleton.matchAll(/(?<![.\w$])import\s*\.\s*meta\s*\[/g)) metaBrackets += 1
  let plainUrlBrackets = 0
  for (const match of skeleton.matchAll(/(?<![.\w$])import\s*\.\s*meta\s*\[\s*\u0001(\d+)\u0001\s*\]/g)) {
    if (fromLiteral(match[1]) === 'url') plainUrlBrackets += 1
  }
  if (metaBrackets > plainUrlBrackets) unresolved = true
  return { specifiers, unresolved }
}

/** The inline program a node may actually run: a pinned copy that imports cannot. */
function usableInlineProgram(node) {
  const source = typeof node.program?.source === 'string' ? node.program.source : ''
  if (source.trim() === '') return ''
  return sourceIsSelfContained(source) === true ? source : ''
}

/**
 * Whether a node program can be pinned into a workflow exactly as it is. A pinned program is
 * imported from a `data:` URL, which has no directory: a relative, absolute or package specifier has
 * nothing to resolve against. `node:` builtins resolve without a directory and are allowed.
 */
function sourceIsSelfContained(source) {
  const { specifiers, unresolved } = sourceModuleSpecifiers(source)
  if (unresolved === true) return false
  return specifiers.every((specifier) => specifier.startsWith('node:'))
}

/**
 * Wait for a cleanup only up to `ms`. The deadline stops the caller from waiting; the cleanup
 * promise itself keeps running, which the caller cannot change from here.
 */
async function withDeadline(work, ms, label) {
  let timer = null
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  const result = await Promise.race([
    Promise.resolve().then(work).then(
      () => 'done',
      (error) => {
        console.warn('[node-canvas] ' + label + ' failed', error)
        return 'failed'
      },
    ),
    deadline,
  ])
  if (timer !== null) clearTimeout(timer)
  if (result === 'timeout') {
    console.warn('[node-canvas] ' + label + ' is still running after ' + ms + 'ms; continuing without waiting for it')
  }
  return result
}

const NOTICE_MS = 2600

/**
 * The floating notice: it changes far more often than the canvas behind it, so it renders alone and
 * owns its own lifetime. The canvas only ever writes the value.
 */
function NoticeBanner(props) {
  const [notice, setNotice] = useStoredValue('notice', null)
  const timerRef = React.useRef(0)
  React.useEffect(() => {
    if (notice === null) return undefined
    if (timerRef.current !== 0) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = 0
      setNotice(null)
    }, NOTICE_MS)
    return () => {
      if (timerRef.current !== 0) {
        clearTimeout(timerRef.current)
        timerRef.current = 0
      }
    }
  }, [notice, setNotice])
  if (props?.hidden === true || notice === null) return null
  return h('div', { key: 'notice', role: 'status', style: S.notice }, notice)
}

let runController = null

/** Created lazily, once per page, so it outlives every panel mount. */
function getRunController() {
  if (runController === null) runController = createRunController()
  return runController
}
// Node shapes a backend produced, cached so a reload does not need the backend running.
// Which source (Local, ComfyUI, …) the libraries are showing.
// A workflow that has no file yet is cached under a name no file can take.
const UNNAMED_KEY = '\u0000untitled'
// The menu column is resizable: its width, and how much of the height it keeps for itself.
const LAYOUT_KEY = 'dsh.node-canvas.layout.v1'
const LAYOUT_DEFAULT_SPLIT = 0.36
// The column opens at a fixed width; dragging the edge overrides it until it is reset.
const MENU_DEFAULT_WIDTH = 320
const MENU_MIN_WIDTH = 180
const MENU_MAX_SPLIT = 0.8
const MENU_MIN_SPLIT = 0.15
// Preview tiles shrink a 4K PNG to a thumbnail before it reaches the DOM: a 2880×4320 image is
// ~50 MB once decoded, and several of those in one node make the whole panel sluggish.
const THUMB_WIDTH = 640
const THUMB_CACHE_LIMIT = 24
const thumbCache = new Map()
    const VIEW_KEY = 'dsh.node-canvas.view.v1'

    const NODE_W = 190
    const NODE_MIN_W = 132
    const NODE_MAX_W = 900
    const HEADER_H = 30
    // 20px rows with 3px padding keep the minimum body height equal to ComfyUI's own floor for
    // the same slot count, so an imported size is not silently grown by our layout.
    const PORT_H = 20
    const PAD_TOP = 0
    const PAD_BOTTOM = 0
    const GRID = 20
    // The grid sheet is drawn this much larger than the canvas on every side, so a pan can move
    // it without its edges entering the viewport and without repainting the pattern per frame.
    const GRID_MARGIN = 2000
    const BORDER = 1
    const ZOOM_MIN = 0.2
    const ZOOM_MAX = 2.5

    // How long the panel takes to slide over the sidebar, in milliseconds.
    const DOOR_MS = 260
    // The canvas starts this far from the window's left edge while the host sidebar is open.
    // Closer than that the canvas already owns the whole window, which counts as fullscreen.
    const WINDOW_FULL_LEFT = 32
    // How long the door waits for the host's sidebar animation before it stops waiting.
    const SIDEBAR_WAIT_MS = 500
    // How long the toolbar menu takes to grow open.
    const BAR_MENU_MS = 180
    // The library band below the menu grows more slowly: at 180ms the movement read as a jump.
    const BAND_MS = 340
    // Width of the hovered node miniature in the library.
    const PREVIEW_W = 196

    // ComfyUI slot types. `*` is the wildcard litegraph writes for an untyped slot.
    const WILDCARD_TYPE = '*'

    const SLOT_COLORS = {
      MODEL: 'var(--dsw-alias-state-success-primary)',
      CLIP: 'var(--dsw-alias-state-warn-primary)',
      CONDITIONING: 'var(--dsw-alias-state-warn-primary)',
      VAE: 'var(--dsw-alias-state-error-primary)',
      IMAGE: 'var(--dsw-alias-brand-primary)',
      LATENT: 'var(--dsw-alias-brand-primary)',
      MASK: 'var(--dsw-alias-state-error-primary)',
      STRING: 'var(--dsw-alias-label-secondary)',
      INT: 'var(--dsw-alias-label-secondary)',
      FLOAT: 'var(--dsw-alias-label-secondary)',
    }

    // Legacy adapter conversions only. Neither the editor nor the renderer uses this palette.
    const COLOR_PRESETS = [
      { id: 'black', labelKey: 'color.black', body: '#000000', header: '#222222', border: '#3a3a3a', text: '#d2d2d2', muted: '#9a9a9a' },
      { id: 'red', labelKey: 'color.red', body: '#553333', header: '#332222', border: '#6a4141', text: '#d8cccc', muted: '#a89494' },
      { id: 'orange', labelKey: 'color.orange', body: '#5e3a1b', header: '#3a2310', border: '#754a25', text: '#dcc9b6', muted: '#ad9380' },
      { id: 'yellow', labelKey: 'color.yellow', body: '#665533', header: '#443322', border: '#7d6a42', text: '#dcd4c0', muted: '#aba189' },
      { id: 'green', labelKey: 'color.green', body: '#335533', header: '#223322', border: '#436443', text: '#c9d8c9', muted: '#94a794' },
      { id: 'cyan', labelKey: 'color.cyan', body: '#335555', header: '#223333', border: '#436464', text: '#c9d8d8', muted: '#94a7a7' },
      { id: 'blue', labelKey: 'color.blue', body: '#333355', header: '#222233', border: '#454570', text: '#c9c9dc', muted: '#9494ab' },
      { id: 'purple', labelKey: 'color.purple', body: '#553355', header: '#332233', border: '#6a436a', text: '#d8c9d8', muted: '#a794a7' },
    ]

    let uidSeed = 0

    function uid(prefix) {
      uidSeed += 1
      return prefix + uidSeed.toString(36) + Math.random().toString(36).slice(2, 6)
    }

    function clamp(value, min, max) {
      return value < min ? min : value > max ? max : value
    }

    function num(value, fallback) {
      return typeof value === 'number' && Number.isFinite(value) ? value : fallback
    }

    function clone(value) {
      return JSON.parse(JSON.stringify(value))
    }

    function typeColor(type) {
      if (typeof type !== 'string') return 'var(--dsw-alias-state-idle-primary)'
      const key = type.trim().toUpperCase()
      return SLOT_COLORS[key] ?? 'var(--dsw-alias-state-idle-primary)'
    }

    function compatible(a, b) {
      return a === b || a === '*' || b === '*' || a === 'any' || b === 'any'
    }

    function presetOf(color) {
      if (typeof color !== 'string') return null
      for (const preset of COLOR_PRESETS) {
        if (preset.id === color) return preset
      }
      return null
    }

    function nodeSkin(overrides) {
      return {
        body: 'var(--dsw-alias-bg-layer-1)',
        header: 'color-mix(in srgb,var(--nc-rise) 72%,var(--nc-panel))',
        border: 'var(--dsw-alias-border-l1)',
        text: 'var(--dsw-alias-label-primary)',
        muted: 'var(--dsw-alias-label-secondary)',
        input: 'var(--dsw-alias-bg-base)',
        ...overrides,
      }
    }

    // Use the installed catalog's owner, never an origin or menu supplied by a workflow.
    function nodeContribution(entry, registrations) {
      if (!entry?.pack.extension) return undefined
      const { pack, def } = entry
      return registrations.find(r => r.extension === pack.extension && r.type === def.localType
        && (pack.id === r.extension ? r.pack === 'main' : pack.id === r.extension + '/' + r.pack))
    }

    function extensionSkin(owner, snapshot) {
      if (!owner?.skin) return null
      try {
        const source = typeof owner.skin === 'function' ? owner.skin(snapshot()) : owner.skin
        if (!source || typeof source !== 'object') return null
        const colors = {}
        for (const key of ['body','header','border','text','muted','input','soft']) {
          const value = source[key]
          if (typeof value === 'string' && CSS.supports('color', value)) colors[key] = value
        }
        return Object.keys(colors).length ? colors : null
      } catch (error) {
        console.warn('Canvas node skin', owner.extension, error)
        return null
      }
    }

    /** Smallest outer height the node can take and still show every port row. */
    function minimumHeight(node) {
      return 2 * BORDER + HEADER_H + rowsHeight(node)
    }

    // View state only. Reordering graph.nodes would also change prompt slot IDs and execution order.
    function nodeStack(doc) {
      const mapped = doc.graph?.extra?.__dshComfy?.nodes
      if (doc.stack && doc.stackSource === mapped) return doc.stack
      doc.stackSource = mapped
      let ids = []
      if (doc.name !== null) {
        try {
          const saved = JSON.parse(localStorage.getItem('dsh.node-canvas.layers.v1.' + doc.key))
          if (Array.isArray(saved)) {
            const byOriginal = new Map(Object.entries(mapped ?? {}).map(([id, record]) => [record.item?.id, id]))
            ids = saved.map(key => typeof key === 'string' ? key : byOriginal.get(key?.original)).filter(id => typeof id === 'string')
          }
        } catch { /* use creation order */ }
      }
      doc.stack = new Map(ids.map((id, i) => [id, i + 1]))
      return doc.stack
    }

    function saveStack(doc) {
      if (doc.name === null || !doc.stack) return
      const meta = doc.graph?.extra?.__dshComfy?.nodes
      const keys = [...doc.stack.keys()].map(id => {
        const original = meta?.[id]?.item?.id
        return original === undefined ? id : { original }
      })
      try { localStorage.setItem('dsh.node-canvas.layers.v1.' + doc.key, JSON.stringify(keys)) }
      catch { /* the in-memory stack still survives panel changes */ }
    }

    function raiseInStack(doc, nodes, ids) {
      if (!ids.size) return false
      const stack = nodeStack(doc)
      const live = new Set(nodes.map(node => node.id))
      const order = [...stack.keys()].filter(id => live.has(id))
      const raised = nodes.filter(node => ids.has(node.id)).map(node => node.id)
      if (!raised.length) return false
      // Stable partition: marquee selection preserves the relative depth of the selected nodes.
      if (raised.length > 1) raised.sort((a, b) => (stack.get(a) ?? 0) - (stack.get(b) ?? 0))
      const next = order.filter(id => !ids.has(id)).concat(raised)
      if (next.length === stack.size && next.every((id, i) => stack.get(id) === i + 1)) return false
      doc.stack = new Map(next.map((id, i) => [id, i + 1]))
      saveStack(doc)
      return true
    }

    function nodeHeight(node) {
      // a stored height can add empty body below the ports, matching ComfyUI's `size`
      return Math.max(minimumHeight(node), num(node.h, 0))
    }

    function rowsHeight(node) {
      // a port-less node still reserves one row, which is where its hint sits
      return Math.max(node.inputs.length, node.outputs.length, 1) * PORT_H + PAD_TOP + PAD_BOTTOM
    }

    function linkPath(from, to) {
      if (from.owner && from.owner === to.owner && from.side !== to.side) {
        const left = from.side === 'in' ? from : to
        const right = left === from ? to : from
        const top = left.top - 22
        return 'M ' + left.x + ' ' + left.y + ' h -8 q -16 0 -16 -16 V ' + (top + 16)
          + ' q 0 -16 16 -16 H ' + (right.x + 8) + ' q 16 0 16 16 V ' + (right.y - 16) + ' q 0 16 -16 16 h -8'
      }
      const dx = clamp(Math.abs(to.x - from.x) * 0.5, 26, 180)
      return `M ${from.x} ${from.y} C ${from.x + (from.side === 'in' ? -dx : dx)} ${from.y}, ${to.x + (to.side === 'out' ? dx : -dx)} ${to.y}, ${to.x} ${to.y}`
    }

    /**
     * The view that puts a graph in the middle of an area: the whole graph, shrunk when it does not
     * fit and never enlarged, so a workflow is met at its own scale. A degenerate area has no
     * centre, so nothing is returned.
     */
    function fitViewOf(graph, area) {
      const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
      const width = num(area?.w, 0)
      const height = num(area?.h, 0)
      if (width <= 0 || height <= 0) return null
      const bounds = boundsOf(nodes)
      const pad = 64
      const graphWidth = Math.max(1, bounds.maxX - bounds.minX)
      const graphHeight = Math.max(1, bounds.maxY - bounds.minY)
      const fit = Math.min((width - pad * 2) / graphWidth, (height - pad * 2) / graphHeight)
      const k = clamp(fit, ZOOM_MIN, 1)
      return {
        k,
        x: (width - graphWidth * k) / 2 - bounds.minX * k,
        y: (height - graphHeight * k) / 2 - bounds.minY * k,
      }
    }

    function boundsOf(nodes) {
      if (nodes.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 }
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const node of nodes) {
        minX = Math.min(minX, node.x)
        minY = Math.min(minY, node.y)
        maxX = Math.max(maxX, node.x + node.w)
        maxY = Math.max(maxY, node.y + nodeHeight(node))
      }
      return { minX, minY, maxX, maxY }
    }

    /**
     * The part of a large graph worth putting in the DOM. One viewport of overscan keeps normal
     * panning and zooming from popping nodes in at the edge; links whose own bounds cross the
     * region stay even when both endpoint nodes are outside it.
     */
    const CULL_THRESHOLD = 160

    function visibleGraph(graph, view, area) {
      const byId = new Map(graph.nodes.map((node) => [node.id, node]))
      const width = num(area?.w, 0)
      const height = num(area?.h, 0)
      const zoom = clamp(num(view?.k, 1), ZOOM_MIN, ZOOM_MAX)
      if (width <= 0 || height <= 0 || graph.nodes.length < CULL_THRESHOLD) {
        return { nodes: graph.nodes, links: graph.links, byId }
      }
      const viewWidth = width / zoom
      const viewHeight = height / zoom
      const left = -num(view?.x, 0) / zoom - viewWidth
      const top = -num(view?.y, 0) / zoom - viewHeight
      const right = (-num(view?.x, 0) + width) / zoom + viewWidth
      const bottom = (-num(view?.y, 0) + height) / zoom + viewHeight
      const nodes = graph.nodes.filter((node) => node.x + node.w >= left
        && node.x <= right
        && node.y + nodeHeight(node) >= top
        && node.y <= bottom)
      const visibleIds = new Set(nodes.map((node) => node.id))
      const links = graph.links.filter((link) => {
        if (visibleIds.has(link.from[0]) || visibleIds.has(link.to[0])) return true
        const from = byId.get(link.from[0])
        const to = byId.get(link.to[0])
        if (from === undefined || to === undefined) return false
        const minX = Math.min(from.x, to.x)
        const minY = Math.min(from.y, to.y)
        const maxX = Math.max(from.x + from.w, to.x + to.w)
        const maxY = Math.max(from.y + nodeHeight(from), to.y + nodeHeight(to))
        return maxX >= left && minX <= right && maxY >= top && minY <= bottom
      })
      return { nodes, links, byId }
    }

    // The last `/packs` payload: a workflow is hydrated from the installed packs, not from its
    // own file. A graph loaded before the packs arrive is re-hydrated as soon as they do.
    let packsCache = []

    /**
     * Where a node came from, as the one thing a node records about itself: `<scope>:<pack>`,
     * e.g. `local:comfyui-sdcpp` or `remote:comfyui:core`. The scope is part of the value, so a
     * node can be told apart without the library that produced it being loaded at all.
     */
    const ORIGIN_LOCAL = 'local'
    const ORIGIN_REMOTE = 'remote'

    function originOfPack(pack) {
      if (pack === null || typeof pack !== 'object') return undefined
      const id = typeof pack.id === 'string' && pack.id !== '' ? pack.id : ''
      const remote = typeof pack.remote === 'string' && pack.remote !== '' ? pack.remote : ''
      if (remote !== '') return ORIGIN_REMOTE + ':' + (id === '' ? remote : id)
      return id === '' ? ORIGIN_LOCAL : ORIGIN_LOCAL + ':' + id
    }

    /** `local` | `remote` | null, read straight off the value a node carries. */
    function originKind(origin) {
      if (typeof origin !== 'string' || origin === '') return null
      if (origin === ORIGIN_LOCAL || origin.startsWith(ORIGIN_LOCAL + ':')) return ORIGIN_LOCAL
      if (origin === ORIGIN_REMOTE || origin.startsWith(ORIGIN_REMOTE + ':')) return ORIGIN_REMOTE
      return null
    }

    function packIdOfOrigin(origin) {
      const at = typeof origin === 'string' ? origin.indexOf(':') : -1
      return at < 0 ? '' : origin.slice(at + 1)
    }

    /**
     * Definitions by origin: `Map<origin, Map<type, { def, pack }>>`. The only place a node's
     * definition is looked up, so a type that two libraries both declare can never be confused
     * again: a node asks the pack that produced it.
     */
    function librariesOf(packs) {
      const libraries = new Map()
      for (const pack of Array.isArray(packs) ? packs : []) {
        const origin = originOfPack(pack)
        if (origin === undefined) continue
        let types = libraries.get(origin)
        if (types === undefined) {
          types = new Map()
          libraries.set(origin, types)
        }
        for (const def of Array.isArray(pack.nodes) ? pack.nodes : []) {
          if (typeof def.type !== 'string' || def.type === '') continue
          if (types.has(def.type)) continue
          types.set(def.type, { def, pack })
        }
      }
      return libraries
    }

    function defOfNode(node, libraries) {
      if (node === null || typeof node !== 'object') return undefined
      const type = String(node.type ?? '').trim()
      const entry = libraries.get(node.origin)?.get(type)
      if (entry) return entry
      // Wire types are globally unique, including when a layout has stale origin metadata.
      for (const types of libraries.values()) {
        const candidate = types.get(type)
        if (candidate?.def.wire) return candidate
      }
    }

    /**
     * The widget names a type declares, for a caller that only knows the type — an import adapter
     * reading a file whose nodes have no origin yet. When several libraries declare the same type
     * the local one wins, then the first origin by name, so the answer is deterministic.
     */
    function widgetNamesForType(type, libraries) {
      const name = typeof type === 'string' ? type.trim() : ''
      if (name === '') return []
      const origins = originsOfType(name, libraries)
      if (origins.length === 0) return []
      const origin = origins.find((item) => originKind(item) === ORIGIN_LOCAL) ?? origins[0]
      const types = libraries.get(origin)
      const entry = types === undefined ? undefined : types.get(name)
      if (entry === undefined) return []
      return (Array.isArray(entry.def.inputs) ? entry.def.inputs : [])
        .filter((spec) => spec !== null && typeof spec === 'object' && spec.widget === true)
        .map((spec) => spec.name)
    }

    /** Every origin that declares a type; only used to stamp files written before the field. */
    function originsOfType(type, libraries) {
      const found = []
      for (const [origin, types] of libraries) {
        if (types.has(type)) found.push(origin)
      }
      return found.sort()
    }

    /** The origins a graph is made of, as counts: the raw fact, without a verdict. */
    function countsOfGraph(graph) {
      const counts = { local: 0, remote: 0, undecided: 0 }
      for (const node of Array.isArray(graph?.nodes) ? graph.nodes : []) {
        const kind = originKind(node.origin)
        if (kind === 'local') counts.local += 1
        else if (kind === 'remote') counts.remote += 1
        else counts.undecided += 1
      }
      return counts
    }

    /**
     * 逻辑归属: what a graph is made of, decided from counts alone so a library can report a
     * document's state without loading it. Nothing is inferred: a node says where it came from. An
     * unstamped node leaves the reading undecided rather than inventing one.
     */
    function kindOfCounts(counts) {
      const local = counts?.local === undefined ? 0 : counts.local
      const remote = counts?.remote === undefined ? 0 : counts.remote
      const undecided = counts?.undecided === undefined ? 0 : counts.undecided
      if (local + remote + undecided === 0) return null
      if (undecided > 0) return null
      if (local > 0 && remote > 0) return 'mixed'
      return local > 0 ? 'local' : 'remote'
    }

    function canvasKind(graph) {
      return kindOfCounts(countsOfGraph(graph))
    }

    /**
     * The origin a node from an older file should get: the library that declares its type. A
     * document bound to a backend prefers that side's declaration, a local one prefers the local
     * library. This runs once per node and never again; afterwards the node answers for itself.
     */
    function stampOrigin(node, graph, libraries) {
      const type = String(node === null || node === undefined || node.type === undefined ? '' : node.type).trim()
      const origins = originsOfType(type, libraries)
      if (origins.length === 0) return undefined
      const mapped = typeof graph?.extra?.comfyuiSource === 'string' && graph.extra.comfyuiSource !== ''
      const wanted = mapped ? ORIGIN_REMOTE : ORIGIN_LOCAL
      return origins.find((origin) => originKind(origin) === wanted) ?? origins[0]
    }

    /** A port id derived from its name, so links survive pack updates and round trips. */
    function portIdFor(kind, name, previous = []) {
      const base = (kind === 'in' ? 'i:' : 'o:') + name
      let id = base
      for (let i = 2; previous.some((port) => port.id === id); i++) id = base + '#' + i
      return id
    }

    function specFromDef(spec, modelsRoot) {
      return {
        name: spec.name,
        type: spec.type,
        // The definition's initial value: hydrateNode starts a new control from it. Dropping it
        // here left every new node's widget empty, even though the pack declared a default.
        ...(spec.default === undefined ? {} : { default: spec.default }),
        ...(Array.isArray(spec.options) ? { options: spec.options.slice() } : {}),
        ...(typeof spec.step === 'number' ? { step: spec.step } : {}),
        ...(typeof spec.min === 'number' ? { min: spec.min } : {}),
        ...(typeof spec.max === 'number' ? { max: spec.max } : {}),
        ...(typeof spec.precision === 'number' ? { precision: spec.precision } : {}),
        ...(spec.multiline === true ? { multiline: true } : {}),
        ...(spec.hidden === true ? { hidden: true } : {}),
        ...(typeof spec.folder === 'string' ? { folder: spec.folder } : {}),
        ...(modelsRoot === '' ? {} : { modelsRoot }),
      }
    }

    /** Rebuild the control schema a pinned node carries, refusing values a file cannot draw. */
    function normalizeWidgetSpecs(raw) {
      const specs = []
      const seen = new Set()
      for (const item of Array.isArray(raw) ? raw : []) {
        if (item === null || typeof item !== 'object') continue
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        if (name === '' || seen.has(name)) continue
        seen.add(name)
        const spec = {
          name,
          type: typeof item.type === 'string' && item.type.trim() !== '' ? item.type.trim() : WILDCARD_TYPE,
        }
        if (item.default !== undefined) spec.default = json(item.default)
        if (Array.isArray(item.options)) spec.options = item.options.map((value) => String(value))
        for (const key of ['step', 'min', 'max', 'precision']) {
          if (typeof item[key] === 'number' && Number.isFinite(item[key])) spec[key] = item[key]
        }
        for (const key of ['multiline', 'hidden']) {
          if (item[key] === true) spec[key] = true
        }
        for (const key of ['folder', 'modelsRoot']) {
          if (typeof item[key] === 'string' && item[key] !== '') spec[key] = item[key]
        }
        spec.index = specs.length
        specs.push(spec)
      }
      return specs
    }

    function previewFromDef(def, pack) {
      const spec = def?.preview
      if (spec === null || spec === undefined || typeof spec !== 'object') return null
      const root = typeof pack?.outputRoot === 'string' ? pack.outputRoot : ''
      if (root === '') return null
      return {
        type: typeof spec.type === 'string' ? spec.type : 'image',
        root,
        prefixFrom: typeof spec.prefixFrom === 'string' ? spec.prefixFrom : '',
      }
    }

    /** Widget values by name; the file only ever stores this form. */
    function widgetStoreOf(node) {
      if (node.widgetStore !== null && typeof node.widgetStore === 'object') return node.widgetStore
      const store = {}
      const specs = Array.isArray(node.widgetSpecs) ? node.widgetSpecs : []
      if (Array.isArray(node.widgets)) {
        node.widgets.forEach((value, index) => {
          const name = specs[index]?.name
          if (typeof name === 'string' && name !== '') store[name] = value
        })
      }
      return store
    }

    /**
     * Fill one node from its pack definition. Widget values are matched by name, so a pack that
     * adds, removes or reorders widgets never silently shifts a stored value onto another control.
     */
    /**
     * The control values a node starts from: values already in the file win, and a control without
     * one takes its definition's default. Defaults are written into the store too, so a saved
     * workflow keeps the value it started with even if the pack later changes its default.
     */
    function valuesFor(store, specs) {
      const next = { ...store }
      // An import that could not resolve control names stored its values positionally as
      // widget_0, widget_1, …. Once the definition is known they are mapped onto its widgets, so
      // a file saved by that import opens with its values instead of empty controls.
      for (const key of Object.keys(next)) {
        const match = /^widget_(\d+)$/.exec(key)
        if (match === null) continue
        const spec = specs[Number(match[1])]
        if (spec === undefined) continue
        if (Object.prototype.hasOwnProperty.call(next, spec.name) !== true) next[spec.name] = next[key]
        delete next[key]
      }
      for (const spec of specs) {
        if (Object.prototype.hasOwnProperty.call(next, spec.name) !== true && spec.default !== undefined) {
          next[spec.name] = spec.default
        }
      }
      return {
        store: next,
        widgets: specs.map((spec) => (Object.prototype.hasOwnProperty.call(next, spec.name)
          ? next[spec.name]
          : null)),
      }
    }

    function hydrateNode(node, definitionOf) {
      const store = widgetStoreOf(node)
      const entry = definitionOf(node)
      const rawProgram = typeof node.program?.source === 'string' ? node.program.source : ''
      // An inline program that cannot run from a data: URL is not a usable pin, however it got
      // into the file (an older build, a hand edit). Ignoring it here is what makes the node fall
      // back to its pack, or read as unrunnable when the pack is gone.
      const programSource = usableInlineProgram(node)
      const inlineRejected = rawProgram.trim() !== '' && programSource === ''
      // A pinned node carries both the program and the control schema. Using a newer pack schema
      // with an older program turns a harmless pack update into a mysterious runtime failure.
      const hasStoredSpecs = Object.prototype.hasOwnProperty.call(node, 'widgetSpecs')
      const storedSpecs = node.pinned === true && hasStoredSpecs ? normalizeWidgetSpecs(node.widgetSpecs) : null
      if (entry === undefined) {
        if (inlineRejected === true) {
          // Keep the shape the file describes, drop code that could never run, and say so with
          // `missing` instead of letting it fail mysteriously inside a data: URL.
          const specs = storedSpecs ?? []
          const values = valuesFor(store, specs)
          const dropped = {
            ...node,
            pinned: false,
            widgetStore: values.store,
            missing: node.type !== '',
            widgets: values.widgets,
            widgetSpecs: specs,
            widgetInputs: specs.map((spec) => spec.name),
            preview: null,
          }
          delete dropped.program
          return dropped
        }
        if (programSource !== '') {
          const specs = storedSpecs ?? []
          const values = valuesFor(store, specs)
          return {
            ...node,
            program: { source: programSource },
            pinned: storedSpecs !== null,
            widgetStore: values.store,
            missing: storedSpecs === null && node.type !== '',
            widgets: values.widgets,
            widgetSpecs: specs,
            widgetInputs: specs.map((spec) => spec.name),
            preview: null,
          }
        }
        // Unknown type: keep the stored ports so the wiring still renders, and mark the node.
        return {
          ...node,
          widgetStore: store,
          missing: node.type !== '',
          widgets: [],
          widgetSpecs: [],
          widgetInputs: [],
          preview: null,
        }
      }
      const modelsRoot = typeof entry.pack?.modelsRoot === 'string' ? entry.pack.modelsRoot : ''
      const definitionSpecs = []
      const inputs = []
      const outputs = []
      // A node pack can change which column displays an endpoint without disconnecting it.
      const existing = entry.def.wire ? new Map([...(node.inputs ?? []), ...(node.outputs ?? [])].map(p => [p.name, p.id])) : null
      const idFor = (side, name, list) => existing?.get(name) ?? portIdFor(side, name, list)
      for (const spec of Array.isArray(entry.def.inputs) ? entry.def.inputs : []) {
        const type = typeof spec.type === 'string' && spec.type !== '' ? spec.type : WILDCARD_TYPE
        if (!entry.def.wire || !spec.widget) inputs.push({ id: idFor('in', spec.name, inputs), name: spec.name, type })
        if (spec.widget === true) {
          definitionSpecs.push({ ...specFromDef(spec, modelsRoot), index: definitionSpecs.length })
        }
      }
      for (const spec of Array.isArray(entry.def.outputs) ? entry.def.outputs : []) {
        outputs.push({
          id: idFor('out', spec.name, outputs),
          name: spec.name,
          type: typeof spec.type === 'string' && spec.type !== '' ? spec.type : WILDCARD_TYPE,
        })
      }
      const definitionProgram = typeof entry.def.program?.source === 'string'
        && entry.def.program.source.trim() !== ''
        ? entry.def.program.source
        : ''
      const pinned = storedSpecs !== null && programSource !== ''
      // A rejected inline copy also disqualifies its schema and ports: they belong to that copy.
      const specs = pinned ? storedSpecs : definitionSpecs
      const useStoredPorts = pinned
        && Array.isArray(node.inputs)
        && Array.isArray(node.outputs)
      const nextInputs = useStoredPorts ? node.inputs : inputs
      const nextOutputs = useStoredPorts ? node.outputs : outputs
      const values = valuesFor(store, specs)
      // An inline program is already part of the file and stays as it is; a program taken from the
      // pack is only pinned when the copy can run on its own.
      const program = programSource !== ''
        ? programSource
        : (sourceIsSelfContained(definitionProgram) ? definitionProgram : '')
      const concurrency = node.concurrency === 'exclusive' || node.concurrency === 'shared'
        ? node.concurrency
        : entry.def.concurrency
      const resource = typeof node.resource === 'string' && node.resource !== ''
        ? node.resource
        : entry.def.resource
      const hydrated = {
        ...node,
        missing: false, wire: entry.def.wire === true,
        widgetStore: values.store,
        widgets: values.widgets,
        widgetSpecs: specs,
        widgetInputs: specs.map((spec) => spec.name),
        inputs: nextInputs,
        outputs: nextOutputs,
        ...(concurrency === 'exclusive' || concurrency === 'shared' ? { concurrency } : {}),
        ...(typeof resource === 'string' && resource !== '' ? { resource } : {}),
        preview: previewFromDef(entry.def, entry.pack) ?? undefined,
      }
      if (program === '') {
        // The file's own copy was rejected and the definition has nothing runnable to offer.
        delete hydrated.program
        delete hydrated.pinned
      } else {
        hydrated.program = { source: program }
        hydrated.pinned = true
      }
      return hydrated
    }

    /**
     * The links a refreshed node keeps: one that points at a port the new definition no longer has
     * cannot survive, and the count says how many were removed.
     */
    function linksAfterRefresh(links, nodeId, inputs, outputs, previous) {
      const before = new Map([...(previous?.inputs ?? []), ...(previous?.outputs ?? [])].map(p => [p.id, p.type]))
      const after = new Map([...inputs, ...outputs].map(p => [p.id, p.type]))
      const kept = links.filter(link => [link.from, link.to].every(([id, port]) =>
        id !== nodeId || (after.has(port) && (!before.has(port) || after.get(port) === before.get(port)))))
      return { links: kept, dropped: links.length - kept.length }
    }

    /**
     * Rebuild a node from its current pack definition. This is deliberately a full hydrate of a
     * candidate that carries no pinned schema and no stored ports: ports, control schema and
     * widget order all come from the same version of the definition. Values kept in the widget
     * store travel by name, while geometry, id, mode and the title the user sees are preserved.
     */
    function refreshNodeDefinition(node, entry) {
      const candidate = { ...node }
      for (const key of ['program', 'pinned', 'widgetSpecs', 'widgets', 'widgetInputs',
        'inputs', 'outputs', 'missing', 'preview', 'concurrency', 'resource']) {
        delete candidate[key]
      }
      return hydrateNode(candidate, () => entry)
    }

    // Pinned copies that could not run and were dropped while a file was opened. The panel reads
    // this once after the graph is in place and says so; loaders live in many places.
    let pendingPinnedAudit = 0

    function hydrateGraph(graph, definitionOf) {
      let rejected = 0
      for (const node of graph.nodes) {
        if (typeof node.program?.source === 'string' && node.program.source.trim() !== ''
          && sourceIsSelfContained(node.program.source) !== true) {
          rejected += 1
        }
      }
      if (rejected > 0) pendingPinnedAudit += rejected
      return { ...graph, nodes: graph.nodes.map((node) => hydrateNode(node, definitionOf)) }
    }

    /** The document a library stores: this library's copy of the graph, inside a v4 envelope. */
    function documentOf(name, graph, home) {
      return { format: 'node-canvas-workflow', version: 4, name, home, graph: serializeGraph(graph) }
    }

    /** What goes into a workflow file: the graph itself, never a copy of the node definitions. */
    function serializeGraph(graph) {
      return {
        nodes: graph.nodes.map((node) => ({
          id: node.id,
          x: node.x,
          y: node.y,
          w: node.w,
          h: node.h,
          title: node.title,
          type: node.type,
          // Who produced the node. Written once, when it was created; never inferred again.
          ...(typeof node.origin === 'string' && node.origin !== '' ? { origin: node.origin } : {}),
          mode: node.mode,
          ...(node.color === null || node.color === undefined ? {} : { color: node.color }),
          widgets: widgetStoreOf(node),
          // An explicit inline program is the one thing a workflow may pin, so it is kept.
          ...(typeof node.program?.source === 'string' && node.program.source !== ''
            ? { program: { source: node.program.source } }
            : {}),
          // A pinned node keeps the schema it was built with. Without this, upgrading a pack can
          // pair old code with new controls even though the program itself survived.
          ...(node.pinned === true
            && typeof node.program?.source === 'string'
            && node.program.source !== ''
            ? { pinned: true, widgetSpecs: normalizeWidgetSpecs(node.widgetSpecs) }
            : {}),
          ...(node.concurrency === 'exclusive' || node.concurrency === 'shared'
            ? { concurrency: node.concurrency }
            : {}),
          ...(typeof node.resource === 'string' && node.resource !== ''
            ? { resource: node.resource }
            : {}),
          // Ports stay so the graph still draws when a pack is not installed.
          inputs: (node.inputs ?? []).map((port) => ({ id: port.id, name: port.name, type: port.type })),
          outputs: (node.outputs ?? []).map((port) => ({ id: port.id, name: port.name, type: port.type })),
        })),
        links: graph.links.map((link) => ({ id: link.id, from: link.from, to: link.to })),
        groups: graph.groups ?? [],
        extra: graph.extra ?? {},
        config: graph.config ?? {},
      }
    }

    function normalizePorts(raw, prefix, kind) {
      const ports = []
      const seen = new Set()
      for (const item of Array.isArray(raw) ? raw : []) {
        if (item === null || typeof item !== 'object') continue
        const id = typeof item.id === 'string' && item.id !== '' ? item.id : uid(prefix)
        if (seen.has(id)) continue
        seen.add(id)
        ports.push({
          id,
          name: typeof item.name === 'string' && item.name !== '' ? item.name : kind + ' ' + (ports.length + 1),
          type: typeof item.type === 'string' && item.type.trim() !== '' ? item.type.trim() : WILDCARD_TYPE,
        })
      }
      return ports
    }

    function normalizeGraph(raw) {
      if (raw === null || typeof raw !== 'object') return { nodes: [], links: [] }
      const nodes = []
      const nodeIds = new Set()
      // Old files carry random port ids; the port id is now derived from its name, so a link
      // written today still finds its port after a pack update or a round trip.
      const portRemap = new Map()
      for (const item of Array.isArray(raw.nodes) ? raw.nodes : []) {
        if (item === null || typeof item !== 'object') continue
        const id = typeof item.id === 'string' && item.id !== '' ? item.id : uid('n')
        if (nodeIds.has(id)) continue
        nodeIds.add(id)
        const inputs = normalizePorts(item.inputs, 'i', 'in')
        const outputs = normalizePorts(item.outputs, 'o', 'out')
        const inputIds = new Map()
        const outputIds = new Map()
        for (const port of inputs) {
          const nextId = portIdFor('in', port.name, inputs.slice(0, inputs.indexOf(port)))
          inputIds.set(port.id, nextId)
          port.id = nextId
        }
        for (const port of outputs) {
          const nextId = portIdFor('out', port.name, outputs.slice(0, outputs.indexOf(port)))
          outputIds.set(port.id, nextId)
          port.id = nextId
        }
        portRemap.set(id, { inputs: inputIds, outputs: outputIds })
        const floor = 2 * BORDER + HEADER_H
          + Math.max(inputs.length, outputs.length, 1) * PORT_H + PAD_TOP + PAD_BOTTOM
        // Widget values are stored by name; the schema itself comes from the packs.
        const store = {}
        if (item.widgets !== null && typeof item.widgets === 'object' && Array.isArray(item.widgets) !== true) {
          for (const [name, value] of Object.entries(item.widgets)) store[name] = value
        }
        const programSource = item.program !== null && typeof item.program === 'object'
          && typeof item.program.source === 'string' && item.program.source.trim() !== ''
          ? item.program.source
          : ''
        const pinned = item.pinned === true && programSource !== '' && Array.isArray(item.widgetSpecs)
        const storedSpecs = pinned ? normalizeWidgetSpecs(item.widgetSpecs) : []
        nodes.push({
          id,
          x: num(item.x, 0),
          y: num(item.y, 0),
          w: clamp(num(item.w, NODE_W), NODE_MIN_W, NODE_MAX_W),
          // `h` is the whole outer height; 0 means "just tall enough for the ports"
          h: Math.max(floor, num(item.h, 0)),
          title: typeof item.title === 'string' ? item.title : '',
          type: typeof item.type === 'string' ? item.type : '',
          // A node's own account of where it came from; absent only in files that predate it.
          ...(typeof item.origin === 'string' && item.origin !== '' ? { origin: item.origin } : {}),
          mode: num(item.mode, 0),
          widgetStore: store,
          // Values and a possible pinned schema; the current pack fills an unpinned node.
          widgets: null,
          widgetInputs: [],
          widgetSpecs: storedSpecs,
          // An explicit inline program is the one thing a file may pin.
          ...(programSource !== ''
            ? { program: { source: programSource } }
            : {}),
          ...(pinned ? { pinned: true } : {}),
          ...(item.concurrency === 'exclusive' || item.concurrency === 'shared'
            ? { concurrency: item.concurrency }
            : {}),
          ...(typeof item.resource === 'string' && item.resource !== ''
            ? { resource: item.resource }
            : {}),
          // Preserve old layout metadata for round trips without applying it to the card.
          ...(typeof item.color === 'string' ? { color: item.color } : {}),
          inputs,
          outputs,
        })
      }

      const byId = new Map(nodes.map((node) => [node.id, node]))
      const links = []
      const linkIds = new Set()
      for (const item of Array.isArray(raw.links) ? raw.links : []) {
        if (item === null || typeof item !== 'object') continue
        const from = item.from
        const to = item.to
        if (!Array.isArray(from) || !Array.isArray(to) || from.length < 2 || to.length < 2) continue
        const fromNode = byId.get(from[0])
        const toNode = byId.get(to[0])
        if (fromNode === undefined || toNode === undefined) continue
        const remapFrom = portRemap.get(fromNode.id)
        const remapTo = portRemap.get(toNode.id)
        const fromPort = remapFrom.outputs.get(from[1]) ?? remapFrom.inputs.get(from[1])
        const toPort = remapTo.inputs.get(to[1]) ?? remapTo.outputs.get(to[1])
        if (!fromPort || !toPort) continue
        let id = typeof item.id === 'string' && item.id !== '' ? item.id : uid('l')
        if (linkIds.has(id)) id = uid('l')
        linkIds.add(id)
        links.push({ id, from: [from[0], fromPort], to: [to[0], toPort] })
      }
      const graph = {
        nodes,
        links,
        // Canvas state ComfyUI keeps beside the graph; carried through untouched.
        groups: Array.isArray(raw.groups) ? raw.groups : [],
        extra: raw.extra !== null && typeof raw.extra === 'object' && Array.isArray(raw.extra) !== true
          ? raw.extra
          : {},
        config: raw.config !== null && typeof raw.config === 'object' && Array.isArray(raw.config) !== true
          ? raw.config
          : {},
      }
      // Definitions come from the packs; when they are known the nodes are filled in right away.
      // A node written before ORIGIN existed is stamped here, once, from the library that
      // declares its type; from then on the node carries its own answer.
      const libraries = librariesOf(packsCache)
      if (libraries.size === 0) return graph
      const stamped = graph.nodes.map((node) => {
        if (typeof node.origin === 'string' && node.origin !== '') return node
        const origin = stampOrigin(node, graph, libraries)
        return origin === undefined ? node : { ...node, origin }
      })
      return hydrateGraph({ ...graph, nodes: stamped }, (node) => defOfNode(node, libraries))
    }

    function loadGraph() {
      return { nodes: [], links: [] }
    }

    /** The library name this canvas was last saved under, so "save" keeps overwriting it. */
    function loadStoredWorkflow() {
      return null
    }

    /** The saved copy this canvas was last aligned with: `{ name, json }`. */
    function loadBaseline() {
      try {
        const raw = localStorage.getItem(BASELINE_KEY)
        if (raw === null) return null
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object'
          && typeof parsed.name === 'string' && typeof parsed.json === 'string'
          ? parsed
          : null
      } catch {
        return null
      }
    }

    function storeBaseline(value) {
      try {
        localStorage.setItem(BASELINE_KEY, JSON.stringify(value))
      } catch {
        // A full storage only costs the dirty flag across reloads.
      }
    }

    function clearBaseline() {
      try {
        localStorage.removeItem(BASELINE_KEY)
      } catch {
        // Nothing to do: the in-memory state already marks the canvas as a draft.
      }
    }

    /** What a save would write, with sorted keys: stable across hydration and reloads. */
    function graphSignature(graph) {
      return stableJson(serializeGraph(graph))
    }

    /**
     * The draft is read on entry but applied only after the packs are available: a draft written
     * in an older shape cannot be told apart from a good one before then, and resurrecting it
     * would show a graph whose controls read as empty.
     */
    function draftKey(doc) { return STORE_KEY + '.document.' + doc.key }

    function checkpointDraft(doc, graph) {
      if (!graph || !doc) return
      const key = draftKey(doc)
      try {
        if (doc.removed || (doc.name === null && !graph.nodes.length) || doc.saved?.json === graphSignature(graph)) {
          localStorage.removeItem(key)
          if (localStorage.getItem(STORE_KEY) === key) localStorage.removeItem(STORE_KEY)
          return
        }
        localStorage.setItem(key, JSON.stringify({ ...serializeGraph(graph), v: 3,
          workflow: doc.name, home: doc.home, revision: doc.revision, pending: doc.name ? null : doc.home }))
        localStorage.setItem(STORE_KEY, key)
      } catch (error) { throw new Error(tr('notice.draftFull')) }
    }

    function readDraft(doc) {
      try {
        const location = doc ? draftKey(doc) : localStorage.getItem(STORE_KEY)
        const raw = location?.startsWith(STORE_KEY + '.document.') ? localStorage.getItem(location) : location
        if (raw === null) return null
        const parsed = JSON.parse(raw)
        const graph = normalizeGraph(parsed)
        if (!graph.nodes.length && !parsed.workflow) return null
        const saved = loadBaseline()
        // A draft that still equals its saved copy has nothing worth restoring.
        if (parsed.v !== 3 && saved !== null && saved.name === parsed.workflow && saved.home === parsed.home
          && saved.json === graphSignature(graph)) return null
        return {
          graph,
          revision: parsed.revision,
          workflow: typeof parsed.workflow === 'string' ? parsed.workflow : null,
          pending: typeof parsed.pending === 'string' ? parsed.pending : null,
          home: typeof parsed.home === 'string' && parsed.home !== '' ? parsed.home : 'local',
        }
      } catch {
        return null
      }
    }

    function clearDraft() {
      try {
        localStorage.removeItem(STORE_KEY)
      } catch {
        // Nothing to do: the in-memory canvas is already empty.
      }
    }

    /** A JSON-safe copy of a value a workflow file can carry; functions and cycles cannot. */
    function json(value) {
      const text = JSON.stringify(value)
      return text === undefined ? null : JSON.parse(text)
    }

    /** JSON with sorted keys, so two equal graphs always compare equal. */
    function stableJson(value) {
      if (value === null || typeof value !== 'object') return JSON.stringify(value)
      if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
      return '{' + Object.keys(value).sort()
        .map((key) => JSON.stringify(key) + ':' + stableJson(value[key]))
        .join(',') + '}'
    }

    function loadView() {
      const fallback = { x: 48, y: 48, k: 1, grid: true }
      try {
        const raw = localStorage.getItem(VIEW_KEY)
        if (raw === null) return fallback
        const value = JSON.parse(raw)
        return {
          x: num(value?.x, fallback.x),
          y: num(value?.y, fallback.y),
          k: clamp(num(value?.k, 1), ZOOM_MIN, ZOOM_MAX),
          grid: value?.grid !== false,
        }
      } catch {
        return fallback
      }
    }

    const EN = {
      title: 'DSH Canvas',
      'fullscreen.enter': 'Hide the sidebar',
      'fullscreen.exit': 'Show the sidebar',
      barMenu: 'Menu',
      undo: 'Undo',
      redo: 'Redo',
      save: 'Save workflow',
      saveAs: 'Save workflow as…',
      exportWorkflow: 'Export workflow',
      'dialog.saveTitle': 'Save workflow',
      'dialog.saveAsTitle': 'Save workflow as',
      'dialog.renameTitle': 'Rename workflow',
      'dialog.deleteTitle': 'Delete workflow',
      'dialog.deleteMessage': 'Delete “{name}”? This cannot be undone.',
      'dialog.delete': 'Delete',
      'dialog.name': 'Name',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Save',
      'dialog.invalid': 'A name cannot contain \\ / : * ? " < > | or end with a dot.',
      'dialog.exists': 'A workflow with that name already exists.',
      'notice.saved': 'Saved “{name}”.',
      'notice.saveFailed': 'Could not save: {message}',
      'notice.loaded': 'Opened “{name}”.',
      'notice.unknownType': 'Node type “{type}” is not installed.',
      'service.startHint': 'Start {name}',
      'service.startingHint': 'Starting {name}…',
      'service.stopHint': 'Stop {name}',
      'notice.backendPreparing': 'Preparing {name}…',
      'notice.backendStopped': 'Stopped the {name} service.',
      'notice.backendStopFailed': '{name} is still running; it may belong to another program.',
      'notice.writeBackDone': 'Saved “{name}” into the backend workflow list.',
      'notice.writeBackFailed': 'Could not update the backend workflow: {message}',
    'notice.noBackendForGraph': 'These nodes do not belong to a running backend.',
      'notice.backendNeeded': 'Start the {name} service first (top right).',
      'notice.mixedWorkflow': 'This workflow mixes local and ComfyUI nodes; split it before running.',
    'notice.mixedCanvas': 'This canvas already mixes local and ComfyUI nodes; split it before adding more.',
      'notice.localOnly': 'This workflow runs locally; ComfyUI nodes cannot be added to it.',
      'notice.remoteOnly': 'This workflow runs on ComfyUI; local nodes cannot be added to it.',
      'notice.backendNodes': 'Loaded {n} node types from {name}.',
      'notice.backendFailed': '{name}: {message}',
      'notice.backendDone': 'Finished: {n} image(s).',
      'node.missingType': 'Missing node type “{type}”',
      'notice.renamed': 'Renamed to “{to}”.',
      'extensions.open': 'Extensions',
      'extensions.add': 'Add an extension package',
      'extensions.title': 'Add an extension package',
      'extensions.hint': 'Choose a shared file, drop a folder or link a local directory. Install trusted code only.',
      'extensions.manage': 'Manage extensions',
      'extensions.on': 'Enabled',
      'extensions.off': 'Disabled',
      'extensions.create': 'Create extension',
      'extensions.reload': 'Reload',
      'extensions.enable': 'Enable',
      'extensions.disable': 'Disable',
      'extensions.name': 'Extension name',
      'extensions.export': 'Export package',
      'extensions.failed': 'Load error',
      'extensions.invalid': 'Choose a Canvas extension archive.',
      'extensions.template': 'Creates an Echo node and a canvas command. Edit the files in the directory shown and reload.',
      'extensions.trust': 'Extensions can run code in your browser and on this computer, access files and use the network. Trust and install this extension?',
      'library.search': 'Search nodes, packs or sources',
      'library.noMatches': 'No matching nodes',
      'notice.pinSkipped': 'Its program imports other files, so this node was not pinned; it still needs its pack to run.',
      'settings.open': 'Extension settings',
      'settings.general': 'General',
      'settings.language': 'Language',
      'settings.languageAuto': 'Follow the app',
      'settings.languageZh': '中文',
      'settings.languageEn': 'English',
      'settings.languageHint': 'Affects the canvas window only; nodes and extensions keep their own text.',
      'settings.title': 'Settings',
      'settings.close': 'Close',
      'settings.empty': 'No extension here needs a setting yet.',
      'settings.stored': 'Saved in the extension folder',
      'settings.save': 'Save',
      'settings.saving': 'Saving…',
      'settings.cancel': 'Cancel',
      'settings.saved': 'Settings saved.',
      'settings.failed': 'Could not read the settings.',
      'settings.failedReason': 'Could not save the settings: {message}',
      'settings.browse': 'Browse…',
      'settings.pickFailed': 'Could not open the picker: {message}',
      'settings.errRequired': 'Required',
      'settings.errPattern': 'Does not match the required form',
      'settings.errMissing': 'Path does not exist',
      'settings.errNotDirectory': 'Must be a folder',
      'settings.errNotFile': 'Must be a file',
      'settings.errMin': 'Must be at least {min}',
      'settings.errMax': 'Must be at most {max}',
      'settings.pickDirectory': 'Choose a folder',
      'settings.pickFile': 'Choose a file',
      'settings.up': 'Up',
      'settings.choose': 'Choose',
      'settings.emptyFolder': '(empty folder)',
      'settings.pathHint': 'Path',
      'settings.loading': 'Reading…',
      'extensions.drop': 'Drop the extension folder here',
      'extensions.pathPlaceholder': 'Folder path…',
      'extensions.register': 'Register',
      'extensions.close': 'Close',
      'extensions.needPath': 'Enter a folder path first.',
      'extensions.needFiles': 'That folder has no pack.json, nodes/ or program files.',
      'extensions.registered': 'Registered “{name}”.',
      'extensions.missing': 'folder missing',
      'extensions.remove': 'Remove extension…',
      'extensions.removeTitle': 'Remove extension',
      'extensions.dragHint': 'drag to change priority',
      'extensions.removeMessage': 'Remove “{name}” from Canvas? Its nodes will be unavailable until restored. Source files, settings and workflows are retained.',
      'extensions.restore': 'Restore',
      'extensions.removedBuiltins': 'Removed built-in extensions',
      'extensions.confirmRemove': 'Remove',
      'menu.renameWorkflow': 'Rename…',
      'menu.deleteWorkflow': 'Delete',
      'run.detail': 'Run details',
      'run.archived': 'Archived summary only.',
      'run.once': 'Run once',
      'run.check': 'Review workflow programs',
      'run.custom': 'These programs differ from the installed nodes or their packs are missing. They can access local files and services. Review the code and its source before running.',
      'run.waiting_user': 'Waiting for review',
      'run.accept': 'Approve',
      'run.reject': 'Reject',
      'run.pause': 'Pause scheduling',
      'run.resume': 'Resume scheduling',
      'run.pending': 'Pending',
      'run.waiting_resource': 'Waiting',
      'wire.missingView': 'View unavailable. Showing classic controls.',
      'wire.duplicate': 'Already linked. A single wire works both ways.',
      'run.running': 'Running',
      'run.retrying': 'Retrying',
      'run.done': 'Done',
      'run.error': 'Failed',
      'run.skipped': 'Skipped',
      'run.cancelled': 'Cancelled',
      'run.stopping': 'Stopping',
      'run.stop': 'Stop',
      'run.start': 'Run',
      'run.offline': 'Reconnecting',
      'notice.paused': 'Autosave paused · Save as',
      'notice.oldPins': 'Using updated code for {n} legacy nodes for this run only.',
      'notice.runFailed': 'Could not run: {message}',
      'notice.invalidLink': 'Invalid or incompatible link {name}. Review the ports.',
      'notice.duplicateInput': 'Duplicate inputs on {name}.',
      'notice.mutedSource': '{name} depends on a muted node. Disconnect it or unmute it.',
      'notice.bypassAmbiguous': 'Cannot unambiguously bypass {name}. Check its connected inputs.',
      'notice.noActiveNodes': 'No executable nodes.',
      'notice.draftFull': 'Draft storage is full or unavailable. Save or export your work.',
      'notice.pendingExists': 'Save or discard the current unnamed workflow first.',
      'notice.openFailed': 'Could not open: {message}',
      'notice.deleted': 'Deleted {name}.',
      'notice.draftRestored': 'Draft restored. Check it before saving or save a copy.',
      'notice.draftMissing': 'Draft retained with missing nodes. Restore their packs or export a copy.',
      'notice.conflict': 'This file changed or already exists. Save a copy to avoid overwriting.',
      'notice.busyRemote': 'A remote task is already running. Wait or stop it from its own row.',
      'notice.busyDocument': 'A workflow is running or releasing resources. Try again later.',
      'notice.saveFirst': 'Open and save your latest changes before running this workflow.',
      'workflow.run': 'Run this workflow',
      'workflow.running': 'Running',
      'workflow.failed': 'Failed',
      'workflow.stop': 'Stop this run',
      'canvas.run': 'Run the canvas (temporary workflow)',
      'canvas.runSaved': 'Run “{name}”',
      'canvas.stop': 'Stop the canvas run',
      'canvas.kind.empty': 'Empty',
      'canvas.kind.local': 'Local',
      'canvas.kind.remote': 'Remote',
      'canvas.kind.mixed': 'Mixed',
      'canvas.kind.resolving': 'Unresolved',
      'node.sourceLocal': 'Local',
      'node.sourceRemote': 'Remote',
      'workflow.new': 'New workflow',
      'workflow.import': 'Import a workflow file',
      'workflow.unnamed': 'Untitled workflow',
      'workflow.unsaved': 'Unsaved',
      'workflow.create': 'Create it',
      'workflow.discard': 'Discard it',
      'notice.newWorkflow': 'New workflow — name it to keep it',
      'notice.homeUnavailable': 'This workflow belongs to a source that is not available right now.',
      'workflow.reading.local': 'Ready',
      'workflow.reading.foreign': 'Not localized',
      'workflow.reading.missing': 'Definitions missing',
      'workflow.reading.unknown': 'Unresolved',
      'notice.sourceOfflineNodes': '{name} is not running; nodes that came from it are drawn from the cache.',
      'notice.transferred': 'Saved as “{to}”.',
      'dialog.cannotRunTitle': 'Not runnable yet',
      'dialog.cannotRunMessage': 'This workflow still holds nodes that are not local, so the local executor cannot run it.',
      'dialog.ok': 'Got it',
      'notice.emptyWorkflow': 'Add a node before saving or running',
      'dialog.unsavedRun': 'This workflow has no name yet: name it and save it before running.',
      grid: 'Show or hide the grid',
      minimap: 'Overview',
      'empty.title': 'An empty canvas',
      'empty.sub': 'Drop a ComfyUI workflow file here to begin. Nodes come from an imported workflow or a copied selection.',
      'library.loading': 'Loading packs…',
      'library.empty': 'Add or enable a pack in Manage extensions.',
      'library.section.nodes': 'Node library',
      'library.section.workflows': 'Workflow library',
      'account.avatar': 'Account avatar',
      'menu.resizeWidth': 'Drag to resize the column; double click restores it',
      'menu.resizeHeight': 'Drag to change the height split; double click restores it',
      'account.anonymous': 'Not signed in',
      'library.sourceEmpty': 'This source has no node packs yet. Start its service from the extensions menu.',
      'library.sourceNodes': '{n} nodes',
      'library.pickSource': 'Pick a library above to list its packs.',
      'source.local': 'Local',
      'source.counts': '{nodes} nodes · {workflows} workflows',
      'library.workflows.sourceEmpty': 'This source has no workflows yet.',
      'library.sourceOffline': 'This source is not running; start it from the extensions menu.',
      'library.noPorts': 'No ports or widgets.',
      'library.workflows.empty': 'No saved workflows yet.',
      'library.comfyuiWorkflows': 'ComfyUI workflows ({n})',
      'notice.backendDraft': 'A local workflow is already named “{name}”; this copy opens as a draft — save it under another name.',
      'menu.paste': 'Paste',
      'menu.selectAll': 'Select all',
      'notice.deletedOffscreen': 'Deleted {n} node(s) outside the current view.',
      'menu.refresh': 'Refresh from pack',
      'notice.programsRejected': 'Dropped {n} pinned program(s) that could not run from the pinned copy; those nodes now use their pack, or read as unrunnable if it is gone.',
      'notice.refreshed': 'Refreshed “{name}” from its pack.',
      'notice.refreshedWithLinks': 'Refreshed “{name}”; removed {n} link(s) to ports it no longer has.',
      'notice.refreshMissing': 'This node’s pack is not installed; there is nothing to refresh from.',
      'menu.properties': 'Node properties…',
      'menu.rename': 'Rename',
      'menu.duplicate': 'Duplicate',
      'menu.delete': 'Delete',
      'menu.mute': 'Mute node',
      'menu.unmute': 'Unmute node',
      'menu.bypass': 'Bypass node',
      'menu.unbypass': 'Remove bypass',
      'menu.portType': 'Port type · {type}',
      'menu.disconnect': 'Disconnect',
      'menu.deletePort': 'Delete port',
      'props.title': 'Node properties',
      'props.name': 'Title',
      'props.type': 'Type',
      'props.typeHint': 'ComfyUI node type, e.g. KSampler',
      'props.width': 'Width',
      'props.height': 'Height',
      'props.widgets': 'Widgets (JSON)',
      'props.widgetsHint': 'Positional, in ComfyUI order. A valid edit is written at once and exported as-is.',
      'props.widgetsError': 'Not a JSON array',
      'props.done': 'Done',
      'notice.copy': 'Copied {n} node(s)',
      'notice.paste': 'Pasted {n} node(s)',
      'notice.imported': 'Imported {n} node(s)',
      'notice.exported': 'Workflow saved ({n} nodes)',
      'notice.needType': '{n} node(s) have no type — set it in Node properties',
      'notice.badFile': 'That file is not a node canvas graph',
      'notice.typeMismatch': 'Cannot connect {from} to {to}',
      'node.new': 'Node {n}',
      'preview.loading': 'Loading…',
      'preview.empty': 'No image yet',
      'preview.refresh': 'Click to reload the newest images',
      'node.noPorts': 'Right-click to add ports',
    }

    const ZH = {
      title: 'DSH Canvas',
      'fullscreen.enter': '隐藏侧栏，让画布铺满窗口',
      'fullscreen.exit': '恢复侧栏',
      barMenu: '菜单',
      undo: '撤销',
      redo: '重做',
      save: '保存工作流',
      saveAs: '另存为…',
      exportWorkflow: '导出工作流',
      'dialog.saveTitle': '保存工作流',
      'dialog.saveAsTitle': '另存为新工作流',
      'dialog.renameTitle': '重命名工作流',
      'dialog.deleteTitle': '删除工作流',
      'dialog.deleteMessage': '确定删除「{name}」？此操作不可撤销。',
      'dialog.delete': '删除',
      'dialog.name': '名称',
      'dialog.cancel': '取消',
      'dialog.confirm': '保存',
      'dialog.invalid': '名称不能包含 \\ / : * ? " < > |，也不能以点结尾。',
      'dialog.exists': '已有同名工作流。',
      'notice.saved': '已保存「{name}」。',
      'notice.saveFailed': '保存失败：{message}',
      'notice.loaded': '已打开「{name}」。',
      'notice.unknownType': '未安装节点类型「{type}」。',
      'service.startHint': '启动 {name}',
      'service.startingHint': '正在启动 {name}…',
      'service.stopHint': '停止 {name}',
      'notice.backendPreparing': '正在准备 {name}…',
      'notice.backendStopped': '已停止 {name} 服务。',
      'notice.backendStopFailed': '{name} 仍在运行，可能由其他程序启动。',
      'notice.writeBackDone': '已把「{name}」写入后端的工作流列表。',
      'notice.writeBackFailed': '无法把工作流写回 ComfyUI：{message}',
    'notice.noBackendForGraph': '这些节点不属于任何可用的后端。',
      'notice.backendNeeded': '请先启动 {name} 服务（右上角）。',
      'notice.mixedWorkflow': '这个工作流同时包含本地节点与 ComfyUI 节点，请先拆开再运行。',
    'notice.mixedCanvas': '这个画布已经混用了本地与 ComfyUI 节点，请先拆开再加入新节点。',
      'notice.localOnly': '这是本地工作流，不能加入 ComfyUI 节点。',
      'notice.remoteOnly': '这是 ComfyUI 工作流，不能加入本地节点。',
      'notice.backendNodes': '已从 {name} 载入 {n} 个节点类型。',
      'notice.backendFailed': '{name}：{message}',
      'notice.backendDone': '完成：{n} 张图。',
      'node.missingType': '缺少节点类型「{type}」',
      'notice.renamed': '已重命名为「{to}」。',
      'extensions.open': '拓展包',
      'extensions.add': '添加拓展包',
      'extensions.title': '添加拓展包',
      'extensions.hint': '请选择分享文件，拖入拓展目录或链接本机目录。仅安装可信代码。',
      'extensions.manage': '拓展管理',
      'extensions.on': '已启用',
      'extensions.off': '已停用',
      'extensions.create': '新建拓展',
      'extensions.reload': '重新加载',
      'extensions.enable': '启用',
      'extensions.disable': '停用',
      'extensions.name': '拓展名称',
      'extensions.export': '导出分享包',
      'extensions.failed': '加载异常',
      'extensions.invalid': '请选择 Canvas 拓展分享文件。',
      'extensions.template': '创建一个回声节点和画布右键命令。创建后可在详情所示目录修改源码，再点击「重新加载」。',
      'extensions.trust': '拓展能在浏览器和本机上运行代码，可读写文件、访问网络。确认信任此拓展并安装？',
      'library.search': '搜索节点、包或来源',
      'library.noMatches': '无匹配节点',
      'notice.pinSkipped': '该节点的程序引用了其他文件，因此未固化；运行仍需对应的节点包。',
      'settings.open': '拓展设置',
      'settings.general': '通用',
      'settings.language': '界面语言',
      'settings.languageAuto': '跟随应用',
      'settings.languageZh': '中文',
      'settings.languageEn': 'English',
      'settings.languageHint': '只影响画布窗口自身；节点与拓展的文案由各自提供。',
      'settings.title': '设置',
      'settings.close': '关闭',
      'settings.empty': '这里的拓展暂时还不需要设置。',
      'settings.stored': '保存在该拓展的目录里',
      'settings.save': '保存',
      'settings.saving': '保存中…',
      'settings.cancel': '取消',
      'settings.saved': '设置已保存。',
      'settings.failed': '读取设置失败。',
      'settings.failedReason': '保存设置失败：{message}',
      'settings.browse': '浏览…',
      'settings.pickFailed': '无法打开选择框：{message}',
      'settings.errRequired': '必填',
      'settings.errPattern': '格式不符合要求',
      'settings.errMissing': '路径不存在',
      'settings.errNotDirectory': '应当是一个文件夹',
      'settings.errNotFile': '应当是一个文件',
      'settings.errMin': '不能小于 {min}',
      'settings.errMax': '不能大于 {max}',
      'settings.pickDirectory': '选择文件夹',
      'settings.pickFile': '选择文件',
      'settings.up': '上一级',
      'settings.choose': '选择',
      'settings.emptyFolder': '（空文件夹）',
      'settings.pathHint': '路径',
      'settings.loading': '读取中…',
      'extensions.drop': '把拓展包文件夹拖到这里',
      'extensions.pathPlaceholder': '文件夹路径…',
      'extensions.register': '登记',
      'extensions.close': '关闭',
      'extensions.needPath': '请先填写文件夹路径。',
      'extensions.needFiles': '这个文件夹里没有 pack.json、nodes/ 或程序文件。',
      'extensions.registered': '已登记「{name}」。',
      'extensions.missing': '文件夹缺失',
      'extensions.remove': '移除拓展…',
      'extensions.removeTitle': '移除拓展包',
      'extensions.dragHint': '拖动调整优先级',
      'extensions.removeMessage': '从 Canvas 移除「{name}」？相关节点将暂时不可用。源码、设置和工作流都会保留。',
      'extensions.restore': '恢复',
      'extensions.removedBuiltins': '已移除的内置拓展',
      'extensions.confirmRemove': '移除',
      'menu.renameWorkflow': '重命名…',
      'menu.deleteWorkflow': '删除',
      'run.detail': '运行详情',
      'run.archived': '已归档，仅保留运行摘要。',
      'run.once': '仅本次运行',
      'run.check': '核对工作流中的程序',
      'run.custom': '以下节点与已安装的程序不一致或原节点包缺失。它们可能操作本机文件和服务。请核对代码及来源后再运行。',
      'run.waiting_user': '等待审核',
      'run.accept': '通过',
      'run.reject': '拒绝',
      'run.pause': '暂停调度',
      'run.resume': '继续调度',
      'run.pending': '等待',
      'run.waiting_resource': '等资源',
      'wire.missingView': '无法加载视图，已显示经典控件。',
      'wire.duplicate': '这两个端点已连接，一条线即可双向通信。',
      'run.running': '运行中',
      'run.retrying': '重试',
      'run.done': '完成',
      'run.error': '失败',
      'run.skipped': '跳过',
      'run.cancelled': '取消',
      'run.stopping': '停止中',
      'run.stop': '停止',
      'run.start': '运行',
      'run.offline': '连接中断，正在重试',
      'notice.paused': '自动保存暂停 · 另存为',
      'notice.oldPins': '本次运行临时更新了 {n} 个旧版节点，原工作流保持不变。',
      'notice.runFailed': '运行失败：{message}',
      'notice.invalidLink': '连接 {name} 已失效或类型不兼容，请检查端口。',
      'notice.duplicateInput': '节点 {name} 存在重名输入，无法确定参数。',
      'notice.mutedSource': '节点 {name} 依赖已静音的节点，请断开连接或取消静音。',
      'notice.bypassAmbiguous': '节点 {name} 没有唯一的旁路输入，请明确连接或取消旁路。',
      'notice.noActiveNodes': '没有可执行节点。',
      'notice.draftFull': '草稿存储空间不足或不可用，请手动保存或导出。',
      'notice.pendingExists': '已有未命名工作流，请先保存或丢弃。',
      'notice.openFailed': '打开失败：{message}',
      'notice.deleted': '已删除「{name}」。',
      'notice.draftRestored': '已恢复草稿。请核对后手动保存，或另存为副本。',
      'notice.draftMissing': '草稿已保留，部分节点缺失。请先恢复节点包或导出副本。',
      'notice.conflict': '文件已变更或同名文件已存在。请另存为副本，避免覆盖。',
      'notice.busyRemote': '已有后端任务正在运行，请等待完成或在原任务上停止。',
      'notice.busyDocument': '工作流正在运行或清理资源，请稍后重试。',
      'notice.saveFirst': '请先打开并保存该工作流的最新修改。',
      'workflow.run': '运行此工作流',
      'workflow.running': '运行中',
      'workflow.failed': '出错',
      'workflow.stop': '停止运行',
      'canvas.run': '运行画布（临时工作流）',
      'canvas.runSaved': '运行「{name}」',
      'canvas.stop': '停止画布运行',
      'canvas.kind.empty': '空画布',
      'canvas.kind.local': '本地',
      'canvas.kind.remote': '远程',
      'canvas.kind.mixed': '混合',
      'canvas.kind.resolving': '未定',
      'node.sourceLocal': '本地',
      'node.sourceRemote': '远程',
      'workflow.new': '新建工作流',
      'workflow.import': '导入工作流文件',
      'workflow.unnamed': '未命名工作流',
      'workflow.unsaved': '未保存',
      'workflow.create': '新建',
      'workflow.discard': '丢弃',
      'notice.newWorkflow': '已新建未命名工作流，命名保存后才会留下',
      'notice.homeUnavailable': '这个工作流属于一个当前不可用的源。',
      'workflow.reading.local': '可运行',
      'workflow.reading.foreign': '未本地化',
      'workflow.reading.missing': '定义缺失',
      'workflow.reading.unknown': '未定',
      'notice.sourceOfflineNodes': '{name} 未启动，来自它的节点显示的是缓存定义。',
      'notice.transferred': '已保存为「{to}」。',
      'dialog.cannotRunTitle': '还不能运行',
      'dialog.cannotRunMessage': '这个工作流里还有未本地化的节点，本地执行器无法运行它。',
      'dialog.ok': '知道了',
      'notice.emptyWorkflow': '先放一个节点，再保存或运行',
      'dialog.unsavedRun': '这个工作流还没有名字：先命名并保存，才能运行。',
      grid: '显示或隐藏网格',
      minimap: '缩略图',
      'empty.title': '画布是空的',
      'empty.sub': '把 ComfyUI 工作流文件拖进来开始。节点来自导入的工作流，或复制的选区。',
      'library.loading': '正在载入节点包…',
      'library.empty': '请在「拓展管理」中添加或启用节点包。',
      'library.section.nodes': '节点库',
      'library.section.workflows': '工作流库',
      'account.avatar': '账户头像',
      'menu.resizeWidth': '拖动调整菜单宽度，双击恢复',
      'menu.resizeHeight': '拖动调整高度占比，双击恢复',
      'account.anonymous': '未登录',
      'library.sourceEmpty': '该源还没有节点包。可在拓展菜单里启动它的服务。',
      'library.sourceNodes': '{n} 个节点',
      'library.pickSource': '先在上面选一个源，这里列它的节点包。',
      'source.local': '本地',
      'source.counts': '{nodes} 节点 · {workflows} 工作流',
      'library.workflows.sourceEmpty': '该源还没有工作流。',
      'library.sourceOffline': '该源未启动，可在拓展菜单里点亮它。',
      'library.noPorts': '没有端口或控件。',
      'library.workflows.empty': '还没有保存的工作流。',
      'library.comfyuiWorkflows': 'ComfyUI 工作流（{n}）',
      'notice.backendDraft': '本地已有同名工作流「{name}」，这份先以临时状态打开，请另存为新名字。',
      'menu.paste': '粘贴',
      'menu.selectAll': '全选',
      'notice.deletedOffscreen': '已删除 {n} 个当前视口外的节点。',
      'menu.refresh': '从节点库刷新',
      'notice.programsRejected': '有 {n} 个节点的固化程序无法在副本中运行，已丢弃；它们将使用节点包，若包已缺失则显示为不可运行。',
      'notice.refreshed': '已从节点库刷新「{name}」。',
      'notice.refreshedWithLinks': '已刷新「{name}」，并移除了 {n} 条指向已不存在端口的连线。',
      'notice.refreshMissing': '这个节点的节点包未安装，无法刷新。',
      'menu.properties': '设置节点属性…',
      'menu.rename': '重命名',
      'menu.duplicate': '复制节点',
      'menu.delete': '删除',
      'menu.mute': '静音此节点',
      'menu.unmute': '取消静音',
      'menu.bypass': '旁路此节点',
      'menu.unbypass': '取消旁路',
      'menu.portType': '端口类型 · {type}',
      'menu.disconnect': '断开连接',
      'menu.deletePort': '删除端口',
      'props.title': '节点属性',
      'props.name': '标题',
      'props.type': '类型',
      'props.typeHint': 'ComfyUI 节点类型，如 KSampler',
      'props.width': '宽度',
      'props.height': '高度',
      'props.widgets': '参数（JSON）',
      'props.widgetsHint': '按 ComfyUI 的字段顺序排列；合法修改立即写入，导出即为当前值。',
      'props.widgetsError': '不是合法的 JSON 数组',
      'props.done': '完成',
      'notice.copy': '已复制 {n} 个节点',
      'notice.paste': '已粘贴 {n} 个节点',
      'notice.imported': '已导入 {n} 个节点',
      'notice.exported': '工作流已保存（{n} 个节点）',
      'notice.needType': '有 {n} 个节点没填类型，ComfyUI 认不出来',
      'notice.badFile': '这个文件不是节点画布的图',
      'notice.typeMismatch': '不能把 {from} 连到 {to}',
      'node.new': '节点 {n}',
      'preview.loading': '载入中…',
      'preview.empty': '暂无图片',
      'preview.refresh': '点击重新读取最新图片',
      'node.noPorts': '右键添加端口',
    }

    function isChineseId(id) {
      return typeof id === 'string' && /^zh/i.test(id)
    }

    const LANGUAGE_KEY = 'dsh.node-canvas.language'
    // '' follows the app; 'zh-CN' and 'en' are explicit choices made in the general settings.
    let languageOverride = ''
    try {
      const saved = typeof localStorage === 'undefined' ? null : localStorage.getItem(LANGUAGE_KEY)
      if (saved === 'zh-CN' || saved === 'en') languageOverride = saved
    } catch {
      // A storage that refuses to read only costs the preference.
    }

    /** Remember the chosen language for this page and the next one. */
    function setLanguageOverride(next) {
      languageOverride = next === 'zh-CN' || next === 'en' ? next : ''
      try {
        if (typeof localStorage === 'undefined') return
        if (languageOverride === '') localStorage.removeItem(LANGUAGE_KEY)
        else localStorage.setItem(LANGUAGE_KEY, languageOverride)
      } catch {
        // The choice still applies to this page.
      }
    }

    /**
     * Whether this page reads as Chinese. The locale service is the first witness, but this shell
     * can report en while its interface is Chinese, so the document's language decides too.
     */
    function prefersChinese() {
      if (languageOverride === 'zh-CN') return true
      if (languageOverride === 'en') return false
      try {
        const lang = typeof document === 'undefined' || document === null || document.documentElement === null
          ? ''
          : String(document.documentElement.lang ?? '')
        if (isChineseId(lang) === true) return true
      } catch {
        // A missing document must not decide anything.
      }
      return isChineseId(uiLocaleId ?? browserLocale())
    }

    function browserLocale() {
      if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
        return navigator.language
      }
      return 'en'
    }

    // The active language, kept current by the plugin half; extension labels follow it.
    let uiLocaleId = null

    let translator = (key) => {
      const dict = prefersChinese() ? ZH : EN
      return dict[key] ?? EN[key] ?? key
    }

    function tr(key, params) {
      let text = translator(key)
      if (typeof text !== 'string') text = key
      if (params !== undefined) {
        for (const name of Object.keys(params)) {
          text = text.split('{' + name + '}').join(String(params[name]))
        }
      }
      return text
    }

    const localeListeners = new Set()

    // The host's layout service, looked up through `apply`'s context whenever the sidebar has to
    // move: an optional service can be registered after the plugin is applied, and asking for it
    // once at apply time would leave every press doing nothing. There is no read side.
    let hostLayoutOf = () => null

    function useLocaleRefresh() {
      const [, force] = React.useReducer((value) => value + 1, 0)
      React.useEffect(() => {
        localeListeners.add(force)
        return () => {
          localeListeners.delete(force)
        }
      }, [])
    }

    const GLYPHS = {
      duplicate: ['M8 8h12v13H8z', 'M4 16H3V3h12v1'],
      refresh: ['M20 10a8 8 0 1 0-2 8', 'M20 4v6h-6'],
      trash: ['M4 6h16M6 6l1 15h10l1-15M9 6V3h6v3M10 10v7M14 10v7'],
      paste: ['M9 5H5v16h14V5h-4', 'M9 3h6v5H9zM9 13h6M9 17h4'],
      selectAll: ['M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5M8 8h8v8H8z'],
      edit: ['M4 16 16 4l4 4L8 20H4zM13 7l4 4'],
      bypass: ['M3 12h3c4 0 3-7 7-7h6m-3-3 3 3-3 3M6 12c4 0 3 7 7 7h6m-3-3 3 3-3 3'],
      disconnect: ['M9 15 7 17a3 3 0 1 1-4-4l4-4M15 9l2-2a3 3 0 1 1 4 4l-4 4M5 3l16 18'],
      stop: ['M5 5h14v14H5z'],
      folder: [
        'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      ],
      file: [
        'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z',
        'M14 3v5h5',
      ],
      gear: [
        'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
        'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
      ],
      close: ['M6 6l12 12', 'M18 6 6 18'],
      check: ['M5 12.5 10 17.5 19 6.5'],
      undo: ['M9 5 4 10l5 5', 'M4 10h8.5a5.5 5.5 0 0 1 0 11H9'],
      redo: ['M15 5l5 5-5 5', 'M20 10h-8.5a5.5 5.5 0 0 0 0 11H15'],
      save: ['M4 6a2 2 0 0 1 2-2h9l4 4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6Z', 'M8 4v5h6V4', 'M8 13h8v7H8z'],
      saveAs: ['M4 6a2 2 0 0 1 2-2h8l3 3v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6Z', 'M8 4v4h5V4', 'M16 14v6', 'M13 17h6'],
      exportWorkflow: ['M12 15V4', 'M8.5 7.5 12 4l3.5 3.5', 'M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4'],
      importWorkflow: ['M12 3v10', 'M8.5 9.5 12 13l3.5-3.5', 'M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5'],
      // Solid, so the little run control reads as a triangle rather than an outline.
      play: ['M9 5.5 18.5 12 9 18.5Z'],
      pause: ['M9 5.5v13', 'M15 5.5v13'],
      plus: ['M12 5v14', 'M5 12h14'],
      // The extension button: a four-cell grid with its top-right corner replaced by a diamond,
      // the shape VS Code uses for the same job.
      puzzle: [
        'M13 7H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5',
        'M11 7v14',
        'M5 14h14',
        'M17 3l4 4-4 4-4-4Z',
      ],
      panel: ['M4 5h16v14H4Z', 'M4 9h16'],
      bars: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
      grid: ['M4 9h16', 'M4 15h16', 'M9 4v16', 'M15 4v16'],
    }

    const GLYPHS_FILLED = new Set(['play'])

    /** Drop the oldest thumbnails once the cache grows; their blob URLs must be released. */
    function trimThumbCache() {
      while (thumbCache.size > THUMB_CACHE_LIMIT) {
        const oldest = thumbCache.keys().next().value
        const entry = thumbCache.get(oldest)
        thumbCache.delete(oldest)
        if (typeof entry?.url === 'string' && entry.url.startsWith('blob:')) URL.revokeObjectURL(entry.url)
      }
    }

    /**
     * A small copy of a preview image. `notify` re-renders the canvas when the copy is ready;
     * until then the tile keeps its slot and shows the placeholder.
     */
    function thumbnailUrl(sourceUrl, notify) {
      const cached = thumbCache.get(sourceUrl)
      if (cached !== undefined) return cached
      const entry = { url: null }
      thumbCache.set(sourceUrl, entry)
      trimThumbCache()
      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
        entry.url = sourceUrl
        return entry
      }
      void (async () => {
        try {
          const response = await fetch(sourceUrl, { cache: 'force-cache' })
          if (response.ok !== true) throw new Error('HTTP ' + response.status)
          const blob = await response.blob()
          let bitmap = await createImageBitmap(blob, { resizeWidth: THUMB_WIDTH, resizeQuality: 'medium' })
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
          canvas.getContext('2d').drawImage(bitmap, 0, 0)
          if (typeof bitmap.close === 'function') bitmap.close()
          const small = await canvas.convertToBlob({ type: 'image/png' })
          entry.url = URL.createObjectURL(small)
        } catch {
          // Any failure falls back to the original file: a slower tile beats a broken one.
          entry.url = sourceUrl
        }
        notify()
      })()
      return entry
    }

    // A canvas is not a document: the desktop app's spell checker only draws squiggles under
    // node titles, widget values and paths.
    const NO_SPELL = { spellCheck: false, autoCorrect: 'off', autoCapitalize: 'off', autoComplete: 'off' }

    function Glyph(name, size) {
      const paths = GLYPHS[name] ?? []
      const side = typeof size === 'number' ? size : 16
      const filled = GLYPHS_FILLED.has(name)
      return h('svg', {
        width: side,
        height: side,
        viewBox: '0 0 24 24',
        fill: filled ? 'currentColor' : 'none',
        stroke: filled ? 'none' : 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      }, paths.map((d, index) => h('path', { key: index, d })))
    }

    function PanelGlyph(size) {
      const side = typeof size === 'number' ? size : 18
      return h('svg', {
        width: side,
        height: side,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      }, [
        h('path', { key: 'a', d: 'M5.2 6h1.6A2.2 2.2 0 0 1 9 8.2v7.6a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 15.8V8.2A2.2 2.2 0 0 1 5.2 6Z' }),
        h('path', { key: 'b', d: 'M17 4.5h1.8A2.2 2.2 0 0 1 21 6.7v3.1a2.2 2.2 0 0 1-2.2 2.2H17a2.2 2.2 0 0 1-2.2-2.2V6.7A2.2 2.2 0 0 1 17 4.5Z' }),
        h('path', { key: 'c', d: 'M17 13h1.8A2.2 2.2 0 0 1 21 15.2v2.6a2.2 2.2 0 0 1-2.2 2.2H17a2.2 2.2 0 0 1-2.2-2.2v-2.6A2.2 2.2 0 0 1 17 13Z' }),
        h('path', { key: 'd', d: 'M9 9.6c3 0 3-2.6 5.8-2.6' }),
        h('path', { key: 'e', d: 'M9 14.6c3 0 3 2.6 5.8 2.6' }),
      ])
    }

    // Canvas chrome owns these aliases. Add-ons use the public DSH theme directly.
    const chrome = {
      '--nc-bar-h': '52px',
      '--nc-bg': 'var(--dsw-alias-bg-base)',
      '--nc-panel': 'var(--dsw-alias-bg-layer-1)',
      '--nc-rise': 'var(--dsw-alias-bg-layer-2)',
      '--nc-line': 'var(--dsw-alias-border-l1)',
      '--nc-key': 'var(--dsw-alias-brand-primary)',
      '--nc-ink': 'var(--dsw-alias-label-primary)',
      '--nc-muted': 'var(--dsw-alias-label-secondary)',
      '--nc-danger': 'var(--dsw-alias-state-error-primary)',
      '--nc-soft': 'color-mix(in srgb, var(--nc-key) 10%, var(--nc-bg))',
      '--nc-shadow': '0 6px 26px color-mix(in srgb, var(--nc-ink) 14%, transparent)',
      '--nc-dialog-shadow': '0 12px 60px color-mix(in srgb, var(--nc-ink) 12%, transparent)',
    }
    const dialogTitle = { fontSize: '18px', fontWeight: 600, letterSpacing: '-0.3px', color: 'var(--nc-ink)' }
    const S = {
      // The frame fills the host's slot and stays in flow; the page can leave flow inside it.
      hostFrame: {
        position: 'relative',
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
      },
      page: {
        position: 'relative',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        background: 'var(--dsw-alias-bg-base)',
      },
      libraryHint: {
        padding: '6px 4px',
        fontSize: '12px',
        lineHeight: '1.5',
        color: 'var(--dsw-alias-label-secondary)',
      },
      // The guide line that makes the unfolded library read as a tree under the menu's rows.
      libraryTree: {
        padding: '0 0 2px 8px',
        marginLeft: '4px',
        borderLeft: '1px solid var(--dsw-alias-border-l1)',
      },
      packHeader: {
        padding: "10px 6px 5px",
        fontSize: "12px",
        fontWeight: 600,
        letterSpacing: '0.02em',
        color: 'var(--dsw-alias-label-secondary)',
      },
      typeRow: {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: '1px',
        width: '100%',
        padding: "7px 8px",
        font: 'inherit',
        textAlign: 'left',
        background: 'transparent',
        border: 'none',
        borderRadius: "7px",
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: "13px",
      },
      typeName: {
        fontSize: "13px",
      },
      typeRowActive: {
        background: "var(--nc-soft)",
      },
      typeChevron: {
        marginLeft: 'auto',
        paddingLeft: '8px',
        fontSize: '10px',
        lineHeight: '1',
        color: 'var(--dsw-alias-label-secondary)',
      },
      dialogButton: {
        height: "34px",
        padding: "0 12px",
        font: 'inherit',
        fontSize: "13px",
        color: 'var(--dsw-alias-label-primary)',
        background: "var(--nc-panel)",
        border: "1px solid var(--nc-line)",
        borderRadius: "7px",
        cursor: 'pointer',
        flexShrink: 0,
      },
      dialogButtonPrimary: {
        // brand-primary is near-white in the dark theme, so the label needs its matching
        // foreground token instead of a literal white.
        background: "var(--nc-ink)",
        borderColor: 'transparent',
        color: "var(--nc-bg)",
        fontWeight: 550,
      },
      nodeRow: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: '1px',
        width: '100%',
        padding: '4px 6px 4px 16px',
        font: 'inherit',
        textAlign: 'left',
        background: 'transparent',
        border: 'none',
        borderRadius: '6px',
        cursor: 'grab',
        touchAction: 'none',
        color: 'var(--dsw-alias-label-primary)',      },
      // A node entry gets a marker so a leaf cannot be mistaken for the pack row above it.
      nodeName: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        fontSize: "13px",
      },
      nodeDot: {
        width: '5px',
        height: '5px',
        flex: 'none',
        borderRadius: '50%',
        background: 'var(--dsw-alias-brand-primary)',
      },
      // Run status of a library workflow: grey idle, green running, red failed.
      // The workflow the canvas currently shows, tinted like the menu's own active row.
      workflowRowActive: {
        color: 'var(--dsw-alias-brand-primary)',
        background: "var(--nc-soft)",
        borderRadius: "7px",
      },
      workflowRow: {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: '7px',
        position: 'relative',
      },
      // The capsule describes one workflow's run, right on its own row.
      workflowState: {
        position: 'absolute',
        right: '6px',
        top: '50%',
        transform: 'translateY(-50%)',
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        height: '16px',
        padding: '0 7px',
        borderRadius: '8px',
        fontSize: '10px',
        pointerEvents: 'none',
        whiteSpace: 'nowrap',
      },
      workflowDot: {
        width: '6px',
        height: '6px',
        flex: 'none',
        borderRadius: '50%',
        background: 'var(--dsw-alias-state-idle-primary)',
      },
      // The last row of the workflow list: a dashed slot whose plus becomes confirm/cancel.
      workflowNew: {
        display: 'flex',
        alignItems: 'stretch',
        gap: '6px',
        height: '28px',
        marginTop: '8px',
        padding: '2px',
        boxSizing: 'border-box',
        border: '1px dashed var(--dsw-alias-border-l3)',
        borderRadius: '7px',
      },
      workflowNewButton: {
        flex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 0,
        border: 'none',
        borderRadius: '999px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      workflowAsk: {
        flex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 0,
        border: 'none',
        borderRadius: '999px',
        cursor: 'pointer',
      },
      // One slot of the puzzle menu: fills the bar's width and stays square.
      extensionTile: {
        position: 'relative',
        width: '100%',
        aspectRatio: '1 / 1',
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 0,
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      extensionTileAdd: {
        borderStyle: 'dashed',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      settingsWindow: {
        position: 'absolute',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        width: '640px',
        height: '420px',
        maxWidth: '94%',
        maxHeight: '84%',
        display: 'flex',
        flexDirection: 'column',
        boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: "16px",
        boxShadow: "var(--nc-dialog-shadow)",
        zIndex: 30,
        overflow: 'hidden',
      },
      settingsPanes: {
        display: 'flex',
        flex: '1',
        minHeight: 0,
      },
      settingsIndex: {
        width: "min(184px, 32%)",
        flex: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        padding: '8px',
        boxSizing: 'border-box',
        overflowY: 'auto',
        borderRight: "1px solid var(--nc-line)",
      },
      settingsIndexItem: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        width: '100%',
        padding: "7px 8px",
        boxSizing: 'border-box',
        border: 'none',
        borderRadius: "7px",
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        textAlign: 'left',
        fontSize: "13px",
      },
      settingsIndexItemActive: {
        background: "var(--nc-soft)",
        color: "var(--nc-key)",
      },
      settingsIndexIcon: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '18px',
        height: '18px',
        flex: 'none',
        borderRadius: '5px',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      settingsIndexIconImage: {
        width: '18px',
        height: '18px',
        flex: 'none',
        borderRadius: '5px',
        objectFit: 'cover',
        display: 'block',
      },
      settingsIndexName: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      settingsPanel: {
        flex: '1',
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
      },
      settingsSectionTitle: {
        padding: "14px 16px 0",
        fontSize: "14px",
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
      },
      settingsHeader: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: "12px 16px",
        borderBottom: "1px solid var(--nc-line)",
      },
      settingsClose: {
        marginLeft: 'auto',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: "28px",
        height: "28px",
        padding: 0,
        border: 'none',
        borderRadius: "7px",
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      settingsBody: {
        display: 'flex',
        flexDirection: 'column',
        gap: "14px",
        padding: "14px 16px",
        overflowY: 'auto',
        minHeight: 0,
      },
      settingsField: {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      },
      settingsFieldLabel: {
        fontSize: "12px",
        color: 'var(--dsw-alias-label-secondary)',
      },
      pickerWindow: {
        position: 'absolute',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        width: '520px',
        height: '420px',
        maxWidth: '94%',
        maxHeight: '84%',
        display: 'flex',
        flexDirection: 'column',
        boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: "16px",
        boxShadow: "var(--nc-dialog-shadow)",
        zIndex: 32,
        overflow: 'hidden',
      },
      pickerBar: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '8px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l2)',
      },
      pickerList: {
        flex: '1',
        minHeight: 0,
        overflowY: 'auto',
        padding: '6px',
      },
      pickerRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '7px',
        width: '100%',
        padding: "7px 8px",
        boxSizing: 'border-box',
        border: 'none',
        borderRadius: "7px",
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: "13px",
        textAlign: 'left',
        cursor: 'pointer',
      },
      pickerRowActive: {
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      pickerIcon: {
        display: 'flex',
        flex: 'none',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      pickerName: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      settingsRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
      },
      settingsBrowse: {
        flex: 'none',
        padding: '5px 10px',
        borderRadius: "7px",
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: "12px",
        cursor: 'pointer',
        height: "32px",
      },
      settingsFieldError: {
        fontSize: "12px",
        lineHeight: "1.5",
        color: 'var(--dsw-alias-state-error-primary)',
      },
      settingsInput: {
        flex: '1 1 auto',
        minWidth: 0,
        width: '100%',
        padding: "7px 10px",
        boxSizing: 'border-box',
        borderRadius: "7px",
        border: "1px solid var(--nc-line)",
        background: "var(--nc-bg)",
        color: 'var(--dsw-alias-label-primary)',
        fontSize: "13px",
        outline: 'none',
      },
      settingsHint: {
        fontSize: "12px",
        lineHeight: "1.5",
        color: "var(--nc-muted)",
      },
      settingsFooter: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: "12px 16px",
        borderTop: "1px solid var(--nc-line)",
        flexWrap: "wrap",
      },
      extensionDrop: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '88px',
        padding: '8px',
        boxSizing: 'border-box',
        textAlign: 'center',
        border: "1px dashed var(--dsw-alias-border-l2)",
        borderRadius: '8px',
        color: "var(--nc-muted)",
        fontSize: "12px",
        lineHeight: '16px',
      },
      // Small round control floating beside the workflow row: run, or stop while running.
      runButton: {
        width: '22px',
        height: '22px',
        padding: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        border: 'none',
        borderRadius: '50%',
        background: 'var(--dsw-alias-bg-layer-1)',
        boxShadow: '0 2px 10px rgba(0, 0, 0, 0.28)',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      previewHead: {
        padding: "7px 10px",
        fontSize: "13px",
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      previewBody: {
        display: 'flex',
        flexDirection: 'column',
        gap: '3px',
        padding: '6px 8px',
      },
      previewRow: {
        display: 'flex',
        alignItems: 'center',
        minHeight: '13px',
      },
      previewPort: {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        minWidth: 0,
      },
      previewPortOut: {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        minWidth: 0,
        marginLeft: 'auto',
      },
      previewPortText: {
        fontSize: '10px',
        color: 'var(--dsw-alias-label-secondary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      previewDot: {
        width: '5px',
        height: '5px',
        flex: 'none',
        borderRadius: '50%',
      },
      previewWidgetRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        paddingLeft: '9px',
      },
      previewWidgetBar: {
        width: '10px',
        height: '3px',
        flex: 'none',
        borderRadius: '2px',
        background: 'var(--dsw-alias-border-l2)',
      },
      previewEmpty: {
        fontSize: '10px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      toolbar: {
        display: 'flex',
        alignItems: 'center',
        gap: "6px",
        flex: 'none',
        padding: "6px 14px",
        overflowX: 'auto',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        height: "var(--nc-bar-h)",
        boxSizing: "border-box",
        background: "var(--nc-bg)",
        color: "var(--nc-ink)",
        overflowY: "hidden",
        fontSize: "13px",
      },
      brand: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: "8px",
        flex: 'none',
        cursor: 'pointer',
        font: 'inherit',
        padding: "0 6px",
        color: 'var(--dsw-alias-label-primary)',
        background: 'transparent',
        border: '1px solid transparent',
        borderRadius: '7px',
        height: "32px",
      },
      brandOn: {
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l1)',
      },
      brandText: { fontSize: '15px', fontWeight: 600, letterSpacing: '-0.25px', whiteSpace: 'nowrap' },
      iconSlot: { display: 'flex', flex: 'none', alignItems: 'center' },
      sep: {
        width: '1px',
        height: "20px",
        flex: 'none',
        margin: "0 3px",
        background: 'var(--dsw-alias-border-l1)',
      },
      primary: {
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        flex: 'none',
        font: 'inherit',
        fontSize: "13px",
        padding: "6px 12px",
        color: "var(--nc-bg)",
        background: "var(--nc-ink)",
        border: "1px solid var(--nc-ink)",
        borderRadius: '7px',
        fontWeight: 550,
        minHeight: "34px",
      },
      // One SVG box: the clip, the photo and the ring are all drawn, so no CSS radius is involved.
      sourceCurrent: {
        marginLeft: 'auto',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        minWidth: 0,
        color: 'var(--dsw-alias-label-secondary)',
      },
      sourceCurrentIcon: {
        width: '15px',
        height: '15px',
        flex: 'none',
        borderRadius: '4px',
        objectFit: 'cover',
        display: 'block',
      },
      // The icon column of a source row: fixed, so names line up whether or not there is a picture.
      sourceIconSlot: {
        display: 'inline-flex',
        alignItems: 'center',
        flex: 'none',
        marginRight: '6px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      sourceCurrentName: {
        fontSize: '11px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        maxWidth: '120px',
      },
      avatarSvg: {
        flex: 'none',
        display: 'block',
        width: '30px',
        height: '30px',
        overflow: 'visible',
        color: 'var(--dsw-alias-border-l2)',
      },
      iconBtn: {
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: "32px",
        height: "32px",
        padding: 0,
        flex: 'none',
        color: 'var(--dsw-alias-label-secondary)',
        background: 'transparent',
        border: '1px solid transparent',
        borderRadius: "7px",
        boxSizing: "border-box",
      },
      iconBtnOn: {
        color: "var(--nc-key)",
        background: "var(--nc-soft)",
        border: "1px solid transparent",
      },
      iconBtnOff: { opacity: 0.4, cursor: 'default' },
      shell: {
        position: 'relative',
        flex: '1 1 auto',
        minHeight: "0",
        overflow: 'hidden',
        touchAction: 'none',
        userSelect: 'none',
        outline: 'none',
      },
      linksSvg: {
        position: 'absolute',
        left: 0,
        top: 0,
        width: '100%',
        height: '100%',
        overflow: 'visible',
        pointerEvents: 'none',
      },
      nodesLayer: {
        position: 'absolute',
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        pointerEvents: 'none',
        transformOrigin: '0 0',
      },
      node: {
        position: 'absolute',
        boxSizing: 'border-box',
        // Own stacking context: the ports and resize grips use z-index inside a node, and
        // without this those indices escape and paint over a node drawn later.
        isolation: 'isolate',
        pointerEvents: 'auto',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: "10px",
        boxShadow: "0 2px 9px color-mix(in srgb,var(--nc-ink) 7%,transparent)",
        cursor: 'grab',
      },
      nodeSelected: {
        border: '1px solid var(--dsw-alias-brand-primary)',
        boxShadow: "0 0 0 1px var(--nc-key),0 3px 12px color-mix(in srgb,var(--nc-key) 12%,transparent)",
      },
      header: {
        height: HEADER_H,
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        boxSizing: 'border-box',
        padding: '0 10px',
        background: 'var(--dsw-alias-bg-layer-2)',
        borderRadius: "9px 9px 0 0",
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        cursor: 'grab',
      },
      titleText: {
        flex: 1,
        minWidth: 0,
        fontSize: '14px',
        fontWeight: 550,
        color: 'var(--dsw-alias-label-primary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      // The source a node records, in the header: short, quiet, and never in the way of the title.
      nodeSource: {
        flex: '0 0 auto',
        maxWidth: '68px',
        padding: '0 6px',
        borderRadius: '999px',
        fontSize: '10px',
        lineHeight: '16px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        opacity: 0.78,
        pointerEvents: 'none',
      },
      titleInput: {
        flex: 1,
        minWidth: 0,
        font: 'inherit',
        fontSize: '12px',
        fontWeight: 600,
        padding: '1px 4px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: '4px',
        outline: 'none',
      },
      portRow: {
        position: 'absolute',
        height: PORT_H,
        display: 'flex',
        alignItems: 'center',
        gap: '5px',
        boxSizing: 'border-box',
      },
      portRowIn: { left: 0, width: '50%', justifyContent: 'flex-start' },
      portRowOut: { right: 0, width: '50%', justifyContent: 'flex-end' },
      dotWrapIn: {
        // the grab area is a full 20px row, and it reaches 10px outside the node edge
        width: '20px',
        height: '20px',
        marginLeft: '-10px',
        display: 'grid',
        placeItems: 'center',
        flex: 'none',
        cursor: 'crosshair',
        // above the resize handles, so a port always wins where the two overlap
        zIndex: 3,
      },
      dotWrapOut: {
        width: '20px',
        height: '20px',
        marginRight: '-10px',
        display: 'grid',
        placeItems: 'center',
        flex: 'none',
        cursor: 'crosshair',
        zIndex: 3,
      },
      dot: { width: '9px', height: '9px', borderRadius: '999px', boxSizing: 'border-box' },
      portLabel: {
        fontSize: '12px',
        minWidth: 0,
        color: 'var(--dsw-alias-label-secondary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      portInput: {
        font: 'inherit',
        fontSize: '11px',
        minWidth: 0,
        width: '100%',
        padding: '0 3px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: '4px',
        outline: 'none',
      },
      noPorts: {
        position: 'absolute',
        left: 0,
        right: 0,
        top: '50%',
        transform: 'translateY(-50%)',
        textAlign: 'center',
        fontSize: '10.5px',
        opacity: 0.75,
        color: 'var(--dsw-alias-label-secondary)',
        pointerEvents: 'none',
      },
      // Eight grips: four edges move one dimension, four corners move both. All of them sit
      // below the port dots, so an edge never steals a connection drag.
      resizeEdgeRight: { position: 'absolute', top: 0, right: '-3px', width: '7px', height: '100%', cursor: 'ew-resize', zIndex: 1 },
      resizeEdgeLeft: { position: 'absolute', top: 0, left: '-3px', width: '7px', height: '100%', cursor: 'ew-resize', zIndex: 1 },
      resizeEdgeTop: { position: 'absolute', left: 0, top: '-3px', right: 0, height: '7px', cursor: 'ns-resize', zIndex: 1 },
      resizeEdgeBottom: { position: 'absolute', left: 0, bottom: '-3px', right: 0, height: '7px', cursor: 'ns-resize', zIndex: 1 },
      resizeCornerSE: { position: 'absolute', right: '-3px', bottom: '-3px', width: '13px', height: '13px', cursor: 'nwse-resize', zIndex: 2 },
      resizeCornerSW: { position: 'absolute', left: '-3px', bottom: '-3px', width: '13px', height: '13px', cursor: 'nesw-resize', zIndex: 2 },
      resizeCornerNW: { position: 'absolute', left: '-3px', top: '-3px', width: '13px', height: '13px', cursor: 'nwse-resize', zIndex: 2 },
      resizeCornerNE: { position: 'absolute', right: '-3px', top: '-3px', width: '13px', height: '13px', cursor: 'nesw-resize', zIndex: 2 },
      // A crashed panel has to say what happened: a blank frame is indistinguishable from a bug in
      // the host, and it hides the console from everyone.
      crash: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        margin: '12px',
        padding: '14px',
        font: 'inherit',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-state-error-primary)',
        borderRadius: '10px',
      },
      crashTitle: {
        fontSize: '13px',
        fontWeight: 600,
        color: 'var(--dsw-alias-state-error-primary)',
      },
      crashBody: {
        fontSize: '11px',
        lineHeight: '17px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      crashButton: {
        alignSelf: 'flex-start',
        height: '24px',
        padding: '0 10px',
        font: 'inherit',
        fontSize: '11px',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
      },
      notice: {
        position: 'absolute',
        left: '50%',
        bottom: '16px',
        transform: 'translateX(-50%)',
        padding: "10px 16px",
        fontSize: "13px",
        whiteSpace: "pre-wrap",
        pointerEvents: 'none',
        color: 'var(--dsw-alias-label-primary)',
        background: "var(--nc-panel)",
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: "10px",
        boxShadow: "var(--nc-shadow)",
        maxWidth: "min(92%, 640px)",
        overflowWrap: "anywhere",
        zIndex: 20,
      },
      minimap: {
        position: 'absolute',
        right: '10px',
        bottom: '10px',
        padding: '2px',
        opacity: 0.94,
        cursor: 'crosshair',
        touchAction: 'none',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '9px',
      },
      emptyWrap: {
        position: 'absolute',
        inset: 0,
        display: 'grid',
        placeItems: 'center',
        pointerEvents: 'none',
      },
      emptyCard: {
        pointerEvents: 'auto',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: "12px",
        padding: "26px 30px",
        maxWidth: "min(360px, 90%)",
        textAlign: 'center',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: "16px",
        boxSizing: "border-box",
      },
      emptyIcon: { color: 'var(--dsw-alias-brand-primary)', opacity: 0.9 },
      emptyTitle: { fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      emptySub: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      menu: {
        position: 'absolute',
        zIndex: 29,
        padding: "5px",
        boxSizing: 'border-box',
        background: "var(--nc-panel)",
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: "12px",
        boxShadow: "var(--nc-shadow)",
        width: "min(222px,calc(100% - 12px))",
        maxHeight: "calc(100% - 12px)",
        overflowY: "auto",
        overscrollBehavior: "contain",
        color: "var(--nc-ink)",
        fontSize: "13px",
      },
      menuItem: {
        display: "flex",
        width: '100%',
        textAlign: 'left',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: "13px",
        padding: "6px 10px",
        color: 'var(--dsw-alias-label-primary)',
        background: 'transparent',
        border: 'none',
        borderRadius: "7px",
        alignItems: "center",
        gap: "10px",
        lineHeight: "1.5",
        minHeight: "32px",
        overflowWrap: "anywhere",
        whiteSpace: "normal",
        boxSizing: "border-box",
      },
      menuItemOff: { opacity: 0.45, cursor: 'default' },
      menuSep: { height: '1px', margin: '4px 6px', background: 'var(--dsw-alias-border-l1)' },
      propsBackdrop: {
        position: 'absolute',
        inset: 0,
        zIndex: 30,
        display: 'grid',
        placeItems: 'center',
        background: "color-mix(in srgb,var(--nc-bg) 64%,transparent)",
        backdropFilter: "blur(4px)",
      },
      propsCard: {
        width: "min(380px, calc(100% - 28px))",
        boxSizing: 'border-box',
        maxHeight: 'calc(100% - 36px)',
        overflowY: 'auto',
        padding: "20px",
        background: "var(--nc-panel)",
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: "16px",
        boxShadow: "var(--nc-dialog-shadow)",
        overscrollBehavior: "contain",
      },
      propsHead: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '12px' },
      propsTitle: { ...dialogTitle, flex: 1 },
      fieldLabel: {
        display: 'block',
        fontSize: "12px",
        marginBottom: '5px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      fieldInput: {
        width: '100%',
        boxSizing: 'border-box',
        font: 'inherit',
        fontSize: "13px",
        padding: "7px 10px",
        marginBottom: '13px',
        color: 'var(--dsw-alias-label-primary)',
        background: "var(--nc-bg)",
        border: "1px solid var(--nc-line)",
        borderRadius: "7px",
        outline: 'none',
      },
      sizeGrid: {
        display: 'grid',
        gridTemplateColumns: '1fr 1fr',
        gap: '8px',
        marginBottom: '13px',
      },
      sizeInput: {
        width: '100%',
        boxSizing: 'border-box',
        font: 'inherit',
        fontSize: '12.5px',
        padding: '5px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '7px',
        outline: 'none',
      },
      fieldArea: {
        width: '100%',
        boxSizing: 'border-box',
        resize: 'vertical',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: "13px",
        lineHeight: 1.5,
        padding: "7px 10px",
        marginBottom: '6px',
        color: 'var(--dsw-alias-label-primary)',
        background: "var(--nc-bg)",
        border: "1px solid var(--nc-line)",
        borderRadius: "7px",
        outline: 'none',
      },
      fieldHint: {
        marginBottom: '12px',
        fontSize: '10.5px',
        lineHeight: 1.45,
        color: 'var(--dsw-alias-label-secondary)',
      },
      fieldError: {
        marginBottom: '6px',
        fontSize: '11px',
        color: 'var(--dsw-alias-state-error-primary)',
      },
      propsFoot: { display: 'flex', justifyContent: 'flex-end' },
    }

    function contextPosition(x, y, width, height, availableWidth, availableHeight) {
      function axis(point, size, room) {
        const start = point + size + 6 <= room ? point : point - size
        return Math.max(6, Math.min(start, room - size - 6))
      }
      return { left: axis(x, width, availableWidth), top: axis(y, height, availableHeight) }
    }

    // Build a separate tree. A contribution never receives the array of native actions.
    function menuBranch(raw, execute, depth = 0) {
      const rows = []
      if (!Array.isArray(raw) || depth >= 6) return rows
      for (const item of raw) {
        if (rows.length >= 64) break
        if (!item || item.hidden === true) continue
        if (item.separator) {
          if (rows.length && !rows.at(-1).separator) rows.push({ separator:true })
          continue
        }
        if (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 160) continue
        const children = item.items ? menuBranch(item.items, execute, depth + 1) : null
        if (children ? !children.length : typeof item.run !== 'function') continue
        rows.push({
          label:item.label, glyph:Object.hasOwn(GLYPHS, item.glyph) ? item.glyph : 'puzzle',
          disabled:item.disabled === true, danger:item.danger === true,
          checked:typeof item.checked === 'boolean' ? item.checked : undefined,
          ...(children ? { items:children } : { run:() => execute(item) }),
        })
      }
      if (rows.at(-1)?.separator) rows.pop()
      return rows
    }

    function CanvasMenu({ menu, dismiss, focusShell }) {
      const ref = React.useRef(null)
      const [trail, setTrail] = React.useState([])
      const page = trail.at(-1) ?? menu
      const back = () => setTrail(path => path.slice(0, -1))
      const choices = trail.length ? [{ label:prefersChinese() ? '返回' : 'Back', back:true }, ...page.items] : page.items
      function activate(item) {
        if (item.disabled) return
        if (item.back) return back()
        if (item.items) return setTrail(path => [...path, item])
        dismiss()
        focusShell()
        item.run()
      }
      React.useLayoutEffect(() => {
        ref.current.scrollTop = 0
        ref.current.focus({preventScroll:true})
      }, [page])
      React.useLayoutEffect(() => {
        const el = ref.current
        const shell = el.parentElement
        const place = () => {
          const pos = contextPosition(menu.x, menu.y, el.offsetWidth, el.offsetHeight, shell.clientWidth, shell.clientHeight)
          el.style.left = pos.left + 'px'
          el.style.top = pos.top + 'px'
        }
        place()
        const observer = new ResizeObserver(place)
        observer.observe(shell)
        observer.observe(el)
        const outside = event => { if (!el.contains(event.target)) dismiss() }
        const close = () => dismiss()
        document.addEventListener('pointerdown', outside, true)
        window.addEventListener('blur', close)
        el.focus({ preventScroll: true })
        return () => {
          observer.disconnect()
          document.removeEventListener('pointerdown', outside, true)
          window.removeEventListener('blur', close)
        }
      }, [menu])
      function keys(event) {
        event.stopPropagation()
        const { key, target } = event
        if (trail.length && (key === 'ArrowLeft' || key === 'Escape')) {
          event.preventDefault()
          back()
          return
        }
        if (key === 'ArrowRight' && target.getAttribute('aria-haspopup') === 'menu') {
          event.preventDefault()
          target.click()
          return
        }
        if (key === 'Escape' || key === 'Tab') {
          if (key === 'Escape') event.preventDefault()
          dismiss()
          focusShell()
          return
        }
        const choices = Array.from(ref.current.querySelectorAll('button:enabled'))
        const n = choices.length
        if (!n) return
        const i = choices.indexOf(target)
        const next = { Home: 0, End: n - 1, ArrowDown: (i + 1) % n, ArrowUp: i <= 0 ? n - 1 : i - 1 }[key]
        if (typeof next === 'number') {
          event.preventDefault()
          choices[next].focus()
        }
      }
      return h('div', {
        ref, className: 'nc-actions', role: 'menu', tabIndex: -1, 'aria-label': page.label ?? menu.title,
        style: S.menu, onKeyDown: keys,
        onPointerDown: event => event.stopPropagation(),
        onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
      }, [
        (page.label || menu.title) && h('div', { key: 'target', className: 'nc-actions-title', title: page.label ?? menu.title }, page.label ?? menu.title),
        ...choices.map((item, i) => item.separator
          ? h('div', { key: i, role: 'separator', style: S.menuSep })
          : h('button', {
              key: i, type: 'button', role: item.checked === undefined ? 'menuitem' : 'menuitemcheckbox',
              'aria-checked':item.checked, 'aria-haspopup':item.items ? 'menu' : undefined,
              tabIndex: -1, disabled: !!item.disabled,
              className: item.danger ? 'nc-danger' : undefined,
              style: item.disabled ? { ...S.menuItem, ...S.menuItemOff } : S.menuItem,
              onClick: () => activate(item),
            }, item.back ? '‹' : Glyph(item.checked ? 'check' : item.glyph || 'puzzle', 15), item.label,
            item.items && h('span', { style:{marginLeft:'auto'}, 'aria-hidden':true }, '›'))),
      ])
    }

    function Panel() {
      useLocaleRefresh()

      const [graph, setGraph] = useStored('graph', loadGraph)
      const [view, setView] = useStored('view', loadView)
      const [selection, setSelection] = useStored('selection', () => new Set())
      const [history, setHistory] = useStored('history', () => ({ past: [], future: [] }))
      const [editing, setEditing] = React.useState(null)
      const [menu, setMenu] = React.useState(null)
      // The toolbar menu under the hamburger; content comes later.
      const [account, setAccount] = React.useState(null)
      // Width of the menu column (null = follow the toolbar) and its share of the height.
      const [layout, setLayout] = useStored('layout', () => {
        try {
          const raw = localStorage.getItem(LAYOUT_KEY)
          const parsed = raw === null ? null : JSON.parse(raw)
          const width = parsed !== null && typeof parsed === 'object' && typeof parsed.width === 'number'
            ? Math.round(parsed.width)
            : null
          const split = parsed !== null && typeof parsed === 'object' && typeof parsed.split === 'number'
            ? parsed.split
            : LAYOUT_DEFAULT_SPLIT
          return { width, split: Math.min(MENU_MAX_SPLIT, Math.max(MENU_MIN_SPLIT, split)) }
        } catch {
          return { width: null, split: LAYOUT_DEFAULT_SPLIT }
        }
      })
      const [barMenu, setBarMenu] = useStored('barMenu', null)
      // Which library column 1 points at, and which pack is unfolded in column 2.
      const [barSection, setBarSection] = useStored('barSection', null)
      const [openPack, setOpenPack] = useStored('openPack', null)
      // While the band retracts it stays mounted, so the reverse animation has something to play.
      const [bandClosing, setBandClosing] = React.useState(false)
      // The node a library row is pointing at; shown as a miniature beside the band.
      // The card owns the preview; the canvas only points it at a node.
      const setNodePreview = useStoredSetter('nodePreview')
      const previewAnchor = React.useRef(null)
      // Open combo list for a widget: `{ nodeId, index, options, current, left, top, width }`.
      const [comboMenu, setComboMenu] = React.useState(null)
      // The node being dragged out of the library; the miniature follows the cursor instead.
      const [nodeDrag, setNodeDrag] = React.useState(null)
      const [props, setProps] = useStored('props', null)
      const setNotice = useStoredSetter('notice')
      const [temp, setTemp] = React.useState(null)
      // Views keep transient state outside React; this is how they ask for a redraw.
      const [viewTick, setViewTick] = React.useState(0)
      const redrawView = React.useCallback(() => setViewTick((value) => value + 1), [])
      void viewTick

      const [marquee, setMarquee] = React.useState(null)
      const marqueeRef = React.useRef(null)
      const [hoverPort, setHoverPort] = React.useState(null)
      const [richViews, setRichViews] = React.useState(null)
      const viewOffsets = React.useRef(new Map())
      const [failedViews,setFailedViews] = React.useState(new Set())
      const richLoads = React.useRef(0)
      const parameterDrag = React.useRef(null)
      React.useEffect(() => {
        const release = () => { parameterDrag.current = null }
        window.addEventListener('pointerup', release, true)
        window.addEventListener('pointercancel', release, true)
        window.addEventListener('blur', release)
        return () => {
          window.removeEventListener('pointerup', release, true)
          window.removeEventListener('pointercancel', release, true)
          window.removeEventListener('blur', release)
        }
      }, [])
      const [packs, setPacks] = useStored('packs', [])
      const activeSource = 'local' // One Wire document store, regardless of pack provenance.
      const [packSearch, setPackSearch] = React.useState('')
      const [packsReady, setPacksReady] = useStored('packsReady', false)
      // Model files for a pack's file-backed dropdowns, keyed `packId:folder`.
      const [fileLists, setFileLists] = useStored('fileLists', {})
      // Output images for a node's preview area, keyed `<root>|<prefix>`.
      const [outputLists, setOutputLists] = useStored('outputLists', {})
      // The workflow library and the name the canvas is currently saved under.
      const [workflows, setWorkflows] = useStored('workflows', [])
      const [workflowsReady, setWorkflowsReady] = useStored('workflowsReady', false)
      // The source a workflow started from the library's plus belongs to, if there is one. It has
      // no file, so nothing saves or runs it until it is named; newWorkflowAsk is the slot's own
      // confirm/cancel state.
      const [pendingSource, setPendingSource] = useStored('pendingSource', null)
      const [newWorkflowAsk, setNewWorkflowAsk] = React.useState(false)
      const menuShowing = barMenu !== null && barMenu.open === true
      const [currentWorkflow, setCurrentWorkflow] = useStored('currentWorkflow', loadStoredWorkflow)
      const [currentHome, setCurrentHome] = useStored('currentHome', 'local')
      // The saved copy of that workflow; when the canvas differs from it the workflow is a draft.
      const [baseline, setBaseline] = useStored('baseline', loadBaseline)
      const [inspectRun, setInspectRun] = React.useState(false)
      const [saveIssue, setSaveIssue] = React.useState('')
      const [unsaved, setUnsaved] = React.useState(false)
      // Runs known to the Host, newest first: mirrored from the run controller.
      const runController = getRunController()
      const [runs, setRuns] = React.useState(() => runController.snapshot().runs)
      // The newest run's detail: views display what a node received (the reply area shows text).
      const [runDetail, setRunDetail] = React.useState(null)
      // A draft canvas has no workflow name, but running one from the library should still show its
      // result in the canvas the user is looking at.
      const lastRunNameRef = React.useRef(null)
      // Each workflow keeps its own canvas document, so switching never duplicates or drops edits.
      const docs = getCanvasStore().ensure('documentsV5', createDocumentStore)
      if (docs.active === null) docs.active = docs.record(currentHome, currentWorkflow)
      const activeDoc = docs.active
      // Naming dialog for "save" (when unnamed) and "save as": `{ mode, value, error }`.
      const [dialog, setDialog] = useStored('dialog', null)
      // The workflow row the pointer is on; its run control floats beside the menu.
      // The control below listens to this; the canvas only reports which row the pointer is on.
      const setRunHover = useStoredSetter('runHover')
      // Full-resolution viewer: `{ root, name }` while it is open.
      const [previewViewer, setPreviewViewer] = useStored('previewViewer', null)
      // Bumped when a preview thumbnail finishes decoding, so the tile can swap it in.
      const [thumbTick, setThumbTick] = React.useState(0)
// Extension packages: the puzzle menu, the add dialog, and the list from the Host.
      const [extensions, setExtensions] = useStored('extensions', [])
      const [removedBuiltins, setRemovedBuiltins] = React.useState([])
      const inventoryVersion = React.useRef(0)
      const [extensionMenu, setExtensionMenu] = useStored('extensionMenu', false)
      const [extensionBusy, setExtensionBusy] = React.useState(false)
      // Format adapters contributed by extensions, e.g. the ComfyUI workflow reader/writer.
      const [adapters, setAdapters] = useStored('adapters', [])
      // Everything else an extension can add: node views, node menu items, toolbar actions,
      // panels. All of it is additive; none of it is required for a node to work.
      const [extensionFeatures, setExtensionFeatures] = React.useState(emptyFeatures)
      const [extensionErrors, setExtensionErrors] = React.useState(() => Object.create(null))
      const [openPanels, setOpenPanels] = useStored('openPanels', [])
      // Each extension owns a section even without custom fields.
      const [settingsDialog, setSettingsDialog] = useStored('settingsDialog', null)
      const [settingsDraft, setSettingsDraft] = React.useState({})
      const [settingsBusy, setSettingsBusy] = React.useState(false)
      const [settingsError, setSettingsError] = React.useState(null)
      const [settingsFieldErrors, setSettingsFieldErrors] = React.useState({})
      // The canvas' own folder picker, used when the desktop app cannot show a native one.
      const [settingsPicker, setSettingsPicker] = React.useState(null)
      // The tile under the pointer, for extensions that draw their own hover card.
      const [extensionHover, setExtensionHover] = React.useState(null)
      // Which extension tile is being dragged, and the menu element for hit-testing.
      const [extensionDrag, setExtensionDrag] = React.useState(null)
      const extensionMenuRef = React.useRef(null)
      const extensionDragRef = React.useRef(null)
      // Reordering starts after a deliberate hold.
      const extensionHoldTimerRef = React.useRef(0)

      // Leaving the panel mid-press must not leave a hold timer behind.
      React.useEffect(() => () => {
        if (extensionHoldTimerRef.current !== 0) clearTimeout(extensionHoldTimerRef.current)
      }, [])
      const extensionsRef = React.useRef([])
      extensionsRef.current = extensions
      const extensionDropRef = React.useRef(null)
      // A canvas draft from the previous session, applied only after the packs can validate it.
      const pendingDraftRef = React.useRef(undefined)
      if (pendingDraftRef.current === undefined) pendingDraftRef.current = readDraft()
      const runHideTimerRef = React.useRef(0)
      // Flipped once the shell has been measured: the canvas size itself is never kept in state,
      // only the fact that a first paint has something to read.
      const [shellReady, setShellReady] = React.useState(false)
      // True while the shell is too small for the overview. Only the crossing re-renders; the
      // canvas keeps no record of how large it is.
      const [compact, setCompact] = React.useState(false)
      // While set, the panel is a fixed-position sheet sliding over the sidebar. The sidebar is put
      // away once the sheet covers it, so the layout underneath agrees with what is on screen.
      const [door, setDoor] = React.useState(null)
      // Whether the canvas already owns the whole window. It drives the toolbar button's look and
      // nothing else: the door moves when that button is pressed, never because this flipped.
      const [windowFull, setWindowFull] = React.useState(false)
      // The sheet's left edge and the canvas content move by the same amount in opposite
      // directions, so the graph stands still while the chrome travels. Both are plain CSS
      // transitions started in one frame — no per-frame React state to fall behind.
      const [slide, setSlide] = React.useState(null)

      const shellRef = React.useRef(null)
      const pageRef = React.useRef(null)
      const toolbarRef = React.useRef(null)
      const barMenuButtonRef = React.useRef(null)
      const doorCellRef = React.useRef(null)
      const doorOriginRef = React.useRef({ x: 0, y: 0 })
      const doorPhaseRef = React.useRef('idle')
      // True while a button press is still running its two steps.
      const windowBusyRef = React.useRef(false)
      // Set by the press that opens the door: the sidebar goes away once the sheet covers it.
      const collapseAfterOpenRef = React.useRef(false)
      // One warning is enough if the host offers no sidebar to move.
      const sidebarWarnedRef = React.useRef(false)
      const settleFrameRef = React.useRef(0)
      // The host's slot element, kept so an unmount can still measure it.
      const slotElRef = React.useRef(null)
      // The frame around the page: the one element that stays in flow while the sheet is fixed.
      const hostFrameRef = React.useRef(null)
      // True while the sidebar is hidden because this panel hid it.
      const sidebarHiddenByUsRef = React.useRef(false)
      const doorCorrectedRef = React.useRef(false)
      // The shell's top-left corner as the layout last put it, and the counter the canvas still
      // owes for moves the view has not committed yet. Both axes, both written by the observer.
      const shellOriginRef = React.useRef({ x: 0, y: 0 })
      const pendingRef = React.useRef({ x: 0, y: 0 })
      const dragRef = React.useRef(null)
      const miniDragRef = React.useRef(false)
      const miniGeomRef = React.useRef(null)
      const miniNodesRef = React.useRef(new Map())
      const cancelEditRef = React.useRef(false)
      const clipRef = React.useRef(null)
      // True while the held right button has travelled far enough to mean "marquee".
      const rightDraggedRef = React.useRef(false)
      const graphLayerRef = React.useRef(null)
      const viewportRectRef = React.useRef(null)
      const ghostRef = React.useRef(null)
      const nameInputRef = React.useRef(null)
      const extensionPathRef = React.useRef(null)
      const comboMenuRef = React.useRef(null)
      // The pill that opened the list, so a second press on it toggles instead of dismissing.
      const comboAnchorRef = React.useRef(null)
      const phantomRef = React.useRef(null)
      const nodeDragRef = React.useRef(null)
      const propsDirtyRef = React.useRef(false)

      const graphRef = React.useRef(graph)
      const viewRef = React.useRef(view)
      const selectionRef = React.useRef(selection)
      const historyRef = React.useRef(history)
      graphRef.current = graph
      viewRef.current = view
      selectionRef.current = selection
      historyRef.current = history

      // The host's sidebar decides how much window the canvas slot gets, and the canvas never
      // renders from that width. One boolean follows the slot's left edge, so the toolbar can show
      // whether the canvas already owns the window; it never opens or closes the door by itself.
      React.useEffect(() => {
        const slot = hostFrameRef.current
        if (slot === null) return undefined
        slotElRef.current = slot
        const update = () => {
          const full = slot.getBoundingClientRect().left < WINDOW_FULL_LEFT
          setWindowFull((current) => (current === full ? current : full))
        }
        update()
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
        if (observer !== null) observer.observe(slot)
        window.addEventListener('resize', update)
        return () => {
          if (observer !== null) observer.disconnect()
          window.removeEventListener('resize', update)
        }
      }, [])

      React.useEffect(() => {
        const shell = shellRef.current
        if (shell === null || typeof ResizeObserver === 'undefined') return undefined
        const start = shell.getBoundingClientRect()
        shellOriginRef.current = { x: start.left, y: start.top }
        const observer = new ResizeObserver((entries) => {
          // The door resizes the sheet frame by frame; one sync at the end is enough.
          if (doorPhaseRef.current !== 'idle' && doorPhaseRef.current !== 'open') return
          setShellReady((current) => (current === true ? current : true))
          const box = entries[0]?.contentRect
          if (box !== undefined) {
            const small = box.width < 460 || box.height < 300
            setCompact((current) => (current === small ? current : small))
          }
          const rect = shell.getBoundingClientRect()
          const shiftX = shellOriginRef.current.x - rect.left
          const shiftY = shellOriginRef.current.y - rect.top
          shellOriginRef.current = { x: rect.left, y: rect.top }
          // The canvas is a child of the shell, so the layout has already carried it along by the
          // shift, in both axes. React would only answer on a later render, which is the frame of
          // the drag; this observer runs after layout and before paint, so the counter is written
          // here and the canvas is still in the very frame its room moved.
          const movedX = Math.abs(shiftX) > 0.5
          const movedY = Math.abs(shiftY) > 0.5
          if (movedX || movedY) {
            // React may take more than one frame, and the layout keeps moving meanwhile: the counter
            // accumulates for as long as it is owed, or the canvas would trail by a frame each time.
            pendingRef.current = {
              x: pendingRef.current.x + shiftX,
              y: pendingRef.current.y + shiftY,
            }
            const layer = graphLayerRef.current
            if (layer !== null) {
              layer.style.transform = 'translate(' + pendingRef.current.x + 'px, '
                + pendingRef.current.y + 'px)'
            }
          }
          // The overview's box answers the size change of this frame whether or not the shell also
          // moved: it is drawn here, before paint, instead of waiting for a render.
          paintMinimapBox(
            viewRef.current.x + (movedX ? shiftX : 0),
            viewRef.current.y + (movedY ? shiftY : 0),
            viewRef.current.k,
          )
          if (movedX || movedY) {
            setView((current) => ({ ...current, x: current.x + shiftX, y: current.y + shiftY }))
          }
        })
        observer.observe(shell)
        return () => observer.disconnect()
      }, [])

      // Once the compensated view is committed, the counter has done its job: it is dropped in the
      // same frame, so the canvas is never shifted twice and never lags behind.
      React.useLayoutEffect(() => {
        pendingRef.current = { x: 0, y: 0 }
        const layer = graphLayerRef.current
        if (layer !== null && layer.style.transform !== '') layer.style.transform = ''
      }, [view])

      function syncShell() {
        const shell = shellRef.current
        if (shell === null) return
        const rect = shell.getBoundingClientRect()
        shellOriginRef.current = { x: rect.left, y: rect.top }
      }

      /**
       * The canvas area as it is right now. Nothing caches it: every caller that needs a size asks
       * for one and gets the rectangle the shell currently has, so no observer can fall behind.
       */
      function shellSize() {
        const shell = shellRef.current
        if (shell === null) return { w: 800, h: 600 }
        const rect = shell.getBoundingClientRect()
        return { w: rect.width, h: rect.height }
      }

      React.useEffect(() => {
        const shell = shellRef.current
        if (shell === null) return undefined
        // A trackpad emits wheel events faster than the screen refreshes; folding them into one
        // zoom per frame keeps the canvas at frame rate instead of re-rendering per event.
        let pending = null
        let frame = 0
        const onWheel = (event) => {
          if (event.target.closest?.('.nc-actions, .nc-properties')) return
          const body = event.target.closest?.('[data-wire-body]')
          if (body && !event.target.closest?.('[data-wire-drag]')) return
          const output = event.target.closest?.('[data-wire-value]')
          if (output && output.scrollHeight > output.clientHeight) return
          event.preventDefault()
          const rect = shell.getBoundingClientRect()
          const delta = Math.exp(-event.deltaY * 0.0016)
          const x = event.clientX - rect.left
          const y = event.clientY - rect.top
          pending = pending === null ? { delta, x, y } : { delta: pending.delta * delta, x, y }
          if (frame !== 0) return
          frame = requestAnimationFrame(() => {
            frame = 0
            const next = pending
            pending = null
            if (next !== null) zoomAt(next.delta, next.x, next.y)
          })
        }
        shell.addEventListener('wheel', onWheel, { passive: false })
        return () => {
          shell.removeEventListener('wheel', onWheel)
          if (frame !== 0) cancelAnimationFrame(frame)
        }
      }, [])

      React.useEffect(() => {
        // The edit is the workflow's new content: once the user stops moving, write it back.
        if (currentWorkflow === null) return undefined
        // Before the packs are in, the graph still lacks its widget schemas: writing that back
        // would store a hollow workflow that no longer runs.
        if (packsReady !== true) return undefined
        // Comparing the canvas with its saved copy means serialising the whole graph, so it waits
        // for the pause instead of running on every frame of a drag.
        const timer = setTimeout(() => {
          if (docs.active !== activeDoc || activeDoc.blocked || activeDoc.mutating) return
          const json = graphSignature(graphRef.current)
          if (activeDoc.saved?.json === json) {
            return
          }
          void autosaveWorkflow(currentWorkflow)
        }, 800)
        return () => clearTimeout(timer)
      }, [graph, currentWorkflow, currentHome, baseline, packsReady])

      React.useEffect(() => {
        if (!packsReady) return undefined
        const timer = setTimeout(() => {
          if (docs.active !== activeDoc) return
          setUnsaved(activeDoc.name === null ? graph.nodes.length > 0 : graphSignature(graph) !== activeDoc.saved?.json)
          try { checkpointDraft(activeDoc, graph) } catch (error) { setSaveIssue(error.message) }
        }, 300)
        return () => clearTimeout(timer)
      }, [graph, currentWorkflow, packsReady, baseline, currentHome])

      React.useEffect(() => {
        const save = () => {
          if (!docs.active?.graph) return
          try { checkpointDraft(docs.active, docs.active.graph) } catch (error) { setSaveIssue(error.message) }
        }
        window.addEventListener('pagehide', save)
        return () => { window.removeEventListener('pagehide', save); save() }
      }, [docs])

      // The unnamed workflow has no file, so it lives in the in-memory cache: switching to another
      // workflow and back must not lose what was put in it.
      React.useEffect(() => {
        if (pendingSource === null || currentWorkflow !== null) return
        if (docs.active === activeDoc) activeDoc.graph = graph
      }, [pendingSource, currentWorkflow, graph])

      // The confirm/cancel pair belongs to the workflow list; leaving it closes the question.
      React.useEffect(() => {
        if (menuShowing !== true || barSection !== 'workflows') setNewWorkflowAsk(false)
      }, [menuShowing, barSection])

      React.useEffect(() => {
        // Panning changes `view` on every pointer move; writing storage per frame would stutter.
        const timer = setTimeout(() => {
          try {
            localStorage.setItem(VIEW_KEY, JSON.stringify(view))
          } catch {
            // View restore is a convenience, not state the canvas depends on.
          }
        }, 250)
        return () => clearTimeout(timer)
      }, [view])

      React.useEffect(() => {
        shellRef.current?.focus({ preventScroll: true })
        return () => {
          if (barMenuTimerRef.current !== 0) clearTimeout(barMenuTimerRef.current)
          if (bandTimerRef.current !== 0) clearTimeout(bandTimerRef.current)
          if (settleFrameRef.current !== 0) cancelAnimationFrame(settleFrameRef.current)
          // Leaving the canvas must not leave the host without its sidebar.
          if (sidebarHiddenByUsRef.current === true && slotLeft() < WINDOW_FULL_LEFT) {
            sidebarHiddenByUsRef.current = false
            toggleHostSidebar()
          }
        }
      }, [])

      // The enabled Host registry is authoritative, including removals.
      const loadPacks = React.useCallback(() => {
        const ticket = ++richLoads.current
        fetch('/node-canvas/wire/packs', { cache: 'no-store' })
          .then((response) => (response.ok === true ? response.json() : null))
          .then((payload) => {
            if (!Array.isArray(payload?.packs)) throw new Error(tr('library.empty'))
            if (ticket !== richLoads.current) return
            const viewsUrl = '/node-canvas/wire/wire-views.mjs?v=owner-skin-1'
            void import(/* @vite-ignore */ viewsUrl).then(async mod => {
              const kit = mod.createViews(React)
              const registry = new Map()
              for (const pack of payload.packs) {
                if (ticket !== richLoads.current) return
                const definitions = pack.nodes.filter(def => def.view)
                if (!definitions.length) continue
                const version = definitions.find(def => def.viewVersion)?.viewVersion
                let exports
                if (version) {
                  const url = '/node-canvas/wire/view.mjs?pack=' + encodeURIComponent(pack.id) + '&v=' + version
                  try { exports = (await import(/* @vite-ignore */ url)).views }
                  catch (error) { showNotice(pack.name + ' · ' + error.message) }
                }
                for (const def of definitions) {
                  const component = def.view === 'standard' ? kit.UI.StandardNodeView : exports?.[def.view === true ? (def.localType ?? def.type) : def.view]
                  if (typeof component === 'function') registry.set(def.type, { component, definition: mod.describe(def) })
                  else showNotice(def.type + ' · ' + tr('wire.missingView'))
                }
              }
              if (ticket === richLoads.current) { setFailedViews(new Set()); setRichViews({ ...kit, registry }) }
            }).catch(error => showNotice(error.message))
            packsCache = payload.packs
            setPacks(payload.packs)
            setPacksReady(true)
          })
          .catch((error) => {
            if (ticket !== richLoads.current) return
            showNotice(error.message)
            setPacksReady(true)
          })
      }, [])

      // File-backed dropdowns read their folder from the node's own schema, so the choices work
      // even when the pack that produced the node is gone.
      React.useEffect(() => {
        const wanted = new Map()
        for (const node of graph.nodes) {
          for (const spec of Array.isArray(node.widgetSpecs) ? node.widgetSpecs : []) {
            if (typeof spec.folder !== 'string' || spec.folder === '') continue
            if (typeof spec.modelsRoot !== 'string' || spec.modelsRoot === '') continue
            wanted.set(spec.modelsRoot + '|' + spec.folder, { root: spec.modelsRoot, folder: spec.folder })
          }
        }
        for (const [key, item] of wanted) {
          if (fileLists[key] !== undefined) continue
          fetch('/node-canvas/files?root=' + encodeURIComponent(item.root)
            + '&folder=' + encodeURIComponent(item.folder), { cache: 'no-store' })
            .then((response) => (response.ok === true ? response.json() : null))
            .then((data) => {
              if (data === null || Array.isArray(data.files) !== true) return
              setFileLists((current) => (current[key] === undefined
                ? { ...current, [key]: data.files }
                : current))
            })
            .catch(() => {
              // A missing folder just leaves that dropdown without choices.
            })
        }
      }, [graph.nodes, fileLists])

      // A finished run wrote new files: drop the cached listings so the previews reload by
      // themselves. Keyed on the run id + status so the 2.5s poll does not clear them.
      const previewRunKey = (() => {
        const run = latestCanvasRun()
        if (run === null) return null
        return run.id + ':' + run.status
      })()
      React.useEffect(() => {
        if (previewRunKey === null) return
        setOutputLists((current) => (Object.keys(current).length === 0 ? current : {}))
      }, [previewRunKey])

      // Preview areas list the newest output image matching their prefix; dropping the entry
      // makes the next render fetch it again (the click-to-refresh path).
      React.useEffect(() => {
        for (const node of graph.nodes) {
          const preview = previewOf(node)
          if (preview === null) continue
          const target = previewTarget(preview, previewPrefix(node, preview))
          const key = target.root + '|' + target.prefix
          if (outputLists[key] !== undefined) continue
          fetch('/node-canvas/output?root=' + encodeURIComponent(target.root)
            + '&prefix=' + encodeURIComponent(target.prefix), { cache: 'no-store' })
            .then((response) => (response.ok === true ? response.json() : null))
            .then((data) => {
              if (data === null || Array.isArray(data.files) !== true) return
              setOutputLists((current) => (current[key] === undefined
                ? { ...current, [key]: data.files }
                : current))
            })
            .catch(() => {
              // A missing output directory simply leaves the placeholder.
            })
        }
      }, [graph.nodes, outputLists])

      // The library lists files on disk, so it is refreshed whenever it is shown.
      const loadWorkflows = React.useCallback(() => {
        fetch('/node-canvas/wire/workflows', { cache: 'no-store' })
          .then((response) => (response.ok === true ? response.json() : null))
          .then((payload) => {
            if (payload === null || Array.isArray(payload.workflows) !== true) return
            setWorkflows(payload.workflows)
            setWorkflowsReady(true)
          })
          .catch(() => {
            setWorkflowsReady(true)
          })
      }, [])

      /** Ask the controller for a fresh run list (the controller owns the polling). */
      function loadRuns() {
        void runController.refreshRuns()
      }

      React.useEffect(() => {
        // Subscribing is the panel's only job here: polling continues while it is unmounted.
        return runController.subscribe((snapshot) => {
          setRuns(snapshot.runs)
        })
      }, [runController])

      React.useEffect(() => {
        let newest = null
        for (const run of runs) {
          // This canvas' own runs: a workflow's runs belong to the workflow; a draft follows the
          // workflow it most recently started from the library.
          const belongs = (run.home ?? 'local') === currentHome && currentWorkflow !== null && run.workflow === currentWorkflow
          if (belongs !== true) continue
          if (newest === null || run.startedAt > newest.startedAt) newest = run
        }
        if (newest === null) {
          setRunDetail(null)
          return undefined
        }
        let alive = true
        void (async () => {
          try {
            const response = await fetch('/node-canvas/run/' + newest.id, { cache: 'no-store' })
            const payload = await response.json()
            if (alive === true && payload?.ok === true && payload.run !== undefined) setRunDetail(payload.run)
          } catch {
            // A failed poll leaves the last detail; the next run change asks again.
          }
        })()
        return () => {
          alive = false
        }
      }, [runs, currentWorkflow, currentHome])

      React.useEffect(() => {
        loadPacks()
      }, [loadPacks])

      // A stored UI may have been captured mid-animation or mid-request; settle it on mount.
      React.useEffect(() => {
        if (barMenu !== null && (barMenu.open !== true || typeof barMenu.split !== 'number')) setBarMenu(null)
      }, [])

      // The signed-in DSH account supplies the avatar; signed out simply leaves the ring empty.
      React.useEffect(() => {
        let cancelled = false
        const language = typeof navigator !== 'undefined' && typeof navigator.language === 'string'
          ? navigator.language
          : 'zh-CN'
        fetch('/node-canvas/account?locale=' + encodeURIComponent(language), { cache: 'no-store' })
          .then((response) => (response.ok === true ? response.json() : null))
          .then((payload) => {
            if (cancelled || payload === null || typeof payload !== 'object') return
            const profile = payload.profile
            setAccount(profile === null || typeof profile !== 'object'
              ? { name: null, avatarUrl: null }
              : { name: typeof profile.name === 'string' ? profile.name : null, avatarUrl: typeof profile.avatarUrl === 'string' ? profile.avatarUrl : null })
          })
          .catch(() => {
            if (cancelled !== true) setAccount({ name: null, avatarUrl: null })
          })
        return () => {
          cancelled = true
        }
      }, [])

      /** What an adapter cannot know by itself: geometry and canvas-side helpers. */
      function adapterContext(ownerId) {
        return {
          nodeHeight,
          presetOf,
          presetByBody: (value) => COLOR_PRESETS.find((preset) => String(preset.body).toLowerCase() === String(value).toLowerCase()) ?? null,
          widgetInputNames,
          // Widget values are stored by name now; an adapter needs them in definition order.
          // A node parsed from a file has no origin yet, so the definition lookup cannot answer;
          // fall back to the type so imported values land on the right names.
          widgetNamesOf: (node) => {
            const names = widgetSpecsOf(node).map((spec) => spec.name)
            const hasOrigin = typeof node?.origin === 'string' && node.origin !== ''
            if (hasOrigin || names.length > 0) return names
            if (ownerId && ownerId !== 'local') {
              const remote = librariesOf(packs.filter((pack) => pack.remote === ownerId))
              return widgetNamesForType(node?.type, remote)
            }
            return widgetNamesForType(node?.type, libraries)
          },
          widgetValues: (node) => widgetSpecsOf(node)
            .map((spec) => (Array.isArray(node.widgets) ? node.widgets[spec.index] : undefined)),
        }
      }

      function emptyFeatures() {
        return { nodeViews: [], nodeMenus: [], nodeOptions: [], toolbarActions: [], panels: [], hovers: [], commands: [], listeners: [] }
      }
      const designer = React.useRef(null)
      designer.current = {
        nodeContext, callNode,
        ownerOf: node => nodeContribution(definitionFor(node), extensionFeatures.nodeOptions),
        snapshot: () => clone(serializeGraph(graphRef.current)),
        workflow: () => docs.active.name,
        selection: () => [...selectionRef.current],
        notify: showNotice,
        move(positions) {
          let changed = false
          const nodes = graphRef.current.nodes.map(node => {
            const point = positions?.[node.id]
            if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return node
            changed = true
            return { ...node, x: point.x, y: point.y }
          })
          if (changed) { pushHistory(); updateGraph({ nodes }) }
        },
      }
      React.useEffect(() => {
        for (const { run } of extensionFeatures.listeners) {
          try { Promise.resolve(run(designer.current.snapshot())).catch(error => showNotice(error.message)) }
          catch (error) { showNotice(error.message) }
        }
      }, [graph, extensionFeatures.listeners])

      const extensionSessionRef = React.useRef({ version: 0, disposers: [] })
      const extensionLoadVersionRef = React.useRef(0)

      async function disposeExtensionList(list) {
        await Promise.allSettled(list.map((dispose) => withDeadline(dispose, 2000, 'extension cleanup')))
      }

      const loadAdapters = React.useCallback(async () => {
        const version = ++extensionLoadVersionRef.current
        const disposers = []
        try {
          const payload = await fetch('/node-canvas/extensions', { cache: 'no-store' })
            .then((response) => (response.ok === true ? response.json() : null))
          if (payload === null || Array.isArray(payload.extensions) !== true
            || version !== extensionLoadVersionRef.current) {
            return
          }
          const previous = extensionSessionRef.current
          extensionSessionRef.current = { version, disposers: [] }
          setExtensionFeatures(emptyFeatures())
          setAdapters([])
          await disposeExtensionList(previous.disposers)
          const formats = [], features = emptyFeatures(), errors = Object.create(null)
          for (const extension of payload.extensions) {
            if (version !== extensionLoadVersionRef.current) break
            if (extension.retired || extension.enabled === false || !extension.client) continue
            const own = emptyFeatures(), ownedFormats = [], cleanup = []
            const prefix = extension.id + '/'
            const storeKey = key => 'canvas.ext:' + prefix + key
            const add = (list, item, check) => {
              if (!item || !check(item)) throw new Error('Invalid registration in ' + extension.id)
              list.push({ ...item, extension: extension.id })
            }
            const registerNodeView = view => add(own.nodeViews, view, v => typeof v.type === 'string' && typeof v.render === 'function')
            const registerNodeMenu = item => add(own.nodeMenus, item, v => typeof v.label === 'string' && typeof v.run === 'function')
            const registerToolbarAction = action => add(own.toolbarActions, { ...action, id: prefix + action.id }, v => typeof v.run === 'function')
            const registerPanel = panel => {
              if (!panel?.id) throw new Error('Panel ID required')
              add(own.panels, { ...panel, id: prefix + panel.id }, v => typeof v.render === 'function')
            }
            try {
              const url = new URL('/node-canvas/extension-file?id=' + encodeURIComponent(extension.id)
                + '&path=' + encodeURIComponent(extension.client)
                + '&v=' + encodeURIComponent(String(extension.version ?? 0)), location.href).href
              const module = await import(/* @vite-ignore */ url)
              if (version !== extensionLoadVersionRef.current) break
              const setup = module.activate ?? module.setup
              if (typeof setup === 'function') {
                const returned = await setup({
                  id: extension.id,
                  name: extension.name,
                  apiVersion: 2,
                  React,
                  registerWorkflowFormat: format => add(ownedFormats, format, v => typeof v.parse === 'function'),
                  registerNodeView,
                  registerNodeMenu,
                  registerToolbarAction,
                  registerPanel,
                  registerExtensionHover: hover => add(own.hovers, hover, v => typeof v.render === 'function'),
                  views: { register: registerNodeView },
                  menus: { register: registerNodeMenu },
                  nodes: { register: options => {
                    const { pack = 'main', type, skin, menu } = options ?? {}
                    if (![pack,type].every(v => typeof v === 'string' && v.trim() && !v.includes('/'))
                      || own.nodeOptions.some(r => r.pack === pack && r.type === type)) {
                      throw Error('Invalid or duplicate node registration: ' + extension.id + '/' + pack + '/' + type)
                    }
                    own.nodeOptions.push({ extension:extension.id, pack, type, skin, menu })
                  } },
                  toolbar: { register: registerToolbarAction },
                  panels: { register: registerPanel },
                  commands: { register: cmd => add(own.commands, cmd, v => typeof v.label === 'string' && typeof v.run === 'function') },
                  events: { on: (event, run) => add(own.listeners, { run }, () => event === 'change' && typeof run === 'function') },
                  canvas: { move: positions => designer.current.move(positions), selection: () => designer.current.selection() },
                  documents: { snapshot: () => designer.current.snapshot(), name: () => designer.current.workflow() },
                  notify: message => designer.current.notify(String(message)),
                  storage: {
                    get: key => JSON.parse(localStorage.getItem(storeKey(key)) ?? 'null'),
                    set: (key, value) => localStorage.setItem(storeKey(key), JSON.stringify(value)),
                    remove: key => localStorage.removeItem(storeKey(key)),
                  },
                  settings: { read: async () => {
                    const res = await fetch('/node-canvas/extensions/settings?id=' + encodeURIComponent(extension.id), { cache: 'no-store' })
                    if (!res.ok) throw new Error('HTTP ' + res.status)
                    return (await res.json()).values
                  } },
                  onDispose: fn => { if (typeof fn === 'function') cleanup.push(fn) },
                })
                if (typeof returned === 'function') cleanup.push(returned)
                else if (typeof returned?.dispose === 'function') cleanup.push(() => returned.dispose())
              } else if (module.adapter) add(ownedFormats, module.adapter, v => typeof v.parse === 'function')
              else throw new Error('Missing activate(ctx)')
              for (const key of Object.keys(own)) features[key].push(...own[key])
              formats.push(...ownedFormats)
              disposers.push(...cleanup)
            } catch (error) {
              await disposeExtensionList(cleanup)
              errors[extension.id] = String(error?.message ?? error)
            }
          }
          if (version !== extensionLoadVersionRef.current) return await disposeExtensionList(disposers)
          extensionSessionRef.current.disposers = disposers
          setExtensionErrors(errors)
          setAdapters(formats)
          setExtensionFeatures(features)
          setOpenPanels(ids => ids.filter(id => features.panels.some(p => p.id === id)))
        } catch (error) {
          await disposeExtensionList(disposers)
          showNotice(error.message)
        }
      }, [])

      /** The slice of the canvas an extension may touch, passed to its callbacks. */
      /** The files a drag carries: some platforms fill `files`, others only `items`. */
      function filesOfTransfer(transfer) {
        if (transfer === null || transfer === undefined) return []
        const direct = Array.from(transfer.files ?? [])
        if (direct.length > 0) return direct
        const files = []
        for (const item of Array.from(transfer.items ?? [])) {
          if (item === null || item === undefined || item.kind !== 'file') continue
          const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null
          if (file !== null) files.push(file)
        }
        return files
      }

      /** A real host path: a drive letter, a UNC share, or a POSIX absolute path. */
      function isHostPath(value) {
        return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
      }

      /**
       * Turn dropped files into host paths. Electron already tells us where they came from; a plain
       * browser does not, so the file is handed to the Host, which stores it and answers with its
       * absolute path. Everything that needs a path for a backend or the conversation API uses this.
       */
      async function hostPathsOf(files) {
        const paths = []
        for (const file of files) {
          // A drag out of another page can carry a bare attachment name in `path`; treating that
          // as a host path leaves a record the conversation API cannot read. Only absolute paths
          // are trusted; anything else is stored through the Host and comes back absolute.
          const direct = typeof file?.path === 'string' && isHostPath(file.path) ? file.path : ''
          if (direct !== '') {
            paths.push({ path: direct, name: file.name, bytes: file.size })
            continue
          }
          const response = await fetch('/node-canvas/inbox?name=' + encodeURIComponent(file.name ?? 'file'), {
            method: 'POST',
            headers: { 'content-type': file.type === '' ? 'application/octet-stream' : file.type },
            body: file,
          })
          const payload = await response.json().catch(() => null)
          if (response.ok !== true || payload?.ok !== true) {
            throw new Error(payload?.error ?? ('HTTP ' + response.status))
          }
          // The inbox answers with `{ path, name, bytes }`; older hosts answered with the path
          // itself. Accept both, and keep the same entry shape as the direct branch: a node view
          // reads `.path`, and an object stored there would be dropped as "already recorded".
          const stored = payload.file
          const storedPath = typeof stored === 'string'
            ? stored
            : (stored !== null && typeof stored === 'object' && typeof stored.path === 'string' ? stored.path : '')
          if (storedPath === '') throw new Error('the host did not answer with a path')
          paths.push({ path: storedPath, name: file.name ?? 'file', bytes: file.size })
        }
        return paths
      }

      function extensionHelpers(node) {
        return {
          graph: graphRef.current,
          selection: selectionRef.current,
          React,
          notify: showNotice,
          /** Ask the canvas to draw again after a view changed its own transient state. */
          redraw: redrawView,
          /**
           * The newest run of this canvas, and what this node was handed in it. A view that
           * displays a value (the reply area) reads it here instead of inventing state.
           */
          run: () => (runDetail === null
            ? null
            : {
                id: runDetail.id,
                workflow: runDetail.workflow,
                status: runDetail.nodes?.[node?.id]?.status ?? runDetail.status,
                runStatus: runDetail.status,
                error: runDetail.nodes?.[node?.id]?.error ?? runDetail.error ?? null,
              }),
          runInput: (name) => {
            if (node === undefined || runDetail === null || typeof runDetail.inputs !== 'object') return undefined
            const shown = runDetail.inputs[node.id]
            return shown === null || shown === undefined ? undefined : shown[name]
          },
          pushHistory,
          updateGraph,
          tr,
          /** The same conversion for a list of files, whatever delivered them. */
          hostPaths: (files) => hostPathsOf(Array.from(files ?? [])),
          /** The host paths of the files dropped in one event, in the order they were dropped. */
          droppedFiles: (event) => hostPathsOf(
            event === null || event === undefined ? [] : filesOfTransfer(event.dataTransfer),
          ),
          setWidget: (name, value) => {
            if (node === undefined) return
            const index = widgetSpecsOf(node).findIndex((spec) => spec.name === name)
            if (index >= 0) setWidgetValue(node.id, index, value)
          },
        }
      }

      /** One node view per type; a later extension does not silently replace an earlier one. */
      function nodeViewOf(node) {
        const view = extensionFeatures.nodeViews.find((item) => item.type === node.type)
        return view === undefined ? null : view
      }

      /** Render an extension's extra node area; a throwing view must not take the canvas down. */
      function renderNodeView(node, view, skin) {
        try {
          return view.render({
            node,
            skin,
            React,
            helpers: extensionHelpers(node),
            setWidget: (name, value) => {
              const index = widgetSpecsOf(node).findIndex((spec) => spec.name === name)
              if (index >= 0) setWidgetValue(node.id, index, value)
            },
            /** The control's current value, so a view can present it its own way. */
            getWidget: (name) => {
              const index = widgetSpecsOf(node).findIndex((spec) => spec.name === name)
              return index < 0 || Array.isArray(node.widgets) !== true ? undefined : node.widgets[index]
            },
            notify: showNotice,
          })
        } catch (error) {
          return h('div', {
            style: { fontSize: '10px', padding: '4px', color: 'var(--dsw-alias-state-error-primary)' },
          }, 'extension: ' + (error instanceof Error ? error.message : String(error)))
        }
      }

      // A reloaded extension is told to close what it opened before the next version runs.
      React.useEffect(() => {
        void loadAdapters()
        return () => {
          extensionLoadVersionRef.current += 1
          const disposers = extensionSessionRef.current.disposers
          extensionSessionRef.current = { version: 0, disposers: [] }
          void disposeExtensionList(disposers)
        }
      }, [loadAdapters])

      // The list feeds both the puzzle menu and the pack loader, so it is read on mount.
      const loadExtensions = React.useCallback(() => {
        const ticket = ++inventoryVersion.current
        return fetch('/node-canvas/extensions', { cache: 'no-store' })
          .then((response) => (response.ok === true ? response.json() : null))
          .then((payload) => {
            if (ticket !== inventoryVersion.current || !Array.isArray(payload?.extensions)) return
            setExtensions(payload.extensions.filter(x => !x.retired))
            setRemovedBuiltins(payload.removedBuiltins ?? [])
          })
          .catch(() => {
            // A Host that does not answer simply leaves the list as it was.
          })
      }, [])

      React.useEffect(() => {
        loadExtensions()
      }, [loadExtensions])

      /** Read a dropped folder (or the dropped files) as `{ path, text }` entries. */
      async function readDroppedFolder(store) {
        const entries = []
        for (const item of Array.from(store.items ?? [])) {
          const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
          if (entry !== null) entries.push(entry)
        }
        if (entries.length === 0) {
          for (const file of Array.from(store.files ?? [])) {
            entries.push({ isFile: true, isDirectory: false, name: file.name, file: (ok, fail) => ok(file) })
          }
        }
        const files = []
        const walk = async (entry, prefix) => {
          if (/^(?:\.|node_modules$|workflows?$|settings\.|credentials?\.|config\.|secrets?\.|data$|outputs?$|logs?$|cache$|storage$)/i.test(entry.name)) return
          if (entry.isFile === true) {
            const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
            if (!/^(?:extension|pack)\.json$|\.(?:m?js|cjs|css|svg|png|jpe?g|webp|gif)$/i.test(file.name)) return
            if (file.size > 512 * 1024 || files.length >= 200) throw new Error(tr('extensions.invalid'))
            if (/\.(?:svg|png|jpe?g|webp|gif)$/i.test(file.name)) {
              files.push({ path: prefix + file.name, artwork: file })
            } else files.push({ path: prefix + file.name, text: await file.text() })
            return
          }
          if (entry.isDirectory !== true) return
          const reader = entry.createReader()
          while (true) {
            const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
            if (!batch.length) break
            for (const child of batch) await walk(child, prefix + entry.name + '/')
          }
        }
        for (const entry of entries) await walk(entry, '')
        if (files.length === 0) throw new Error(tr('extensions.needFiles'))
        const base = entries.length === 1 && entries[0].isDirectory ? entries[0].name + '/' : ''
        const manifest = files.find(f => f.path === base + 'extension.json') ?? files.find(f => f.path === base + 'pack.json')
        const icon = manifest && JSON.parse(manifest.text)?.icon
        const artwork = typeof icon === 'string' ? files.find(f => f.artwork && f.path === base + icon.replace(/^\.\//, '')) : null
        if (artwork) {
          const bytes = new Uint8Array(await artwork.artwork.arrayBuffer())
          let binary = ''
          for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
          artwork.base64 = btoa(binary)
          delete artwork.artwork
        }
        return files.filter(f => !f.artwork)
      }

      async function installExtensionBody(body, creating = false) {
        if (extensionBusy) return
        if (!creating && !window.confirm(tr('extensions.trust'))) return
        setExtensionBusy(true)
        setSettingsError(null)
        try {
          const response = await fetch('/node-canvas/extensions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const payload = await response.json().catch(() => null)
          if (response.ok !== true) throw new Error(payload?.error ?? 'HTTP ' + response.status)
          showNotice(tr('extensions.registered', { name: payload?.extension?.name ?? body.name ?? '' }))
          await loadExtensions()
          selectSettings(payload.extension.id)
          loadPacks()
          await loadAdapters()
        } catch (error) {
          extensionFailure(error)
        } finally {
          setExtensionBusy(false)
        }
      }

      async function registerExtensionPath(value) {
        const target = String(value ?? '').trim()
        if (target === '') {
          setSettingsError(tr('extensions.needPath'))
          return
        }
        await installExtensionBody({ path: target })
      }

      async function changeExtensionRegistration(id, restore = false) {
        if (extensionBusy) return
        setExtensionBusy(true)
        setSettingsError(null)
        try {
          const response = restore
            ? await fetch('/node-canvas/extensions/restore', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }),
              })
            : await fetch('/node-canvas/extensions/' + encodeURIComponent(id), { method: 'DELETE' })
          const result = await response.json()
          if (!response.ok || !result.ok) throw new Error(result.error || 'HTTP ' + response.status)
          await loadExtensions()
          selectSettings(restore ? id : EXTENSIONS_SECTION)
          loadPacks()
          await loadAdapters()
        } catch (error) {
          extensionFailure(error)
        } finally {
          setExtensionBusy(false)
        }
      }

      React.useEffect(() => {
        loadWorkflows()
      }, [loadWorkflows])

      React.useEffect(() => {
        loadPacks()
        return () => { richLoads.current++ }
      }, [loadPacks])

      // The menu owns two bands of the panel. Its geometry is CSS on the page, so a window resize
      // needs no listener here: the browser re-evaluates the calc itself.

      const [, redrawStack] = React.useState(0)
      const layers = nodeStack(activeDoc)
      React.useLayoutEffect(() => {
        viewOffsets.current.clear()
      }, [activeDoc])
      const linkedPorts = React.useMemo(() => {
        const index = new Map()
        for (const link of graph.links) for (const [id, port] of [link.from, link.to]) {
          if (!index.has(id)) index.set(id, new Set())
          index.get(id).add(port)
        }
        return index
      }, [graph.links])
      const drawnHeights = new Map()
      function raiseNodes(ids) {
        if (raiseInStack(docs.active, graphRef.current.nodes, ids)) redrawStack(value => value + 1)
      }

      function select(next, lift = true) {
        if (lift && next.size) {
          const ids = new Set()
          for (const key of next) if (key.startsWith('n:')) ids.add(key.slice(2))
          if (ids.size) raiseNodes(ids)
        }
        selectionRef.current = next
        setSelection(next)
      }

      function applyHistory(next) {
        historyRef.current = next
        setHistory(next)
      }

      function updateGraph(next) {
        // Callers only describe nodes and links; the document-level fields survive the update.
        const merged = { ...graphRef.current, ...next }
        graphRef.current = merged
        docs.active.graph = merged
        setGraph(merged)
      }

      function pushHistory() {
        const current = historyRef.current
        applyHistory({
          past: [...current.past, JSON.stringify(serializeGraph(graphRef.current))].slice(-60),
          future: [],
        })
      }

      function undo() {
        const current = historyRef.current
        if (current.past.length === 0) return
        const snapshot = current.past[current.past.length - 1]
        applyHistory({
          past: current.past.slice(0, -1),
          future: [JSON.stringify(serializeGraph(graphRef.current)), ...current.future],
        })
        updateGraph(normalizeGraph(JSON.parse(snapshot)))
        select(new Set())
        setEditing(null)
        setProps(null)
      }

      function redo() {
        const current = historyRef.current
        if (current.future.length === 0) return
        const snapshot = current.future[0]
        applyHistory({
          past: [...current.past, JSON.stringify(serializeGraph(graphRef.current))],
          future: current.future.slice(1),
        })
        updateGraph(normalizeGraph(JSON.parse(snapshot)))
        select(new Set())
        setEditing(null)
        setProps(null)
      }

      function showNotice(text) {
        // The banner times itself out; the canvas only hands it the text.
        setNotice(text)
      }

      function selectionIds() {
        const nodes = new Set()
        const links = new Set()
        for (const key of selectionRef.current) {
          if (key.startsWith('n:')) nodes.add(key.slice(2))
          else if (key.startsWith('l:')) links.add(key.slice(3))
        }
        return { nodes, links }
      }

      function deleteSelection() {
        const ids = selectionIds()
        if (ids.nodes.size === 0 && ids.links.size === 0) return
        // Above the culling threshold the DOM only holds the visible neighbourhood; say how many
        // deleted nodes the user could not see, instead of letting them disappear silently.
        let offscreen = 0
        const currentGraph = graphRef.current
        const visible = visibleGraph(currentGraph, viewRef.current, shellSize())
        const visibleIds = new Set(visible.nodes.map((node) => node.id))
        for (const id of ids.nodes) {
          if (visibleIds.has(id) !== true) offscreen += 1
        }
        pushHistory()
        const current = graphRef.current
        updateGraph({
          nodes: current.nodes.filter((node) => !ids.nodes.has(node.id)),
          links: current.links.filter((link) => !ids.links.has(link.id)
            && !ids.nodes.has(link.from[0]) && !ids.nodes.has(link.to[0])),
        })
        select(new Set())
        setEditing(null)
        setProps(null)
        if (offscreen > 0) showNotice(tr('notice.deletedOffscreen', { n: offscreen }))
      }

      function selectAll() {
        select(new Set(graphRef.current.nodes.map((node) => 'n:' + node.id)))
      }

      function copySelection() {
        const ids = selectionIds()
        if (ids.nodes.size === 0) return 0
        const current = graphRef.current
        clipRef.current = {
          nodes: clone(current.nodes.filter((node) => ids.nodes.has(node.id))),
          links: clone(current.links.filter((link) => ids.nodes.has(link.from[0]) && ids.nodes.has(link.to[0]))),
        }
        return clipRef.current.nodes.length
      }

      function pasteClipboard(payload, offset) {
        if (payload === null || payload === undefined || payload.nodes.length === 0) return 0
        pushHistory()
        const current = graphRef.current
        const delta = typeof offset === 'number' ? offset : 28
        const map = new Map()
        const nodes = payload.nodes.map((node) => {
          const id = uid('n')
          map.set(node.id, id)
          return { ...clone(node), id, x: node.x + delta, y: node.y + delta }
        })
        const links = payload.links.map((link) => ({
          id: uid('l'),
          from: [map.get(link.from[0]), link.from[1]],
          to: [map.get(link.to[0]), link.to[1]],
        }))
        // The pasted nodes keep the origins they carry, which is what makes the canvas their kind.
        updateGraph({ nodes: [...current.nodes, ...nodes], links: [...current.links, ...links] })
        select(new Set(nodes.map((node) => 'n:' + node.id)))
        return nodes.length
      }

      function duplicateSelection() {
        const ids = selectionIds()
        if (ids.nodes.size === 0) return 0
        const current = graphRef.current
        return pasteClipboard({
          nodes: clone(current.nodes.filter((node) => ids.nodes.has(node.id))),
          links: clone(current.links.filter((link) => ids.nodes.has(link.from[0]) && ids.nodes.has(link.to[0]))),
        }, 28)
      }

      /**
       * Build the node a pack definition describes, centred on `at`. Widget inputs become a
       * socket plus one entry in `widgets`, in declaration order — exactly the positional array
       * ComfyUI writes back. The drag phantom uses the same builder, so it cannot drift.
       */
      /**
       * Snapshot of one widget input, copied onto the node at creation. Nodes own their schema:
       * renaming or removing the pack afterwards changes nothing about an existing node.
       */
      function snapshotWidgetSpec(spec, modelsRoot) {
        return specFromDef(spec, modelsRoot)
      }

      /** Snapshot of a node's image area, when its definition declares one. */
      function snapshotPreview(def, pack) {
        return previewFromDef(def, pack)
      }

      /** A node's own preview snapshot; packs are only consulted for pre-snapshot nodes. */
      function previewOf(node) {
        if (node.preview !== null && node.preview !== undefined
          && typeof node.preview.root === 'string') {
          return node.preview
        }
        const entry = definitionFor(node)
        return entry === undefined ? null : snapshotPreview(entry.def, entry.pack)
      }

      /** The SaveImage prefix a preview should list, taken from the node's own widget value. */
      function previewPrefix(node, preview) {
        if (typeof preview.prefixFrom !== 'string' || preview.prefixFrom === '') return ''
        const at = widgetSpecsOf(node).findIndex((spec) => spec.name === preview.prefixFrom)
        if (at < 0 || Array.isArray(node.widgets) !== true) return ''
        const value = node.widgets[at]
        return value === null || value === undefined ? '' : String(value)
      }

      /** The image area itself: newest file for the prefix, or a hint when there is none. */
      /**
       * Where a preview's files live: a prefix like `SD/foo` saves into the `SD` subfolder, so
       * the listing root moves with it. A prefix still holding placeholders cannot be matched
       * literally, so the whole folder is listed and the run time filters it.
       */
      function previewTarget(preview, prefix) {
        const text = String(prefix ?? '')
        const normalized = text.replace(/\\/g, '/')
        const slash = normalized.lastIndexOf('/')
        const folder = slash < 0 ? '' : normalized.slice(0, slash)
        const base = slash < 0 ? normalized : normalized.slice(slash + 1)
        return {
          root: folder === ''
            ? preview.root
            : preview.root.replace(/[\\/]+$/, '') + '/' + folder,
          prefix: base.includes('%') ? '' : base,
        }
      }

      function renderPreview(node, preview, top, height, skin) {
        const target = previewTarget(preview, previewPrefix(node, preview))
        const key = target.root + '|' + target.prefix
        const all = outputLists[key]
        // Only the newest run's output: files written before it started belong to older runs.
        const run = latestCanvasRun()
        const since = run !== null && run.status !== 'error' ? run.startedAt - 1000 : 0
        const tiles = Array.isArray(all)
          ? (since === 0
              ? all.slice(0, 1)
              : all.filter((file) => typeof file.mtime === 'number' && file.mtime >= since))
          : []
        const style = {
          position: 'absolute',
          left: '15px',
          right: '15px',
          top: top + 'px',
          height: height + 'px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'stretch',
          justifyContent: 'center',
          boxSizing: 'border-box',
          borderRadius: '6px',
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'color-mix(in srgb, var(--dsw-alias-bg-base) 70%, transparent)',
          overflow: 'hidden',
          cursor: 'pointer',
        }
        const refresh = (event) => {
          event.stopPropagation()
          setOutputLists((current) => {
            if (current[key] === undefined) return current
            const next = { ...current }
            delete next[key]
            return next
          })
        }
        const stop = (event) => event.stopPropagation()
        if (tiles.length === 0) {
          return h('div', {
            key: 'preview',
            style,
            title: tr('preview.refresh'),
            onPointerDown: stop,
            onClick: refresh,
          }, h('span', {
            key: 'hint',
            style: { fontSize: '11px', color: skin.muted },
          }, all === undefined ? tr('preview.loading') : tr('preview.empty')))
        }
        // The batch lies side by side; the images share the node's width evenly so all of them
        // stay visible, and widening the node is what makes each one bigger.
        const fileUrl = (name) => '/node-canvas/output-file?root=' + encodeURIComponent(target.root)
          + '&name=' + encodeURIComponent(name)
        return h('div', {
          key: 'preview',
          style: {
            ...style,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'flex-start',
            padding: '4px',
            gap: '4px',
            overflow: 'hidden',
          },
          title: tr('preview.refresh'),
          onPointerDown: stop,
          onClick: refresh,
        }, tiles.map((file) => {
          // The tile shows a thumbnail; clicking opens the viewer at full resolution.
          const source = fileUrl(file.name)
          const thumb = thumbnailUrl(source + '&v=' + (file.mtime ?? 0), () => setThumbTick((value) => value + 1))
          return h('img', {
            key: file.name,
            alt: '',
            draggable: false,
            title: file.name,
            src: thumb.url ?? undefined,
            onClick: (event) => {
              event.stopPropagation()
              setPreviewViewer({ root: target.root, name: file.name })
            },
            style: {
              flex: '1 1 0',
              minWidth: 0,
              height: '100%',
              objectFit: 'contain',
              display: 'block',
              borderRadius: '4px',
              cursor: 'zoom-in',
              background: thumb.url === null
                ? 'color-mix(in srgb, var(--dsw-alias-bg-layer-2) 80%, transparent)'
                : 'transparent',
            },
          })
        }))
      }

      function nodeForType(entry, at) {
        const { def, pack } = entry
        // Sockets stack above the widget rows, so the node is tall enough for both. A multiline
        // control claims six rows by default, like ComfyUI's textarea widget.
        const widgetDefs = (Array.isArray(def.inputs) ? def.inputs : []).filter((spec) => spec.widget === true)
        const multilineCount = widgetDefs.filter((spec) => spec.multiline === true).length
        const sockets = (Array.isArray(def.inputs) ? def.inputs : []).filter((spec) => spec.widget !== true)
        const outputs = Array.isArray(def.outputs) ? def.outputs : []
        const rows = Math.max(
          Math.max(sockets.length, outputs.length)
            + (widgetDefs.length - multilineCount)
            + multilineCount * 6,
          1,
        )
        // The library the node was dragged from is the answer, recorded at creation.
        const origin = originOfPack(pack)
        // The program and its control schema are copied onto the node: from here on the workflow
        // carries what it needs to run, even if the pack is later moved, edited or removed.
        // A node that declares a size gets it; otherwise the library default.
        const width = typeof def.width === 'number' && def.width >= 120 ? def.width : NODE_W
        const declaredHeight = typeof def.height === 'number' && def.height >= 60 ? def.height : 0
        const programSource = typeof def.program?.source === 'string' && def.program.source.trim() !== ''
          ? def.program.source
          : ''
        // A program that imports anything cannot live in a data: URL; keep it a pack reference
        // instead of copying code that would fail the moment it runs.
        const pinnable = programSource !== '' && sourceIsSelfContained(programSource)
        const base = {
          id: uid('n'),
          x: Math.round(at.x - width / 2),
          y: Math.round(at.y - 14),
          w: width,
          h: Math.max(declaredHeight, 2 * BORDER + HEADER_H + rows * PORT_H + PAD_TOP + PAD_BOTTOM),
          title: def.display_name || def.type,
          type: def.type,
          ...(origin === undefined ? {} : { origin }),
          mode: 0,
          widgetStore: {},
          ...(pinnable
            ? { program: { source: programSource }, pinned: true }
            : {}),
          ...(programSource !== '' && pinnable !== true ? { pinSkipped: true } : {}),
          ...(def.concurrency === 'exclusive' || def.concurrency === 'shared'
            ? { concurrency: def.concurrency }
            : {}),
          ...(typeof def.resource === 'string' && def.resource !== ''
            ? { resource: def.resource }
            : {}),
          inputs: [],
          outputs: [],
        }
        return hydrateNode(base, (node) => (node.type === def.type ? { def, pack } : undefined))
      }

      /** Place a node declared by a library pack, centred on `at` (the view centre by default). */
      function createFromType(entry, at) {
        const current = graphRef.current
        const currentView = viewRef.current
        const stagger = (current.nodes.length % 6) * 24
        const area = shellSize()
        const point = at === undefined
          ? {
              x: (area.w / 2 - currentView.x) / currentView.k + stagger,
              y: (area.h / 2 - currentView.y) / currentView.k + stagger,
            }
          : at
        const node = nodeForType(entry, point)
        if (node.pinSkipped === true) {
          // Transient: the honest thing to say once, when the node is created.
          delete node.pinSkipped
          showNotice(tr('notice.pinSkipped'))
        }
        pushHistory()
        updateGraph({
          nodes: [...current.nodes, node],
          links: current.links,
          extra: current.extra,
        })
        select(new Set(['n:' + node.id]))
      }

      function removePort(nodeId, kind, portId) {
        pushHistory()
        const current = graphRef.current
        updateGraph({
          nodes: current.nodes.map((node) => {
            if (node.id !== nodeId) return node
            return kind === 'in'
              ? { ...node, inputs: node.inputs.filter((port) => port.id !== portId) }
              : { ...node, outputs: node.outputs.filter((port) => port.id !== portId) }
          }),
          links: current.links.filter(link => !touchesPort(link, nodeId, portId)),
        })
      }

      function renameNode(nodeId, title) {
        const text = title.trim()
        const current = graphRef.current
        const node = current.nodes.find((item) => item.id === nodeId)
        if (node === undefined || node.title === text) return
        pushHistory()
        updateGraph({
          nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, title: text } : item)),
          links: current.links,
        })
      }

      function openNodeProperties(nodeId) {
        const node = graphRef.current.nodes.find((item) => item.id === nodeId)
        propsDirtyRef.current = false
        setProps({
          nodeId,
          widgetsText: JSON.stringify(node === undefined ? [] : (node.widgets ?? [])),
          widgetsError: null,
        })
      }

      function closeNodeProperties() {
        propsDirtyRef.current = false
        setProps(null)
        focusShell()
      }

      /** One history entry per properties session: the first edit snapshots, the rest ride on it. */
      function beginPropsEdit() {
        if (propsDirtyRef.current === true) return
        pushHistory()
        propsDirtyRef.current = true
      }

      function setNodeTitle(nodeId, title) {
        const current = graphRef.current
        const node = current.nodes.find((item) => item.id === nodeId)
        if (node === undefined || node.title === title) return
        beginPropsEdit()
        updateGraph({
          nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, title } : item)),
          links: current.links,
        })
      }

      /** True while the node still carries the auto-generated "Node N" title. */
      function isDefaultTitle(title) {
        if (title === '') return true
        const base = tr('node.new', { n: '' }).trim()
        if (base === '' || !title.startsWith(base)) return false
        const rest = title.slice(base.length).trim()
        return rest === '' || /^\d+$/.test(rest)
      }

      function setNodeType(nodeId, type) {
        const current = graphRef.current
        const node = current.nodes.find((item) => item.id === nodeId)
        if (node === undefined || node.type === type) return
        beginPropsEdit()
        // naming a node after its class keeps the header meaningful and lets the exporter
        // drop a redundant title field
        const title = isDefaultTitle(node.title) && type.trim() !== '' ? type : node.title
        updateGraph({
          nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, type, title } : item)),
          links: current.links,
        })
      }

      /** Width and height are ComfyUI's body size, so the numbers here are the ones it shows. */
      function setNodeSize(nodeId, bodyWidth, bodyHeight) {
        const current = graphRef.current
        const node = current.nodes.find((item) => item.id === nodeId)
        if (node === undefined) return
        const nextW = typeof bodyWidth === 'number' && Number.isFinite(bodyWidth)
          ? Math.round(clamp(bodyWidth + 2 * BORDER, NODE_MIN_W, NODE_MAX_W))
          : node.w
        const nextH = typeof bodyHeight === 'number' && Number.isFinite(bodyHeight)
          ? Math.round(Math.max(minimumHeight(node), bodyHeight + 2 * BORDER + HEADER_H))
          : nodeHeight(node)
        if (nextW === node.w && nextH === nodeHeight(node)) return
        beginPropsEdit()
        updateGraph({
          nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, w: nextW, h: nextH } : item)),
          links: current.links,
        })
      }

      function setNodeWidgets(nodeId, widgets) {
        const current = graphRef.current
        const node = current.nodes.find((item) => item.id === nodeId)
        if (node === undefined) return
        if (JSON.stringify(node.widgets ?? []) === JSON.stringify(widgets)) return
        beginPropsEdit()
        updateGraph({
          nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, widgets } : item)),
          links: current.links,
        })
      }

      /**
       * Widget values are positional and opaque here, so the field edits the raw array. A valid
       * edit is written to the node immediately — the graph is the only copy, so whatever is in
       * it at export time (not what was imported) is what gets serialised.
       */
      function applyWidgetsText(nodeId, text) {
        const raw = text.trim()
        if (raw === '') {
          setNodeWidgets(nodeId, [])
          return true
        }
        let parsed = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          parsed = null
        }
        if (!Array.isArray(parsed)) return false
        setNodeWidgets(nodeId, parsed)
        return true
      }

      function renamePort(nodeId, kind, portId, name) {
        const text = name.trim()
        if (text === '') return
        const current = graphRef.current
        const node = current.nodes.find((item) => item.id === nodeId)
        if (node === undefined) return
        const list = kind === 'in' ? node.inputs : node.outputs
        const port = list.find((item) => item.id === portId)
        if (port === undefined || port.name === text) return
        pushHistory()
        updateGraph({
          nodes: current.nodes.map((item) => {
            if (item.id !== nodeId) return item
            return kind === 'in'
              ? { ...item, inputs: item.inputs.map((entry) => (entry.id === portId ? { ...entry, name: text } : entry)) }
              : { ...item, outputs: item.outputs.map((entry) => (entry.id === portId ? { ...entry, name: text } : entry)) }
          }),
          links: current.links,
        })
      }

      function renamePortType(nodeId, kind, portId, type) {
        const text = typeof type === 'string' ? type.trim() : ''
        const nextType = text === '' ? WILDCARD_TYPE : text
        const current = graphRef.current
        const node = current.nodes.find((item) => item.id === nodeId)
        if (node === undefined) return
        const list = kind === 'in' ? node.inputs : node.outputs
        const port = list.find((item) => item.id === portId)
        if (port === undefined || port.type === nextType) return
        pushHistory()
        updateGraph({
          nodes: current.nodes.map((item) => {
            if (item.id !== nodeId) return item
            const map = (entry) => (entry.id === portId ? { ...entry, type: nextType } : entry)
            return kind === 'in'
              ? { ...item, inputs: item.inputs.map(map) }
              : { ...item, outputs: item.outputs.map(map) }
          }),
          links: current.links,
        })
      }

      function disconnectPort(nodeId, kind, portId) {
        const current = graphRef.current
        const links = current.links.filter(link => !touchesPort(link, nodeId, portId))
        if (links.length === current.links.length) return
        pushHistory()
        updateGraph({ nodes: current.nodes, links })
      }

      function touchesPort(link, id, port) {
        return (link.from[0] === id && link.from[1] === port) || (link.to[0] === id && link.to[1] === port)
      }

      function canJoin(graph, a, b) {
        if (a.nodeId === b.nodeId && a.portId === b.portId) return false
        return !graph.links.some(link => touchesPort(link, a.nodeId, a.portId) && touchesPort(link, b.nodeId, b.portId))
      }

      function connect(origin, target) {
        const graph = graphRef.current
        if (!canJoin(graph, origin, target)) {
          if (origin.portId !== target.portId || origin.nodeId !== target.nodeId) showNotice(tr('wire.duplicate'))
          return false
        }
        pushHistory()
        updateGraph({ ...graph, links: [...graph.links, { id: uid('l'),
          from: [origin.nodeId, origin.portId], to: [target.nodeId, target.portId] }] })
        return true
      }

      function anchorOf(origin) {
        const node = graphRef.current.nodes.find((item) => item.id === origin.nodeId)
        if (node === undefined) return null
        return portAnchor(node, origin.kind, origin.portId)
      }

      function portAt(gx, gy) {
        const radius = 13 / viewRef.current.k
        const cover = nodeAtPoint({ x: gx, y: gy })
        const minLayer = cover ? layers.get(cover.id) ?? 0 : -1
        let best = null
        let bestDistance = Infinity
        let passedCover = !cover
        for (const node of graphRef.current.nodes) {
          if (node === cover) passedCover = true
          const depth = layers.get(node.id) ?? 0
          if (depth < minLayer || (depth === minLayer && !passedCover)) continue
          for (const kind of ['in', 'out']) {
            const list = kind === 'in' ? node.inputs : node.outputs
            for (const port of list) {
              const anchor = portAnchor(node, kind, port.id)
              if (anchor === null) continue
              const distance = Math.hypot(anchor.x - gx, anchor.y - gy)
              if (distance <= radius && (distance < bestDistance ||
                (distance === bestDistance && depth >= (layers.get(best?.nodeId) ?? 0)))) {
                bestDistance = distance
                best = { nodeId: node.id, kind, portId: port.id }
              }
            }
          }
        }
        return best
      }

      /**
       * Show a graph in the middle of the shell: the whole of it, shrunk when it would not fit, and
       * never enlarged. Opening a workflow goes through here, so a switch never inherits the pan
       * and zoom the previous workflow was left at.
       */
      function focusGraph(graph) {
        const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
        if (nodes.length === 0) {
          setView({ ...viewRef.current, x: 48, y: 48, k: 1 })
          return
        }
        const next = fitViewOf(graph, shellSize())
        if (next === null) return
        setView({ ...viewRef.current, ...next })
      }

      function zoomAt(factor, cx, cy) {
        const current = viewRef.current
        const k = clamp(current.k * factor, ZOOM_MIN, ZOOM_MAX)
        if (k === current.k) return
        const ratio = k / current.k
        setView({ ...current, k, x: cx - (cx - current.x) * ratio, y: cy - (cy - current.y) * ratio })
      }

      async function exportWorkflow() {
        const current = graphRef.current
        if (current.nodes.length === 0) return
        const untyped = current.nodes.filter((node) => typeof node.type !== 'string' || node.type.trim() === '')
        if (untyped.length > 0) {
          showNotice(tr('notice.needType', { n: untyped.length }))
          return
        }
        let workflow
        try {
          workflow = (await convertWire({ graph: serializeGraph(current) })).document
        } catch (error) {
          showNotice(tr('notice.saveFailed', { message: error.message }))
          return
        }
        const text = JSON.stringify(workflow, null, 2)
        const base = currentWorkflow === null ? 'canvas-workflow' : currentWorkflow
        const suggested = base + '-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json'

        if (typeof window.showSaveFilePicker === 'function') {
          try {
            const handle = await window.showSaveFilePicker({
              suggestedName: suggested,
              types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
            })
            const writable = await handle.createWritable()
            await writable.write(text)
            await writable.close()
            showNotice(tr('notice.exported', { n: current.nodes.length }))
            return
          } catch (error) {
            // Cancelling the dialog is not a failure; anything else falls back to a download.
            if (error !== null && error !== undefined && error.name === 'AbortError') return
          }
        }

        const blob = new Blob([text], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = suggested
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
        showNotice(tr('notice.exported', { n: current.nodes.length }))
      }

      /** Null when the name is usable as a workflow name, else the reason. */
      function workflowNameProblem(value) {
        const name = value.trim()
        if (name === '' || name.length > 64) return tr('dialog.invalid')
        if (/[\\/:*?"<>|]/.test(name)) return tr('dialog.invalid')
        if (name.startsWith('.') || name.endsWith('.')) return tr('dialog.invalid')
        return null
      }

      function activateDocument(doc, graph) {
        docs.opening += 1
        const old = docs.active
        if (old !== doc) {
          if (!old.removed && old.graph && (old.name !== null || docs.pending === old)) {
            try { checkpointDraft(old, old.graph) } catch (error) { showNotice(error.message) }
          }
          old.graph = graphRef.current
          old.history = historyRef.current
        }
        docs.active = doc
        doc.graph = graph
        applyHistory(doc.history ?? { past: [], future: [] })
        graphRef.current = graph
        setGraph(graph)
        setCurrentHome(doc.home)
        setCurrentWorkflow(doc.name)
        setBaseline(doc.saved)
        setSaveIssue(doc.blocked ? tr('notice.paused') : '')
        if (doc.saved) storeBaseline(doc.saved)
        else clearBaseline()
        setPendingSource(docs.pending?.home ?? null)
        select(new Set())
        setEditing(null)
        setProps(null)
        setRunDetail(null)
        setRunHover(null)
      }

      function refreshLibrary(home) {
        if (home === 'local') void loadWorkflows()
      }

      // Capture both graph and identity before waiting. No callback may retarget a different tab.
      async function writeWorkflow(name, options) {
        const source = activeDoc
        if (docs.active !== source || source.mutating || source.savingAs) return false
        const home = source.home
        const creating = options?.asCopy === true || source.name === null
        const doc = creating ? docs.record(home, name) : source
        const graph = graphRef.current
        if (creating && (doc === source || doc.saved || docs.queues.has(doc.key))) {
          showNotice(tr('dialog.exists'))
          return false
        }
        if (creating) source.savingAs = true
        const snapshot = { name, home, json: graphSignature(graph) }
        try {
          await docs.enqueue(doc, async () => {
            if (doc.removed || (!creating && name !== doc.name)) throw new Error(tr('notice.conflict'))
            const result = await writeDocument(home, name, graph, creating ? null : doc.revision)
            doc.revision = result?.revision ?? null
            doc.saved = { ...snapshot, revision: doc.revision }
            doc.blocked = false
            if (creating) {
              doc.graph = graph
              if (source.stack) {
                doc.stack = new Map(source.stack)
                doc.stackSource = graph.extra?.__dshComfy?.nodes
                saveStack(doc)
              }
            }
            if (docs.active === source) setSaveIssue('')
            try { checkpointDraft(doc, doc.graph ?? graph) } catch (error) { if (docs.active === doc) setSaveIssue(error.message) }
            if (creating && docs.pending === source) {
              if (graphSignature(source.graph ?? graph) === snapshot.json || docs.active === source) {
                docs.pending = null
                try { localStorage.removeItem(draftKey(source)) } catch {}
                setPendingSource(null)
              }
            }
            if (creating && docs.active === source) activateDocument(doc, source.graph ?? graph)
            else if (docs.active === doc) {
              setBaseline(doc.saved)
              storeBaseline(doc.saved)
            }
          })
          if (options?.auto !== true) showNotice(tr('notice.saved', { name }))
          if (creating || home !== 'local') refreshLibrary(home)
          return true
        } catch (error) {
          if (!creating) {
            doc.blocked = true
            if (docs.active === doc) setSaveIssue(error.message)
          }
          showNotice(tr('notice.saveFailed', { message: error.message }))
          return false
        } finally {
          if (creating) source.savingAs = false
        }
      }

      function autosaveWorkflow(name) {
        if (name === null || activeDoc.home !== 'local' || activeDoc.blocked) return
        return writeWorkflow(name, { auto: true })
      }

      /** Save: overwrite the workflow the canvas came from, or ask for a name the first time. */
      function saveWorkflow() {
        if (graphRef.current.nodes.length === 0) return
        if (currentWorkflow !== null) {
          void writeWorkflow(currentWorkflow)
          return
        }
        setDialog({ mode: 'save', value: '', error: null })
      }

      function saveWorkflowAs() {
        if (graphRef.current.nodes.length === 0) return
        setDialog({ mode: 'saveAs', value: '', error: null })
      }

      async function mutateDocument(home, name, to) {
        const doc = docs.record(home, name)
        if (doc.mutating || doc.savingAs) return
        if (workflowRunState(name, home) === 'running') {
          showNotice(tr('notice.busyDocument'))
          return
        }
        doc.mutating = true
        try {
          await docs.enqueue(doc, async () => {
            if (home !== 'local') throw new Error(tr('notice.homeUnavailable'))
            const expectedRevision = doc.revision ?? (await readDocument(home, name)).revision
            const response = await fetch('/node-canvas/wire/workflows/' + encodeURIComponent(name) + (to ? '/rename' : ''), {
              method: to ? 'POST' : 'DELETE', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ to, expectedRevision }),
            })
            const result = await response.json()
            if (!response.ok) throw new Error(result.error ?? 'HTTP ' + response.status)
            doc.removed = true
            try { localStorage.removeItem(draftKey(doc)) } catch {}
            docs.documents.delete(doc.key)
            docs.opening += 1
            if (to) {
              const next = docs.record(home, to)
              next.revision = result?.revision ?? (await readDocument(home, to)).revision
              next.graph = doc.graph
              if (doc.stack) {
                next.stack = new Map(doc.stack)
                next.stackSource = doc.stackSource
                saveStack(next)
              }
              next.history = doc === docs.active ? historyRef.current : doc.history
              next.saved = doc.saved && { ...doc.saved, name: to, revision: next.revision }
              if (doc === docs.active) activateDocument(next, graphRef.current)
            } else if (doc === docs.active) {
              if (!docs.pending) {
                docs.pending = { ...docs.record(home, null), graph: graphRef.current, history: historyRef.current }
                activateDocument(docs.pending, graphRef.current)
              } else activateDocument(docs.pending, docs.pending.graph)
            }
          })
          refreshLibrary(home)
          setDialog(null)
          if (to) showNotice(tr('notice.renamed', { to }))
          else showNotice(tr('notice.deleted', { name }))
        } catch (error) {
          setDialog((old) => old === null ? null : { ...old, error: error.message })
          showNotice(tr('notice.saveFailed', { message: error.message }))
        } finally { doc.mutating = false }
      }

      function renameWorkflow(from, to) { return mutateDocument('local', from, to) }
      function deleteWorkflow(name) { return mutateDocument('local', name, null) }

      async function submitWorkflowName(value) {
        if (dialog === null) return
        const name = value.trim()
        const problem = workflowNameProblem(name)
        if (problem !== null) {
          setDialog({ ...dialog, value, error: problem })
          return
        }
        if (dialog.mode === 'saveAs' || dialog.mode === 'save') {
          const names = workflows.map(item => item.name)
          if (names.some((item) => item.toLowerCase() === name.toLowerCase())) {
            setDialog({ ...dialog, value, error: tr('dialog.exists') })
            return
          }
        }
        if (dialog.mode === 'rename') {
          if (name === dialog.origin) {
            setDialog(null)
            return
          }
          await renameWorkflow(dialog.origin, name)
          return
        }
        const asCopy = dialog.mode === 'saveAs'
        // A run that had to ask for a name follows the save it asked for, where the document lives.
        const runAfterSave = dialog.runAfterSave === true
        setDialog(null)
        const saved = await writeWorkflow(name, { asCopy })
        if (saved === true && runAfterSave === true) {
          void runWorkflow(name, currentHome)
        }
      }

      /** `idle` | `running` | `error`, taken from the newest run of that workflow. */
      function latestRun(name, home = currentHome) {
        let latest = null
        for (const run of runs) {
          if (run.workflow !== name || (run.home ?? 'local') !== home) continue
          if (latest === null || run.startedAt > latest.startedAt) latest = run
        }
        return latest
      }

      /** The newest run that belongs to this canvas: its temporary run, or its saved workflow. */
      function latestCanvasRun() {
        return currentWorkflow ? latestRun(currentWorkflow, currentHome) : null
      }

      function workflowRunState(name, home = activeSource) {
        const latest = latestRun(name, home)
        if (latest?.status === 'running' || latest?.cleaning) return 'running'
        return latest?.status === 'error' ? 'error' : 'idle'
      }

      /**
       * Compile a canvas document into the executor's prompt: one entry per node, links as
       * `[sourceId, outputSlot]`, widgets by name, and the node's own program when it has one.
       */
      function toPrompt(graph, remote = false) {
        // Resolve modes before compiling either backend. Never guess which side effect to run.
        const original = new Map(graph.nodes.map((node) => [node.id, node]))
        const incomingLinks = new Map()
        const linkKey = (pair) => JSON.stringify(pair)
        for (const link of graph.links) {
          const key = linkKey(link.to)
          const output = original.get(link.from[0])?.outputs.find((p) => p.id === link.from[1])
          const input = original.get(link.to[0])?.inputs.find((p) => p.id === link.to[1])
          if (!output || !input || incomingLinks.has(key) || !compatible(output.type, input.type)) {
            throw new Error(tr('notice.invalidLink', { name: link.id ?? key }))
          }
          incomingLinks.set(key, link)
        }
        const nodes = graph.nodes.filter((node) => node.mode !== 2 && node.mode !== 4)
        if (!nodes.length) throw new Error(tr('notice.noActiveNodes'))
        const links = []
        for (const target of nodes) {
          if (new Set(target.inputs.map((p) => p.name)).size !== target.inputs.length) {
            throw new Error(tr('notice.duplicateInput', { name: target.title || target.type }))
          }
          for (const port of target.inputs) {
            let link = incomingLinks.get(linkKey([target.id, port.id]))
            if (!link) continue
            const visited = new Set()
            let source = original.get(link.from[0])
            while (source.mode === 4) {
              const out = source.outputs.find((p) => p.id === link.from[1])
              const choices = source.inputs.filter((p) => compatible(p.type, out.type) && incomingLinks.has(linkKey([source.id, p.id])))
              const exact = choices.filter((p) => p.name === out.name)
              const via = exact.length === 1 ? exact[0] : choices.length === 1 ? choices[0] : null
              if (!via || visited.has(source.id)) throw new Error(tr('notice.bypassAmbiguous', { name: source.title || source.type }))
              visited.add(source.id)
              link = incomingLinks.get(linkKey([source.id, via.id]))
              source = original.get(link.from[0])
            }
            if (source.mode === 2) throw new Error(tr('notice.mutedSource', { name: target.title || target.type }))
            const output = source.outputs.find((p) => p.id === link.from[1])
            if (!compatible(output.type, port.type)) throw new Error(tr('notice.invalidLink', { name: target.title || target.type }))
            links.push({ from: link.from, to: [target.id, port.id] })
          }
        }
        graph = { nodes, links }
        const ids = new Map()
        graph.nodes.forEach((node, index) => ids.set(node.id, String(index + 1)))
        const byId = new Map(graph.nodes.map((node) => [node.id, node]))
        const incoming = new Map()
        for (const link of graph.links) {
          let ports = incoming.get(link.to[0])
          if (ports === undefined) {
            ports = new Map()
            incoming.set(link.to[0], ports)
          }
          ports.set(link.to[1], link)
        }
        const outputSlots = new Map()
        for (const node of graph.nodes) {
          node.outputs.forEach((port, index) => outputSlots.set(node.id + '\u0000' + port.id, index))
        }
        const prompt = {}
        for (const node of graph.nodes) {
          if (typeof node.type !== 'string' || node.type.trim() === '') {
            throw new Error(tr('notice.needType', { n: 1 }))
          }
          const inputs = {}
          for (const port of node.inputs) {
            const link = incoming.get(node.id)?.get(port.id)
            if (link === undefined) continue
            const source = byId.get(link.from[0])
            if (source === undefined) continue
            const slot = outputSlots.get(source.id + '\u0000' + link.from[1])
            if (slot === undefined) continue
            inputs[port.name] = [ids.get(source.id), slot]
          }
          const linkInputs = Object.keys(inputs)
          for (const spec of widgetSpecsOf(node)) {
            if (inputs[spec.name] !== undefined) continue
            const value = Array.isArray(node.widgets) ? node.widgets[spec.index] : undefined
            if (value === null || value === undefined) continue
            inputs[spec.name] = value
          }
          const entry = definitionFor(node)
          const programSource = typeof node.program?.source === 'string' && node.program.source.trim() !== ''
            ? node.program.source
            : ''
          // Packs may still be in flight; only refuse a type once the definitions are known.
          if (entry === undefined && programSource === '' && libraries.size > 0) {
            throw new Error(tr('notice.unknownType', { type: node.type.trim() }))
          }
          const concurrency = node.concurrency === 'exclusive' || node.concurrency === 'shared'
            ? node.concurrency
            : entry?.def.concurrency
          const exclusive = concurrency === 'exclusive'
          const resource = typeof node.resource === 'string' && node.resource !== ''
            ? node.resource
            : entry?.def.resource
          prompt[ids.get(node.id)] = {
            class_type: node.type.trim(),
            inputs,
            ...(remote ? {} : { linkInputs }),
          }
          if (remote) continue
          Object.assign(prompt[ids.get(node.id)], {
            // Execution identity: the pack this node came from. Two packs may share a type name,
            // and the program belongs to the one the node was dragged out of.
            ...(entry === undefined || entry.pack === undefined || typeof entry.pack.id !== 'string'
              ? {}
              : { pack: entry.pack.id }),
            // The canvas id travels with the prompt, so a live run can say which node it is on.
            canvasId: node.id,
            // Concurrency is declared once, in the pack; the workflow does not copy it.
            ...(exclusive
              ? {
                  concurrency: 'exclusive',
                  ...(typeof resource === 'string' && resource !== '' ? { resource } : {}),
                }
              : {}),
            // An inline program still wins, for a node that pins its own version.
            ...(programSource === '' ? {} : { program: { source: programSource } }),
          })
        }
        return prompt
      }

      /** A label may be given once per language; the one the canvas speaks wins. */
      function settingsText(value) {
        if (typeof value === 'string') return value
        if (value !== null && typeof value === 'object') {
          const chinese = prefersChinese()
          return String(value[chinese ? 'zh' : 'en'] ?? value.en ?? value.zh ?? '')
        }
        return ''
      }

      // A slash cannot occur in a registered extension ID.
      const CORE_SECTION = '/general'
      const EXTENSIONS_SECTION = '/extensions'

      /** The kernel's own settings: they exist whether or not any extension does. */
      function coreSection() {
        return {
          id: CORE_SECTION,
          core: true,
          name: tr('settings.general'),
          icon: null,
          settings: [],
        }
      }

      function settingsSections() {
        return [coreSection(), { id: EXTENSIONS_SECTION, name: tr('extensions.manage'), tools: true, settings: [] },
          ...extensions.filter(item => !item.retired)]
      }

      function settingsSection(id) {
        return settingsSections().find((item) => item.id === id) ?? null
      }

      function selectSettings(id) {
        setSettingsDraft({})
        setSettingsFieldErrors({})
        setSettingsBusy(false)
        setSettingsError(null)
        setSettingsDialog({ id })
      }

      function openSettings(id = CORE_SECTION) {
        setExtensionHover(null)
        setExtensionMenu(false)
        selectSettings(id)
        loadExtensions()
      }

      function closeSettings() {
        setSettingsDialog(null)
        setSettingsDraft({})
        setSettingsFieldErrors({})
        setSettingsError(null)
      }

      // Updating extension status must not reset edited fields on the current page.
      const settingsSectionItem = settingsDialog && settingsSection(settingsDialog.id)
      const fieldOwner = settingsSectionItem?.present !== false && settingsSectionItem?.settings?.length ? settingsSectionItem.id : null
      React.useEffect(() => {
        if (!fieldOwner) return undefined
        const section = settingsSectionItem
        let cancelled = false
        setSettingsBusy(true)
        fetch('/node-canvas/extensions/settings?id=' + encodeURIComponent(section.id), { cache: 'no-store' })
          .then(response => { if (!response.ok) throw new Error('HTTP ' + response.status); return response.json() })
          .then((payload) => {
            if (cancelled) return
            const stored = payload !== null && payload.values !== null && typeof payload.values === 'object' ? payload.values : {}
            const draft = {}
            for (const field of section.settings) {
              const value = stored[field.key]
              draft[field.key] = value !== undefined
                ? value
                : (field.default !== undefined ? field.default : (field.type === 'boolean' ? false : ''))
            }
            setSettingsDraft(draft)
            setSettingsFieldErrors({})
            setSettingsError(null)
          })
          .catch(() => {
            if (cancelled !== true) setSettingsError(tr('settings.failed'))
          })
          .finally(() => {
            if (cancelled !== true) setSettingsBusy(false)
          })
        return () => {
          cancelled = true
        }
      }, [fieldOwner])

      /** One field against the rules its manifest declared; null when it passes. */
      async function validateSettingsField(field, value) {
        const rules = field.validate ?? {}
        const text = value === undefined || value === null ? '' : String(value)
        if (rules.required === true && text.trim() === '') return tr('settings.errRequired')
        if (typeof rules.pattern === 'string' && text !== '') {
          try {
            if (new RegExp(rules.pattern).test(text) !== true) return tr('settings.errPattern')
          } catch {
            // A broken pattern is ignored; the Host already refused to hand one over.
          }
        }
        if (typeof rules.min === 'number' && text !== '' && Number(text) < rules.min) {
          return tr('settings.errMin', { min: rules.min })
        }
        if (typeof rules.max === 'number' && text !== '' && Number(text) > rules.max) {
          return tr('settings.errMax', { max: rules.max })
        }
        if ((rules.path === 'directory' || rules.path === 'file') && text.trim() !== '') {
          try {
            const response = await fetch('/node-canvas/probe-path?path=' + encodeURIComponent(text.trim()), { cache: 'no-store' })
            const payload = response.ok === true ? await response.json() : null
            if (payload !== null && payload.exists !== true) return tr('settings.errMissing')
            if (payload !== null && rules.path === 'directory' && payload.isDirectory !== true) {
              return tr('settings.errNotDirectory')
            }
            if (payload !== null && rules.path === 'file' && payload.isFile !== true) {
              return tr('settings.errNotFile')
            }
          } catch {
            // An unreachable Host must not stop a save; the file is still written.
          }
        }
        return null
      }

      /** Read one folder for the picker; an empty path lists the drives. */
      async function loadPicker(target) {
        setSettingsPicker((current) => (current === null ? current : { ...current, loading: true, error: null }))
        try {
          const response = await fetch('/node-canvas/list-dir?path=' + encodeURIComponent(target), { cache: 'no-store' })
          const payload = await response.json().catch(() => null)
          if (response.ok !== true || payload?.ok !== true) throw new Error(payload?.error ?? 'HTTP ' + response.status)
          setSettingsPicker((current) => (current === null ? current : {
            ...current,
            loading: false,
            path: typeof payload.path === 'string' ? payload.path : target,
            parent: typeof payload.parent === 'string' ? payload.parent : null,
            entries: Array.isArray(payload.entries) ? payload.entries : [],
            selected: typeof payload.selected === 'string' ? payload.selected : null,
          }))
        } catch (error) {
          setSettingsPicker((current) => (current === null ? current : { ...current, loading: false, error: error.message }))
        }
      }

      function openSettingsPicker(field) {
        const value = settingsDraft[field.key]
        setSettingsPicker({
          key: field.key,
          kind: field.pick === 'file' ? 'file' : 'directory',
          label: settingsText(field.label ?? field.key),
          path: typeof value === 'string' ? value : '',
          parent: null,
          entries: [],
          selected: null,
          loading: true,
          error: null,
        })
        void loadPicker(typeof value === 'string' ? value : '')
      }

      function applyPickedPath(value) {
        if (settingsPicker === null) return
        const key = settingsPicker.key
        setSettingsDraft((draft) => ({ ...draft, [key]: value }))
        setSettingsFieldErrors((errors) => {
          const next = { ...errors }
          delete next[key]
          return next
        })
        setSettingsPicker(null)
      }

      function confirmPicker() {
        if (settingsPicker === null) return
        if (settingsPicker.kind === 'file') {
          if (settingsPicker.selected !== null) applyPickedPath(settingsPicker.selected)
          return
        }
        if (settingsPicker.path !== '') applyPickedPath(settingsPicker.path)
      }

      /** The native picker when the desktop app has one, the canvas' own folder list otherwise. */
      async function browseSettingsField(field) {
        const current = settingsDraft[field.key]
        try {
          const probe = await fetch('/node-canvas/pick-path', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ probe: true }),
          }).then((response) => (response.ok === true ? response.json() : null))
          if (probe?.available !== true) {
            openSettingsPicker(field)
            return
          }
          const response = await fetch('/node-canvas/pick-path', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              kind: field.pick === 'file' ? 'file' : 'directory',
              title: settingsText(field.label ?? field.key),
              defaultPath: typeof current === 'string' ? current : '',
            }),
          })
          const payload = await response.json().catch(() => null)
          if (response.ok !== true || payload?.ok !== true) {
            openSettingsPicker(field)
            return
          }
          if (payload.canceled === true) return
          if (typeof payload.value !== 'string' || payload.value === '') {
            openSettingsPicker(field)
            return
          }
          applyPickedPath(payload.value)
        } catch {
          openSettingsPicker(field)
        }
      }

      /** Write the form back into the extension's folder; its host module picks it up next call. */
      async function saveSettings() {
        if (settingsDialog === null) return
        const section = settingsSection(settingsDialog.id)
        if (!fieldOwner || settingsBusy || extensionBusy) return
        const values = {}
        for (const field of section.settings) {
          const raw = settingsDraft[field.key]
          if (field.type === 'boolean') values[field.key] = raw === true
          else if (field.type === 'number') {
            const number = Number(raw)
            values[field.key] = Number.isFinite(number) ? number : 0
          } else {
            values[field.key] = raw === undefined || raw === null ? '' : String(raw)
          }
        }
        const fieldErrors = {}
        for (const field of section.settings) {
          const problem = await validateSettingsField(field, values[field.key])
          if (problem !== null) fieldErrors[field.key] = problem
        }
        if (Object.keys(fieldErrors).length > 0) {
          setSettingsFieldErrors(fieldErrors)
          setSettingsError(null)
          return
        }
        setSettingsFieldErrors({})
        setSettingsBusy(true)
        setSettingsError(null)
        try {
          const response = await fetch('/node-canvas/extensions/settings?id=' + encodeURIComponent(section.id), {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ values }),
          })
          const payload = await response.json().catch(() => null)
          if (response.ok !== true || payload?.ok !== true) {
            throw new Error(payload?.error ?? 'HTTP ' + response.status)
          }
          closeSettings()
          showNotice(tr('settings.saved'))
        } catch (error) {
          setSettingsError(tr('settings.failedReason', { message: error.message }))
        } finally {
          setSettingsBusy(false)
        }
      }

      function sourceLabelOf(node) {
        return definitionFor(node)?.pack.sources?.join(' · ') || ''
      }

      async function runWorkflow(name, home = 'local') {
        const doc = docs.record(home, name)
        if (docs.running.has(doc.key) || doc.mutating) return
        docs.running.add(doc.key)
        try {
          const previous = latestRun(name, home)
          if (previous?.cleaning || previous?.cancelling) throw new Error(tr('notice.busyDocument'))
          if (previous?.status === 'running') {
            const response = await fetch('/node-canvas/run/' + previous.id + '/cancel', { method: 'POST' })
            if (!response.ok || !(await response.json()).cancelled) throw new Error(tr('notice.busyDocument'))
            await runController.refreshRuns()
            return
          }
          if (doc.blocked || (!doc.graph && readDraft(doc))) throw new Error(tr('notice.saveFirst'))
          if (doc === docs.active && graphSignature(graphRef.current) !== doc.saved?.json) {
            if (!await writeWorkflow(name)) return
          }
          await docs.queues.get(doc.key)
          if (doc.removed || doc.blocked && doc.saved?.json !== graphSignature(doc.graph)) throw new Error(tr('notice.conflict'))
          if (doc.graph && doc.saved?.json !== graphSignature(doc.graph)) throw new Error(tr('notice.saveFirst'))
          const file = await readDocument(home, name)
          if (doc.graph && doc.revision && doc.revision !== file.revision) throw new Error(tr('notice.conflict'))
          const response = await fetch('/node-canvas/run', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workflow: name, home, revision: file.revision }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? 'HTTP ' + response.status)
          await runController.refreshRuns()
        } catch (error) {
          showNotice(tr('notice.runFailed', { message: error.message }))
        } finally { docs.running.delete(doc.key) }
      }

      function cancelRunHide() {
        if (runHideTimerRef.current !== 0) {
          clearTimeout(runHideTimerRef.current)
          runHideTimerRef.current = 0
        }
      }

      function scheduleRunHide() {
        cancelRunHide()
        runHideTimerRef.current = setTimeout(() => {
          runHideTimerRef.current = 0
          setRunHover(null)
        }, 180)
      }

      /** A name that is free in a library: the same one, or the first numbered copy of it. */
      /** Whether any loaded pack declares this type; a document using a type none do has holes. */
      function typeKnown(type) {
        for (const types of libraries.values()) {
          if (types.has(type) === true) return true
        }
        return false
      }

      function readingOf(item) {
        return Array.isArray(item.types) && item.types.some(type => !typeKnown(type)) ? 'missing' : 'local'
      }

      /** Read one stored document, wherever its library keeps it. */
      async function readDocument(home, name) {
        if (home !== 'local') throw new Error(tr('notice.homeUnavailable'))
        const response = await fetch('/node-canvas/wire/workflows/' + encodeURIComponent(name), { cache: 'no-store' })
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return await response.json()
      }

      async function writeDocument(home, name, graph, expectedRevision) {
        if (home !== 'local') throw new Error(tr('notice.homeUnavailable'))
        const response = await fetch('/node-canvas/wire/workflows/' + encodeURIComponent(name), {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ graph: serializeGraph(graph), home, expectedRevision }),
        })
        const result = await response.json()
        if (!response.ok) throw new Error(response.status === 409 ? tr('notice.conflict') : result.error ?? 'HTTP ' + response.status)
        return result
      }

      /** Load a registered source's library; a source that fails answers with none. */
      /** A document with nothing in it, and nothing about it carried over from the last one. */
      function emptyDocument() {
        return { nodes: [], links: [], groups: [], extra: {}, config: {} }
      }

      function beginDraft(home, graph) {
        if (docs.pending?.graph?.nodes.length || docs.pending?.savingAs) {
          showNotice(tr('notice.pendingExists'))
          return false
        }
        const doc = { ...docs.record(home, null), graph, history: null, saved: null }
        docs.pending = doc
        activateDocument(doc, graph)
        focusGraph(graph)
        return true
      }

      function startPendingWorkflow() {
        setNewWorkflowAsk(false)
        if (docs.active !== activeDoc || !beginDraft('local', emptyDocument())) return
        showNotice(tr('notice.newWorkflow'))
      }


      function openPendingWorkflow() {
        if (!docs.pending || docs.pending === docs.active) return
        activateDocument(docs.pending, docs.pending.graph)
        focusGraph(graphRef.current)
      }

      function discardPendingWorkflow() {
        const pending = docs.pending
        if (!pending || pending.savingAs) return
        docs.pending = null
        try { localStorage.removeItem(draftKey(pending)) } catch {}
        setPendingSource(null)
        if (docs.active === pending) {
          docs.documents.delete(pending.key)
          activateDocument(docs.record('local', null), emptyDocument())
          if (localStorage.getItem(STORE_KEY) === draftKey(pending)) clearDraft()
        }
      }

      /**
       * Running needs a file. An unnamed workflow is therefore named and saved first, and the run
       * follows that save, so the click still means what it said.
       */
      function askToSavePending() {
        if (!docs.pending) return
        if (docs.active !== docs.pending) openPendingWorkflow()
        if (graphRef.current.nodes.length === 0) {
          showNotice(tr('notice.emptyWorkflow'))
          return
        }
        setDialog({
          mode: 'save',
          value: '',
          error: null,
          hint: tr('dialog.unsavedRun'),
          runAfterSave: true,
        })
      }

      async function openWorkflow(name, home) {
        const from = home ?? 'local'
        const doc = docs.record(from, name)
        if (doc.mutating) return
        const token = ++docs.opening
        try {
          if (doc === docs.active) return
          const recover = !doc.graph && readDraft(doc)
          if (recover) {
            doc.graph = recover.graph
            doc.revision = recover.revision ?? null
            doc.blocked = true
            showNotice(tr('notice.draftRestored'))
          }
          const dirty = doc.graph && doc.saved?.json !== graphSignature(doc.graph)
          if (!dirty && !docs.queues.has(doc.key)) {
            const file = await readDocument(from, name)
            if (token !== docs.opening || doc.removed) return
            const next = file.hydrated ? file.graph : normalizeGraph(file.graph)
            if (doc.revision !== file.revision) doc.history = null
            doc.graph = next
            doc.revision = file.revision
            doc.saved = { name, home: from, revision: file.revision, json: graphSignature(next) }
            doc.blocked = false
          }
          if (!doc.graph) throw new Error(tr('notice.busyDocument'))
          activateDocument(doc, doc.graph)
          focusGraph(doc.graph)
        } catch (error) {
          showNotice(tr('notice.openFailed', { message: error.message }))
        }
      }

      function openImportedGraph(graph, sourceId) {
        if (!beginDraft('local', graph)) return
        showNotice(tr('notice.imported', { n: graph.nodes.length }))
        focusGraph(graph)
      }

      /** The local library's import: any file format the canvas itself can read. */
      async function convertWire(body) {
        const response = await fetch('/node-canvas/document', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
        const result = await response.json()
        if (!result.ok) throw new Error(result.error || tr('notice.badFile'))
        return result
      }

      async function localImporter(file) {
        const parsed = JSON.parse(file.text)
        let document = parsed
        if (parsed?.format !== 'canvas-wire') {
          document = null
          for (const adapter of adapters) {
            document = await adapter.parse(parsed, adapterContext())
            if (document != null) break
          }
          if (!document) throw new Error(tr('notice.badFile'))
        }
        const { graph } = await convertWire({ document })
        return { graph: hydrateGraph(normalizeGraph(graph), definitionFor) }
      }

      function importerOf() { return localImporter }

      /** The top-most node whose box holds this graph point, if any. */
      function nodeAtPoint(point) {
        let top = null
        for (const node of graphRef.current.nodes) {
          if (point.x < node.x || point.x > node.x + node.w) continue
          if (point.y < node.y || point.y > node.y + (drawnHeights.get(node.id) ?? nodeHeight(node))) continue
          if (!top || (layers.get(node.id) ?? 0) >= (layers.get(top.id) ?? 0)) top = node
        }
        return top
      }

      /** A file dragged over the panel: say it can be dropped, without hijacking other drags. */
      function canvasDragOver(event) {
        const types = Array.from(event.dataTransfer?.types ?? [])
        if (types.includes('Files') !== true) return
        event.preventDefault()
        if (event.dataTransfer !== null && event.dataTransfer !== undefined) event.dataTransfer.dropEffect = 'copy'
      }

      /**
       * A file dropped on the panel goes to the node under the pointer, if that node's view accepts
       * files. The panel takes the drop because a drop on a node's inner element is not delivered
       * reliably in this shell, while the panel's own surface always sees it.
       */
      function canvasDrop(event) {
        const files = filesOfTransfer(event.dataTransfer)
        if (files.length === 0) return
        event.preventDefault()
        const node = nodeAtPoint(toGraphPoint(event))
        if (node === null) return
        const view = nodeViewOf(node)
        if (view === null || typeof view.onFiles !== 'function') return
        const widgetIndex = (name) => widgetSpecsOf(node).findIndex((spec) => spec.name === name)
        void (async () => {
          try {
            const paths = await hostPathsOf(files)
            view.onFiles(paths, {
              node,
              notify: showNotice,
              setWidget: (name, value) => {
                const index = widgetIndex(name)
                if (index >= 0) setWidgetValue(node.id, index, value)
              },
              getWidget: (name) => {
                const index = widgetIndex(name)
                return index < 0 || Array.isArray(node.widgets) !== true ? undefined : node.widgets[index]
              },
            })
          } catch (error) {
            showNotice('读取文件失败：' + (error instanceof Error ? error.message : String(error)))
          }
        })()
      }

      /** The files a drag carries: some platforms fill `files`, others only `items`. */
      function filesOfTransfer(transfer) {
        if (transfer === null || transfer === undefined) return []
        const direct = Array.from(transfer.files ?? [])
        if (direct.length > 0) return direct
        const files = []
        for (const item of Array.from(transfer.items ?? [])) {
          if (item === null || item === undefined || item.kind !== 'file') continue
          const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null
          if (file !== null) files.push(file)
        }
        return files
      }

      /** Ask for one workflow file: the browser hands over its text, never its path. */
      function pickWorkflowFile(sourceId) {
        const importer = importerOf(sourceId)
        if (importer === null) return
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.json,application/json'
        input.style.display = 'none'
        input.addEventListener('change', () => {
          const file = input.files !== null && input.files.length > 0 ? input.files[0] : null
          input.remove()
          if (file === null) return
          const reader = new FileReader()
          reader.onload = () => {
            void runImport(importer, sourceId, {
              name: file.name.replace(/\.json$/i, ''),
              text: String(reader.result),
            })
          }
          reader.readAsText(file)
        })
        document.body.appendChild(input)
        input.click()
      }

      /** Hand the file to the source, then open whatever graph it made of it. */
      async function runImport(importer, sourceId, file) {
        let result
        try {
          result = await importer(file)
        } catch (error) {
          showNotice(tr('notice.openFailed', { message: error.message }))
          return
        }
        const graph = result === null || result === undefined ? null : result.graph
        if (graph === null || graph === undefined
          || (Array.isArray(graph.nodes) !== true && Array.isArray(graph.links) !== true)) {
          showNotice(tr('notice.badFile'))
          return
        }
        if (graph.nodes.length === 0 && graph.links.length === 0) {
          showNotice(tr('notice.badFile'))
          return
        }
        openImportedGraph(graph, sourceId)
      }

      function toShellPoint(event) {
        const rect = shellRef.current.getBoundingClientRect()
        return { x: event.clientX - rect.left, y: event.clientY - rect.top }
      }

      function toGraphPoint(event) {
        const point = toShellPoint(event)
        const current = viewRef.current
        return { x: (point.x - current.x) / current.k, y: (point.y - current.y) / current.k }
      }

      function capture(event) {
        const shell = shellRef.current
        if (shell !== null && typeof shell.setPointerCapture === 'function') {
          try {
            shell.setPointerCapture(event.pointerId)
          } catch {
            // The pointer can be gone before the browser grants the capture.
          }
        }
      }

      function focusShell() {
        shellRef.current?.focus({ preventScroll: true })
      }

      /**
       * True when the press started inside a node view. The canvas captures the pointer on press,
       * which makes the following click belong to the capture target; a view's buttons and inputs
       * would never see it. Such presses are left entirely to the view.
       */
      function pressInView(event) {
        if (typeof Element === 'undefined') return false
        const target = event.target
        if (target instanceof Element !== true) return false
        if (target.closest('[data-wire-drag]') && !target.closest('input,select,button,textarea,a,[contenteditable]')) return false
        return target.closest('[data-nc-view]') !== null
      }

      function onShellPointerDown(event) {
        if (pressInView(event)) return
        if (event.button === 2) {
          // Right button: a click still opens the menu, but a press that moves turns into a
          // marquee, so the gesture is decided on move, not here.
          setMenu(null)
          setComboMenu(null)
          comboAnchorRef.current = null
          setDialog(null)
          setExtensionMenu(false)
          setExtensionHover(null)
          focusShell()
          capture(event)
          rightDraggedRef.current = false
          dragRef.current = { kind: 'right', cx0: event.clientX, cy0: event.clientY }
          return
        }
        setMenu(null)
        setComboMenu(null)
        comboAnchorRef.current = null
        setDialog(null)
        setExtensionMenu(false)
        setExtensionHover(null)
        focusShell()
        capture(event)
        if (event.button === 0 && (event.ctrlKey || event.metaKey)) {
          const origin = toGraphPoint(event)
          dragRef.current = {
            kind: 'marquee',
            origin,
            base: event.shiftKey ? new Set(selectionRef.current) : new Set(),
          }
          setMarquee({ x: origin.x, y: origin.y, w: 0, h: 0 })
          return
        }
        // Promote the sheet for the length of the pan: the browser then moves one cached raster
        // instead of repainting every node, link and grid dot once per frame.
        const panLayer = graphLayerRef.current
        if (panLayer !== null) panLayer.style.willChange = 'transform'
        dragRef.current = {
          kind: 'pan',
          cx0: event.clientX,
          cy0: event.clientY,
          vx0: viewRef.current.x,
          vy0: viewRef.current.y,
          moved: false,
        }
      }

      /**
       * Redraw the overview's viewport box for a view that is not committed yet. Called by the pan
       * and by the resize observer, both of which move the canvas without a React render.
       */
      function paintMinimapBox(x, y, k) {
        const rect = viewportRectRef.current
        const geometry = miniGeomRef.current
        if (rect === null || geometry === null) return
        const { w: width, h: height } = shellSize()
        const scale = geometry.scale
        rect.setAttribute('x', String(geometry.ox + (-x / k) * scale))
        rect.setAttribute('y', String(geometry.oy + (-y / k) * scale))
        rect.setAttribute('width', String(Math.max(4, (width / k) * scale)))
        rect.setAttribute('height', String(Math.max(4, (height / k) * scale)))
      }

      /** Keep a minimap node aligned with an imperative graph drag in the same animation frame. */
      function paintMinimapNodePosition(id, x, y) {
        const rect = miniNodesRef.current.get(id)
        const geometry = miniGeomRef.current
        if (rect === undefined || geometry === null) return
        rect.setAttribute('x', String(geometry.ox + x * geometry.scale))
        rect.setAttribute('y', String(geometry.oy + y * geometry.scale))
      }

      /**
       * Move the graph under the pointer without a React render. A pan touches one transform on
       * the graph layer (grid included) and the overview's viewport box — rebuilding the whole
       * graph on every pointermove is what made the drag trail the cursor.
       */
      function applyPan(dx, dy) {
        const current = viewRef.current
        const layer = graphLayerRef.current
        if (layer !== null) {
          layer.style.transform = 'translate(' + dx + 'px, ' + dy + 'px)'
        }
        paintMinimapBox(current.x + dx, current.y + dy, current.k)
        // The grid sheet travels with the layer, so only the overview box needs updating here.
      }

      function finishPan(drag) {
        if (drag.frame !== undefined) {
          cancelAnimationFrame(drag.frame)
          drag.frame = undefined
        }
        const layer = graphLayerRef.current
        if (layer !== null) {
          layer.style.transform = ''
          layer.style.willChange = ''
        }
        if (drag.moved !== true) {
          select(new Set())
          return
        }
        // Commit once, in the same tick, so React re-renders at the final offset before paint.
        setView({
          ...viewRef.current,
          x: drag.vx0 + (drag.dx === undefined ? 0 : drag.dx),
          y: drag.vy0 + (drag.dy === undefined ? 0 : drag.dy),
        })
      }

      /**
       * Move the selected nodes on the DOM: a transform per node, a new path per link. React is told
       * once, on release, so a drag never re-renders the canvas or lays the graph out again.
       */
      function dragSelectionTo(drag, dx, dy) {
        if (drag.parts === undefined) {
          const layer = graphLayerRef.current
          const nodes = new Map()
          const paths = new Map()
          if (layer !== null) {
            for (const item of layer.querySelectorAll('[data-node-id]')) {
              nodes.set(item.getAttribute('data-node-id'), item)
            }
            for (const item of layer.querySelectorAll('[data-link-id]')) {
              const id = item.getAttribute('data-link-id')
              const list = paths.get(id)
              if (list === undefined) paths.set(id, [item])
              else list.push(item)
            }
          }
          const moving = new Set(drag.ids)
          const byId = new Map(graphRef.current.nodes.map((node) => [node.id, node]))
          const links = []
          for (const link of graphRef.current.links) {
            const fromMoves = moving.has(link.from[0])
            const toMoves = moving.has(link.to[0])
            if (fromMoves !== true && toMoves !== true) continue
            const els = paths.get(link.id)
            if (els === undefined) continue
            const fromNode = byId.get(link.from[0])
            const toNode = byId.get(link.to[0])
            if (fromNode === undefined || toNode === undefined) continue
            const from = portAnchor(fromNode, 'out', link.from[1])
            const to = portAnchor(toNode, 'in', link.to[1])
            if (from === null || to === null) continue
            links.push({ els, from, to, fromMoves, toMoves })
          }
          for (const id of drag.ids) {
            const item = nodes.get(id)
            if (item !== undefined) item.style.willChange = 'transform'
          }
          drag.parts = { nodes, links }
        }
        for (const id of drag.ids) {
          const item = drag.parts.nodes.get(id)
          if (item !== undefined) item.style.transform = 'translate(' + dx + 'px, ' + dy + 'px)'
          const start = drag.starts.get(id)
          if (start !== undefined) paintMinimapNodePosition(id, start.x + dx, start.y + dy)
        }
        for (const link of drag.parts.links) {
          const from = { ...link.from, top: link.from.top + (link.fromMoves ? dy : 0),
            x: link.from.x + (link.fromMoves === true ? dx : 0),
            y: link.from.y + (link.fromMoves === true ? dy : 0),
          }
          const to = { ...link.to, top: link.to.top + (link.toMoves ? dy : 0),
            x: link.to.x + (link.toMoves === true ? dx : 0),
            y: link.to.y + (link.toMoves === true ? dy : 0),
          }
          const d = linkPath(from, to)
          for (const el of link.els) el.setAttribute('d', d)
        }
      }

      /** Put the DOM back the way React last rendered it. */
      function restoreNodeDrag(drag) {
        if (drag.parts === undefined) return
        for (const id of drag.ids) {
          const item = drag.parts.nodes.get(id)
          if (item !== undefined) {
            item.style.transform = ''
            item.style.willChange = ''
          }
          const start = drag.starts.get(id)
          if (start !== undefined) paintMinimapNodePosition(id, start.x, start.y)
        }
        for (const link of drag.parts.links) {
          const d = linkPath(link.from, link.to)
          for (const el of link.els) el.setAttribute('d', d)
        }
      }

      /**
       * Let go: the offsets are dropped and the positions are committed in the same tick, so the
       * frame the browser paints is already the final one.
       */
      function finishNodeDrag(drag) {
        if (drag.frame !== undefined) {
          cancelAnimationFrame(drag.frame)
          drag.frame = undefined
        }
        restoreNodeDrag(drag)
        if (drag.pushed !== true) return
        const dx = drag.dx === undefined ? 0 : drag.dx
        const dy = drag.dy === undefined ? 0 : drag.dy
        const current = graphRef.current
        updateGraph({
          nodes: current.nodes.map((node) => {
            const start = drag.starts.get(node.id)
            if (start === undefined) return node
            return { ...node, x: Math.round(start.x + dx), y: Math.round(start.y + dy) }
          }),
          links: current.links,
        })
      }

      /**
       * Move the selection rectangle on the DOM: the box follows the pointer and the nodes under it
       * are marked on their own elements. Nothing re-renders until the pointer is released.
       */
      function dragMarqueeTo(drag, rect) {
        if (drag.parts === undefined) {
          const layer = graphLayerRef.current
          const nodes = new Map()
          if (layer !== null) {
            for (const item of layer.querySelectorAll('[data-node-id]')) {
              nodes.set(item.getAttribute('data-node-id'), item)
            }
          }
          drag.parts = { nodes }
          drag.hit = new Set()
        }
        const el = marqueeRef.current
        const current = viewRef.current
        if (el !== null) {
          el.style.left = current.x + rect.x * current.k + 'px'
          el.style.top = current.y + rect.y * current.k + 'px'
          el.style.width = rect.w * current.k + 'px'
          el.style.height = rect.h * current.k + 'px'
        }
        const hit = new Set()
        for (const node of graphRef.current.nodes) {
          const height = drawnHeights.get(node.id) ?? nodeHeight(node)
          const inside = node.x < rect.x + rect.w && node.x + node.w > rect.x
            && node.y < rect.y + rect.h && node.y + height > rect.y
          if (inside) hit.add(node.id)
        }
        for (const [id, item] of drag.parts.nodes) {
          const was = drag.hit.has(id)
          const now = hit.has(id)
          if (was === now) continue
          item.classList.toggle('nc-marquee-hit', now)
        }
        drag.hit = hit
        drag.rect = rect
      }

      /** Let go: the marks come off the elements and the selection becomes real, once. */
      function finishMarquee(drag) {
        if (drag.frame !== undefined) {
          cancelAnimationFrame(drag.frame)
          drag.frame = undefined
        }
        if (drag.parts !== undefined) {
          for (const item of drag.parts.nodes.values()) item.classList.remove('nc-marquee-hit')
        }
        setMarquee(null)
        const next = new Set(drag.base)
        if (drag.hit !== undefined) {
          for (const id of drag.hit) next.add('n:' + id)
        }
        select(next)
      }

      function onShellPointerMove(event) {
        const drag = dragRef.current
        if (drag === null) return
        if (drag.kind === 'pan') {
          const dx = event.clientX - drag.cx0
          const dy = event.clientY - drag.cy0
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) drag.moved = true
          drag.dx = dx
          drag.dy = dy
          if (drag.frame === undefined) {
            drag.frame = requestAnimationFrame(() => {
              drag.frame = undefined
              applyPan(drag.dx, drag.dy)
            })
          }
          return
        }
        if (drag.kind === 'node') {
          const dx = (event.clientX - drag.cx0) / viewRef.current.k
          const dy = (event.clientY - drag.cy0) / viewRef.current.k
          if (drag.pushed !== true && (Math.abs(dx) > 1 || Math.abs(dy) > 1)) {
            pushHistory()
            drag.pushed = true
          }
          drag.dx = dx
          drag.dy = dy
          if (drag.frame === undefined) {
            drag.frame = requestAnimationFrame(() => {
              drag.frame = undefined
              const x = drag.dx === undefined ? 0 : drag.dx
              const y = drag.dy === undefined ? 0 : drag.dy
              dragSelectionTo(drag, x, y)
            })
          }
          return
        }
        if (drag.kind === 'resize') {
          const dx = (event.clientX - drag.cx0) / viewRef.current.k
          const dy = (event.clientY - drag.cy0) / viewRef.current.k
          if (drag.pushed !== true && (Math.abs(dx) > 1 || Math.abs(dy) > 1)) {
            pushHistory()
            drag.pushed = true
          }
          const current = graphRef.current
          updateGraph({
            nodes: current.nodes.map((node) => {
              if (node.id !== drag.nodeId) return node
              // The opposite edge stays put: dragging the left or top edge moves the node while
              // it resizes, so the graph does not appear to shift underneath the pointer.
              const next = { ...node }
              const spec = node.wire && richViews?.registry.get(node.type)?.definition
              const minWidth = spec?.minWidth || NODE_MIN_W
              const floor = Math.max(minimumHeight(node),spec?.minHeight || 0)
              if (drag.axisX === 1) {
                next.w = Math.round(clamp(drag.w0 + dx, minWidth, NODE_MAX_W))
              } else if (drag.axisX === -1) {
                next.w = Math.round(clamp(drag.w0 - dx, minWidth, NODE_MAX_W))
                next.x = Math.round(drag.x0 + drag.w0 - next.w)
              }
              if (drag.axisY === 1) {
                next.h = Math.round(Math.max(floor, drag.h0 + dy))
              } else if (drag.axisY === -1) {
                next.h = Math.round(Math.max(floor, drag.h0 - dy))
                next.y = Math.round(drag.y0 + drag.h0 - next.h)
              }
              return next
            }),
            links: current.links,
          })
          return
        }
        if (drag.kind === 'right') {
          // Moving the held right button promotes the gesture to a marquee.
          const dx = event.clientX - drag.cx0
          const dy = event.clientY - drag.cy0
          if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return
          rightDraggedRef.current = true
          const origin = toGraphPoint({ clientX: drag.cx0, clientY: drag.cy0 })
          dragRef.current = {
            kind: 'marquee',
            origin,
            base: event.shiftKey ? new Set(selectionRef.current) : new Set(),
          }
          setMarquee({ x: origin.x, y: origin.y, w: 0, h: 0 })
          return
        }
        if (drag.kind === 'marquee') {
          const point = toGraphPoint(event)
          drag.rect = {
            x: Math.min(drag.origin.x, point.x),
            y: Math.min(drag.origin.y, point.y),
            w: Math.abs(point.x - drag.origin.x),
            h: Math.abs(point.y - drag.origin.y),
          }
          if (drag.frame === undefined) {
            drag.frame = requestAnimationFrame(() => {
              drag.frame = undefined
              if (drag.rect !== undefined) dragMarqueeTo(drag, drag.rect)
            })
          }
          return
        }
        if (drag.kind === 'link') {
          const anchor = anchorOf(drag.origin)
          if (anchor === null) return
          const point = toGraphPoint(event)
          const hit = portAt(point.x, point.y)
          const ok = hit === null || canJoin(graphRef.current, drag.origin, hit)
          setTemp({ from: anchor, to: point, ok, kind: drag.origin.kind, origin: drag.origin, target: hit })
        }
      }

      function onShellPointerUp(event) {
        const drag = dragRef.current
        dragRef.current = null
        const shell = shellRef.current
        if (shell !== null && typeof shell.releasePointerCapture === 'function') {
          try {
            shell.releasePointerCapture(event.pointerId)
          } catch {
            // Capture was already released or never granted.
          }
        }
        if (drag === null) return
        if (drag.kind === 'pan') {
          finishPan(drag)
          return
        }
        if (drag.kind === 'node') {
          finishNodeDrag(drag)
          return
        }
        if (drag.kind === 'marquee') {
          finishMarquee(drag)
          return
        }
        if (drag.kind === 'link') {
          setTemp(null)
          // the pointer was captured during the drag, so no leave event told the port it is no
          // longer hovered; drop the highlight explicitly
          setHoverPort(null)
          if (anchorOf(drag.origin) === null) return
          const point = toGraphPoint(event)
          const hit = portAt(point.x, point.y)
          if (hit !== null) connect(drag.origin, hit)
        }
      }

      function onShellPointerCancel() {
        const drag = dragRef.current
        dragRef.current = null
        if (drag !== null && drag.kind === 'pan') {
          if (drag.frame !== undefined) cancelAnimationFrame(drag.frame)
          const layer = graphLayerRef.current
          if (layer !== null) {
            layer.style.transform = ''
            layer.style.willChange = ''
          }
        }
        // A cancelled drag puts the nodes back where they were; nothing is committed.
        if (drag !== null && drag.kind === 'node') {
          if (drag.frame !== undefined) cancelAnimationFrame(drag.frame)
          restoreNodeDrag(drag)
        }
        // A cancelled selection puts the elements back; the selection itself was never touched.
        if (drag !== null && drag.kind === 'marquee') {
          if (drag.frame !== undefined) cancelAnimationFrame(drag.frame)
          if (drag.parts !== undefined) {
            for (const item of drag.parts.nodes.values()) item.classList.remove('nc-marquee-hit')
          }
        }
        setMarquee(null)
        setTemp(null)
      }

      function openMenu(event, items, title = tr('title')) {
        event.preventDefault()
        event.stopPropagation()
        const rect = shellRef.current.getBoundingClientRect()
        setMenu({ x: event.clientX - rect.left, y: event.clientY - rect.top, items, title })
      }

      function onShellContextMenu(event) {
        event.preventDefault()
        // A right press that travelled is a marquee; its release must not pop the menu.
        if (rightDraggedRef.current === true) return
        openMenu(event, [
          {
            glyph: 'paste', label: tr('menu.paste'),
            disabled: clipRef.current === null,
            run: () => {
              const count = pasteClipboard(clipRef.current)
              if (count > 0) showNotice(tr('notice.paste', { n: count }))
            },
          },
          { glyph: 'selectAll', label: tr('menu.selectAll'), run: selectAll },
          ...extensionFeatures.commands.map(cmd => ({ label: cmd.label, glyph: cmd.icon ?? 'puzzle',
            run: () => Promise.resolve().then(() => cmd.run(extensionHelpers())).catch(e => showNotice(e.message)) })),
        ])
      }

      /**
       * Re-pin a node from its current pack definition. A pinned node keeps its own program and
       * control schema on purpose, which also means a pack fix never reaches it; this is the
       * explicit way to take the pack's current version again. Ports may change with the pack, so
       * links that point at a port the new definition no longer has are removed and counted.
       */
      function refreshNodeFromDefinition(node) {
        const entry = definitionFor(node)
        if (entry === undefined) {
          showNotice(tr('notice.refreshMissing'))
          return
        }
        const next = refreshNodeDefinition(node, entry)
        const graph = graphRef.current
        const { links, dropped } = linksAfterRefresh(graph.links, node.id, next.inputs, next.outputs, node)
        pushHistory()
        updateGraph({
          nodes: graph.nodes.map((item) => (item.id === node.id ? next : item)),
          links,
          extra: graph.extra,
        })
        showNotice(dropped === 0
          ? tr('notice.refreshed', { name: next.title })
          : tr('notice.refreshedWithLinks', { name: next.title, n: dropped }))
      }

      function nodeContext(node) {
        const state = runDetail?.workflow === currentWorkflow ? runDetail.nodes?.[node.id] : undefined
        return {
          nodeId:node.id, type:node.type, title:node.title, params:clone(widgetStoreOf(node)),
          running:!!state && runDetail.status === 'running', status:state?.status,
          connected:[...node.inputs, ...node.outputs].filter(p => linkedPorts.get(node.id)?.has(p.id)).map(p => p.name),
          t:(zh,en) => prefersChinese() ? zh : en,
        }
      }

      function ownerMenu(node, owner) {
        if (!owner?.menu) return []
        const session = extensionSessionRef.current
        function currentNode() {
          const live = graphRef.current.nodes.find(item => item.id === node.id)
          if (docs.active !== activeDoc || session !== extensionSessionRef.current || !live || live.type !== node.type
            || designer.current.ownerOf(live) !== owner) throw Error(tr('notice.refreshMissing'))
          return live
        }
        try {
          const rows = typeof owner.menu === 'function' ? owner.menu(nodeContext(node)) : owner.menu
          return menuBranch(rows, async item => {
            try {
              const live = currentNode()
              await item.run({ ...designer.current.nodeContext(live), notify:showNotice,
                update:patch => patchParams(currentNode(), clone(patch)),
                call:(action,payload) => designer.current.callNode(currentNode(),action,payload),
              })
            } catch (error) { showNotice(String(error?.message ?? error)) }
          })
        } catch (error) {
          showNotice(String(error?.message ?? error))
          return []
        }
      }

      function onNodeContextMenu(event, node) {
        if (rightDraggedRef.current === true) {
          event.preventDefault()
          return
        }
        select(new Set(['n:' + node.id]))
        const extensionItems = ownerMenu(node, designer.current.ownerOf(node))
        // Retain the global API for older extensions, isolating each predicate and action.
        for (const item of extensionFeatures.nodeMenus) {
          try {
            if (typeof item.when === 'function' && item.when(node) !== true) continue
            extensionItems.push({ label:item.label, run:async () => {
              try { await item.run(node, extensionHelpers(node)) }
              catch (error) { showNotice(String(error?.message ?? error)) }
            } })
          } catch (error) { showNotice(String(error?.message ?? error)) }
        }
        openMenu(event, [
          { glyph: 'gear', label: tr('menu.properties'), run: () => openNodeProperties(node.id) },
          { glyph: 'duplicate', label: tr('menu.duplicate'), run: duplicateSelection },
          {
            glyph: 'refresh', label: tr('menu.refresh'),
            disabled: definitionFor(node) === undefined,
            run: () => refreshNodeFromDefinition(node),
          },
          ...(node.wire ? [] : [{ separator:true }, {
            glyph: node.mode === 2 ? 'play' : 'pause', label: node.mode === 2 ? tr('menu.unmute') : tr('menu.mute'),
            run: () => setNodeMode(node.id, node.mode === 2 ? 0 : 2),
          },
          {
            glyph: 'bypass', label: node.mode === 4 ? tr('menu.unbypass') : tr('menu.bypass'),
            run: () => setNodeMode(node.id, node.mode === 4 ? 0 : 4),
          }]),
          ...(extensionItems.length === 0 ? [] : [{ separator:true }, ...extensionItems, { separator:true }]),
          {
            glyph: 'trash', danger: true, label: tr('menu.delete'),
            run: () => {
              select(new Set(['n:' + node.id]))
              deleteSelection()
            },
          },
        ], node.title || node.type)
      }

      /** ComfyUI node modes: 0 always, 2 mute (never), 4 bypass. */
      function setNodeMode(nodeId, mode) {
        pushHistory()
        const current = graphRef.current
        updateGraph({
          nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, mode } : item)),
          links: current.links,
        })
      }

      function onPortContextMenu(event, node, kind, port) {
        if (rightDraggedRef.current === true) {
          event.preventDefault()
          return
        }
        if (node.wire) {
          openMenu(event, [{ glyph: 'disconnect', label: tr('menu.disconnect'),
            run: () => disconnectPort(node.id, kind, port.id) }], port.name)
          return
        }
        openMenu(event, [
          {
            glyph: 'edit', label: tr('menu.rename'),
            run: () => setEditing({ kind: 'port', nodeId: node.id, portKind: kind, portId: port.id }),
          },
          {
            glyph: 'gear', label: tr('menu.portType', { type: port.type }),
            run: () => setEditing({ kind: 'portType', nodeId: node.id, portKind: kind, portId: port.id }),
          },
          { glyph: 'disconnect', label: tr('menu.disconnect'), run: () => disconnectPort(node.id, kind, port.id) },
          { separator: true },
          { glyph: 'trash', danger: true, label: tr('menu.deletePort'), run: () => removePort(node.id, kind, port.id) },
        ], port.name || port.type)
      }

      function onNodePointerDown(event, node) {
        if (event.button !== 0) return
        // A view owns its area: no node gesture, no pointer capture.
        if (pressInView(event)) return
        event.stopPropagation()
        setMenu(null)
        focusShell()
        const additive = event.shiftKey || event.ctrlKey || event.metaKey
        const key = 'n:' + node.id
        let next = selectionRef.current
        if (additive) {
          next = new Set(selectionRef.current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
        } else if (!next.has(key)) {
          next = new Set([key])
        }
        // The capture handler already raised the pressed node, even in a multi-selection.
        select(next, false)
        const ids = []
        for (const item of next) {
          if (item.startsWith('n:')) ids.push(item.slice(2))
        }
        const starts = new Map()
        for (const id of ids) {
          const target = graphRef.current.nodes.find((candidate) => candidate.id === id)
          if (target !== undefined) starts.set(id, { x: target.x, y: target.y })
        }
        dragRef.current = { kind: 'node', cx0: event.clientX, cy0: event.clientY, ids, starts, pushed: false }
        capture(event)
      }

      function onPortPointerDown(event, node, kind, port) {
        if (event.button !== 0) return
        event.stopPropagation()
        event.preventDefault()
        setMenu(null)
        focusShell()
        const origin = { nodeId: node.id, kind, portId: port.id }
        const anchor = anchorOf(origin)
        dragRef.current = { kind: 'link', origin }
        if (anchor !== null) {
          setTemp({ from: anchor, to: anchor, ok: true, kind: origin.kind, origin, target: null })
        }
        capture(event)
      }

      function onResizePointerDown(event, node, axisX, axisY) {
        if (event.button !== 0) return
        event.stopPropagation()
        event.preventDefault()
        focusShell()
        dragRef.current = {
          kind: 'resize',
          nodeId: node.id,
          axisX,
          axisY,
          x0: node.x,
          y0: node.y,
          w0: node.w,
          h0: drawnHeights.get(node.id) ?? nodeHeight(node),
          cx0: event.clientX,
          cy0: event.clientY,
          pushed: false,
        }
        capture(event)
      }

      function centerFromMinimap(event, element) {
        const geometry = miniGeomRef.current
        if (geometry === null) return
        const rect = element.getBoundingClientRect()
        const x = (event.clientX - rect.left - geometry.ox) / geometry.scale
        const y = (event.clientY - rect.top - geometry.oy) / geometry.scale
        const current = viewRef.current
        const { w: width, h: height } = shellSize()
        setView({ ...current, x: width / 2 - x * current.k, y: height / 2 - y * current.k })
      }

      function onMinimapPointerDown(event) {
        if (event.button !== 0) return
        event.stopPropagation()
        event.preventDefault()
        const element = event.currentTarget
        if (typeof element.setPointerCapture === 'function') {
          try {
            element.setPointerCapture(event.pointerId)
          } catch {
            // Dragging still works while the pointer stays over the overview.
          }
        }
        miniDragRef.current = true
        centerFromMinimap(event, element)
      }

      function onMinimapPointerMove(event) {
        if (miniDragRef.current !== true) return
        centerFromMinimap(event, event.currentTarget)
      }

      function onMinimapPointerUp(event) {
        miniDragRef.current = false
        const element = event.currentTarget
        if (typeof element.releasePointerCapture === 'function') {
          try {
            element.releasePointerCapture(event.pointerId)
          } catch {
            // Nothing was captured.
          }
        }
      }

      function onKeyDown(event) {
        const target = event.target
        const chromeAction = target?.closest?.('.nc-toolbar-scroll > button, .nc-library-row, .nc-document-state > button')
        if (!chromeAction && (target?.closest?.('input,textarea,select,button,[data-nc-view]') || target?.isContentEditable)) return
        if (chromeAction && !(event.ctrlKey || event.metaKey || event.key === 'Escape')) return
        const mod = event.ctrlKey || event.metaKey
        const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
        // The properties dialog owns the keyboard while it is up; the node behind it must not
        // be deleted because focus happens to sit on a dialog button.
        if (props !== null) {
          if (key === 'escape') closeNodeProperties()
          return
        }
        if (key === 'delete' || key === 'backspace') {
          event.preventDefault()
          deleteSelection()
          return
        }
        if (mod && key === 'z') {
          event.preventDefault()
          if (event.shiftKey) redo()
          else undo()
          return
        }
        if (mod && key === 'y') {
          event.preventDefault()
          redo()
          return
        }
        if (mod && key === 'a') {
          event.preventDefault()
          selectAll()
          return
        }
        if (mod && key === 'c') {
          const count = copySelection()
          if (count > 0) showNotice(tr('notice.copy', { n: count }))
          return
        }
        if (mod && key === 'v') {
          const count = pasteClipboard(clipRef.current)
          if (count > 0) showNotice(tr('notice.paste', { n: count }))
          return
        }
        if (mod && key === 'd') {
          event.preventDefault()
          duplicateSelection()
          return
        }
        if (key === 'escape') {
          setPreviewViewer(null)
          setMenu(null)
          setComboMenu(null)
          comboAnchorRef.current = null
          setExtensionMenu(false)
          setExtensionHover(null)
          closeBarMenu()
          setEditing(null)
          setProps(null)
          select(new Set())
          return
        }
        if (event.key === ' ') event.preventDefault()
      }

      function gridStyle() {
        if (view.grid !== true) return { backgroundImage: 'none' }
        const step = GRID * view.k
        if (step < 7) return { backgroundImage: 'none' }
        const dot = 'radial-gradient(circle, var(--dsw-alias-border-l2) 1px, transparent 1.4px)'
        const major = 'radial-gradient(circle, var(--dsw-alias-border-l2) 1.5px, transparent 1.9px)'
        // The sheet rides inside the counter-translated content, exactly like the nodes, so the
        // pattern is placed in plain view coordinates — no door compensation belongs here.
        // + GRID_MARGIN because the sheet starts that far above and left of the canvas origin.
        const originX = view.x + GRID_MARGIN
        const originY = view.y + GRID_MARGIN
        return {
          backgroundImage: major + ', ' + dot,
          backgroundSize: step * 5 + 'px ' + step * 5 + 'px, ' + step + 'px ' + step + 'px',
          backgroundPosition: originX + 'px ' + originY + 'px, ' + originX + 'px ' + originY + 'px',
          backgroundRepeat: 'repeat',
        }
      }

      const barMenuBodyRef = React.useRef(null)
      // The drawn menu and band. Their rects are the only menu geometry the panel reads back.
      const menuElRef = React.useRef(null)
      const bandElRef = React.useRef(null)
      // True while the retract animation still owes us an unmount.
      const settleRef = React.useRef(false)
      const resizeRef = React.useRef(null)
      const barMenuTimerRef = React.useRef(0)
      const bandTimerRef = React.useRef(0)

      /** The toolbar's bottom edge in client coordinates: the one line the menu hangs from. */
      function menuTop() {
        const bar = toolbarRef.current
        if (bar !== null) return bar.getBoundingClientRect().bottom
        const button = barMenuButtonRef.current
        return button === null ? 0 : button.getBoundingClientRect().bottom
      }

      /** The room below the toolbar that the menu and the band under it divide up. */
      function menuAvailable(pageHeight, top) {
        // Mirrors the calc() the menu itself is drawn with, so a drag reads the same geometry the
        // browser laid out.
        return Math.max(1, Math.round(pageHeight - top - 6))
      }

      /** Drop the menu once its retract has played; opening never calls this. */
      function settleBarMenu() {
        if (settleRef.current !== true) return
        settleRef.current = false
        if (barMenuTimerRef.current !== 0) {
          clearTimeout(barMenuTimerRef.current)
          barMenuTimerRef.current = 0
        }
        setBarMenu(null)
        // The focused menu item is gone; without this the document falls back to <body> and the
        // canvas stops receiving shortcuts.
        focusShell()
      }

      /** Store the column geometry the user dragged into place. */
      function saveLayout(patch) {
        setLayout((current) => {
          const next = { ...current, ...patch }
          try {
            localStorage.setItem(LAYOUT_KEY, JSON.stringify(next))
          } catch {
            // The sizes only have to survive a reload; a full storage forgets them.
          }
          return next
        })
      }

      /**
       * Open or close the library menu. Opening records only the three facts the browser cannot
       * derive — the line under the toolbar, the asked-for width, the height split — and the page
       * carries them as CSS variables; the band and both handles are calc() of those.
       */
      function toggleBarMenu() {
        settleRef.current = false
        if (barMenuTimerRef.current !== 0) {
          clearTimeout(barMenuTimerRef.current)
          barMenuTimerRef.current = 0
        }
        if (barMenu !== null) {
          closeBarMenu()
          return
        }
        const page = pageRef.current
        if (page === null) return
        // The width, the height split and the line the menu hangs from are published as CSS
        // variables; everything else about the menu is a calc of those three.
        setBarMenu({
          top: Math.round(menuTop() - page.getBoundingClientRect().top),
          width: layout.width === null ? MENU_DEFAULT_WIDTH : layout.width,
          split: layout.split,
          open: true,
          closing: false,
        })
        // The library the user was browsing comes back with the menu.
        const rememberedSection = barSection
        const rememberedPack = openPack
        if (typeof rememberedSection === 'string' && rememberedSection !== '') {
          openBand(rememberedSection)
          if (typeof rememberedPack === 'string') setOpenPack(rememberedPack)
        } else {
          setBarSection(null)
          setOpenPack(null)
        }
        if (bandTimerRef.current !== 0) {
          clearTimeout(bandTimerRef.current)
          bandTimerRef.current = 0
        }
        setBandClosing(false)
        setNodePreview(null)
        loadPacks()
      }

      /** Publish a geometry variable on the page; dragging must not re-render the panel. */
      function setMenuVar(name, value) {
        const page = pageRef.current
        if (page === null) return
        page.style.setProperty(name, value)
      }

      /** Drag the column's right edge (width) or its divider (height split). */
      function beginResize(event, mode) {
        if (event.button !== 0 || barMenu === null) return
        const menu = menuElRef.current
        if (menu === null) return
        event.stopPropagation()
        event.preventDefault()
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // Capture is an optimisation; the handlers below still see the moves.
          }
        }
        // The drag starts from what is actually drawn, not from a number stored when the menu
        // opened: whatever the window did in between is already in the rect.
        const rect = menu.getBoundingClientRect()
        resizeRef.current = {
          mode,
          pointerId: event.pointerId,
          x0: event.clientX,
          y0: event.clientY,
          width0: Math.round(rect.width),
          height0: Math.round(rect.height),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          split: undefined,
        }
      }

      function moveResize(event) {
        const drag = resizeRef.current
        if (drag === null || drag.pointerId !== event.pointerId || barMenu === null) return
        const page = pageRef.current
        if (page === null) return
        const pageRect = page.getBoundingClientRect()
        if (drag.mode === 'width') {
          const maxWidth = Math.max(MENU_MIN_WIDTH, Math.round(pageRect.width - 16))
          // Measured from where the press started rather than added up move by move: a drag that
          // runs into a limit and comes back re-attaches to the cursor instead of staying offset by
          // however far it overshot.
          drag.width = Math.min(maxWidth, Math.max(MENU_MIN_WIDTH, Math.round(drag.width0 + event.clientX - drag.x0)))
          setMenuVar('--nc-menu-w', drag.width + 'px')
          return
        }
        const available = menuAvailable(pageRect.height, barMenu.top)
        const height = Math.min(available - 100, Math.max(120, Math.round(drag.height0 + event.clientY - drag.y0)))
        drag.height = height
        drag.split = height / Math.max(1, available)
        setMenuVar('--nc-menu-split', String(drag.split))
      }

      function endResize(event) {
        const drag = resizeRef.current
        if (drag === null) return
        resizeRef.current = null
        if (typeof event.currentTarget.releasePointerCapture === 'function') {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // Already released.
          }
        }
        if (drag.mode === 'width') {
          saveLayout({ width: drag.width })
          setBarMenu((current) => (current === null ? current : { ...current, width: drag.width }))
          return
        }
        const split = drag.split === undefined
          ? (barMenu === null ? LAYOUT_DEFAULT_SPLIT : barMenu.split)
          : drag.split
        saveLayout({ split })
        setBarMenu((current) => (current === null ? current : { ...current, split }))
      }

      /** Double click restores the default for that edge. */
      function resetResize(mode) {
        if (barMenu === null) return
        if (mode === 'width') {
          saveLayout({ width: null })
          setBarMenu((current) => (current === null ? current : { ...current, width: MENU_DEFAULT_WIDTH }))
          return
        }
        saveLayout({ split: LAYOUT_DEFAULT_SPLIT })
        setBarMenu((current) => (current === null ? current : { ...current, split: LAYOUT_DEFAULT_SPLIT }))
      }

      function closeBarMenu() {
        if (barMenu === null) return
        if (bandTimerRef.current !== 0) {
          clearTimeout(bandTimerRef.current)
          bandTimerRef.current = 0
        }
        setBandClosing(false)
        setNodePreview(null)
        settleRef.current = true
        setBarMenu((current) => (current === null ? current : { ...current, open: false, closing: true }))
        // The retract is a CSS animation and its own last frame unmounts the menu; this timer
        // only covers a frame the browser never delivers (hidden tab, interrupted transition).
        barMenuTimerRef.current = setTimeout(settleBarMenu, BAR_MENU_MS + 160)
      }

      /** Collapse the band with its retract animation, then drop it from the tree. */
      function closeBand() {
        if (bandTimerRef.current !== 0) clearTimeout(bandTimerRef.current)
        setBandClosing(true)
        bandTimerRef.current = setTimeout(() => {
          bandTimerRef.current = 0
          setBandClosing(false)
        setNodePreview(null)
          setBarSection(null)
          setOpenPack(null)
        }, BAND_MS + 40)
      }


      /** A row that opens a listing below: clicking it again retracts the band. */
      function sectionClicked(id) {
        // Unfolding the node library belongs to its own row alone: opening another listing leaves
        // it exactly as it was, so glancing at the workflows does not throw the picker away.
        if (barSection === id && bandClosing !== true) {
          closeBand()
          return
        }
        // Switching listings keeps the band open and only swaps its content.
        openBand(id)
      }

      function openBand(id) {
        if (bandTimerRef.current !== 0) {
          clearTimeout(bandTimerRef.current)
          bandTimerRef.current = 0
        }
        setBandClosing(false)
        setNodePreview(null)
        setBarSection(id)
        setOpenPack(null)
        // The library is a directory listing, so it is re-read every time it is shown.
        if (id === 'workflows') {
          loadWorkflows()
        } else if (id === 'nodes') loadPacks()
      }

      /** The element that sits where the canvas sits: its left edge is what the sidebar leaves. */
      function hostSlot() {
        return slotElRef.current === null ? hostFrameRef.current : slotElRef.current
      }

      /**
       * Distance from the window's left edge to where the canvas starts: the sidebar's width while
       * it owns a track, zero once it is out of the way. Continuous, and read, never cached.
       */
      function slotLeft() {
        const slot = hostSlot()
        return slot === null ? 0 : slot.getBoundingClientRect().left
      }

      /** Ask the host to move its sidebar. False means there was nobody to ask. */
      function toggleHostSidebar() {
        const layout = hostLayoutOf()
        if (layout === null || typeof layout.toggleSidebar !== 'function') return false
        try {
          layout.toggleSidebar()
          return true
        } catch {
          // The host refused; the sheet still closes to wherever the canvas actually ended up.
          return false
        }
      }

      /** Run `done` once the canvas has stopped moving, or when the wait runs out. */
      function waitSlotSettled(done) {
        if (settleFrameRef.current !== 0) cancelAnimationFrame(settleFrameRef.current)
        const started = performance.now()
        let last = slotLeft()
        let stable = 0
        const tick = () => {
          const now = slotLeft()
          if (Math.abs(now - last) < 0.5) stable += 1
          else {
            stable = 0
            last = now
          }
          if (stable < 2 && performance.now() - started <= SIDEBAR_WAIT_MS) {
            settleFrameRef.current = requestAnimationFrame(tick)
            return
          }
          settleFrameRef.current = 0
          done(slotLeft())
        }
        settleFrameRef.current = requestAnimationFrame(tick)
      }

      /**
       * The brand button is a window-state switch, not a door indicator. A press runs the two steps
       * its state implies, in order: grow the sheet to fullscreen and then put the sidebar away, or
       * bring the sidebar back and then shrink the sheet to the room it leaves.
       */
      /**
       * What a press means right now. The door's own phase decides before the window does: once the
       * sheet is open, closing must not depend on the sidebar having moved, or one refused toggle
       * would leave the sheet open forever with no way back.
       */
      function windowStep(phase, isFull, busy) {
        if (busy === true) return 'busy'
        if (phase === 'open') return 'close'
        // A press while the sheet travels is ignored: the phase owns the animation, not the button.
        if (phase !== 'idle') return 'busy'
        if (isFull === true) return 'restore'
        return 'open'
      }

      function toggleWindowState() {
        const step = windowStep(doorPhaseRef.current, windowFull, windowBusyRef.current)
        if (step === 'busy') return
        if (step === 'close') {
          // The sheet still covers the window, so the sidebar coming back is invisible. Wait for it
          // to finish widening the slot, then travel back into the room it actually left.
          windowBusyRef.current = true
          if (toggleHostSidebar() === true) sidebarHiddenByUsRef.current = false
          waitSlotSettled((left) => {
            const cell = doorCellRef.current
            if (cell !== null) doorCellRef.current = { ...cell, left }
            // The sidebar is back once the slot starts below the canvas again.
            if (left >= WINDOW_FULL_LEFT) sidebarHiddenByUsRef.current = false
            windowBusyRef.current = false
            closeDoor()
          })
          return
        }
        if (step === 'restore') {
          // The sidebar is away and no sheet covers the window: only the sidebar has to come back.
          sidebarHiddenByUsRef.current = false
          toggleHostSidebar()
          return
        }
        windowBusyRef.current = true
        collapseAfterOpenRef.current = true
        openDoor()
        // openDoor measures synchronously and leaves `idle` only if it could start.
        if (doorPhaseRef.current === 'idle') {
          collapseAfterOpenRef.current = false
          windowBusyRef.current = false
        }
      }

      /**
       * Slide the panel over the sidebar. Nothing about the layout animates: the sheet jumps once
       * to the full geometry and is pushed back into place with a transform, and the graph is
       * pushed by the opposite transform on the same clock. Two compositor transforms with the
       * same timing cancel exactly every frame, so the nodes cannot drift.
       */
      function openDoor() {
        const page = pageRef.current
        if (page === null || doorPhaseRef.current !== 'idle') return
        // The door resizes the sheet; the overview reads the shell itself, so it needs no snapshot.
        const rect = page.getBoundingClientRect()
        doorCellRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        doorCorrectedRef.current = false
        doorPhaseRef.current = 'measuring'
        // A panel flush with the window's right and bottom edges can be reopened as a sheet that
        // is measured against the viewport itself: dragging a window edge then needs no code.
        const flush = Math.abs(rect.left + rect.width - window.innerWidth) <= 1
          && Math.abs(rect.top + rect.height - window.innerHeight) <= 1
        setDoor({ left: rect.left, top: rect.top, width: rect.width, height: rect.height, flush })
        setSlide(null)
      }

      function closeDoor() {
        const cell = doorCellRef.current
        if (cell === null || doorPhaseRef.current !== 'open') return
        doorPhaseRef.current = 'closing'
        setSlide({ page: 0, content: 0, animate: false })
      }

      React.useLayoutEffect(() => {
        if (door === null) return undefined
        const phase = doorPhaseRef.current
        const cell = doorCellRef.current
        const page = pageRef.current
        if (page === null || cell === null) return undefined

        if (phase === 'measuring') {
          // With CSS `left = cell.left` a fixed box lands at `containingBlockOrigin + left`; the
          // difference is that origin, which is zero unless a transformed ancestor owns it.
          const rect = page.getBoundingClientRect()
          const origin = { x: rect.left - door.left, y: rect.top - door.top }
          doorOriginRef.current = origin
          if (doorCorrectedRef.current !== true && (Math.abs(origin.x) > 0.5 || Math.abs(origin.y) > 0.5)) {
            doorCorrectedRef.current = true
            setDoor({ ...door, left: cell.left - origin.x, top: cell.top - origin.y })
            return undefined
          }
          doorPhaseRef.current = 'staging'
          // Full geometry, held back by the transform so the frame does not move at all.
          setDoor({
            left: -origin.x,
            top: cell.top - origin.y,
            width: cell.left + cell.width,
            height: cell.height,
            flush: door.flush === true,
          })
          setSlide({ page: cell.left, content: 0, animate: false })
          return undefined
        }

        if (phase === 'staging') {
          doorPhaseRef.current = 'opening'
          // The sheet is about to fill the window; measuring now means the overview is drawn with
          // its final viewport before the slide starts, instead of changing mid-way.
          syncShell()
          const frame = requestAnimationFrame(() => {
            setSlide({ page: 0, content: cell.left, animate: true })
          })
          return () => cancelAnimationFrame(frame)
        }

        if (phase === 'closing') {
          doorPhaseRef.current = 'closingNow'
          const frame = requestAnimationFrame(() => {
            setSlide({ page: cell.left, content: -cell.left, animate: true })
          })
          return () => cancelAnimationFrame(frame)
        }

        return undefined
      }, [door, slide])

      React.useEffect(() => {
        if (slide === null || slide.animate !== true) return undefined
        const phase = doorPhaseRef.current
        // A transitionend listener would miss interrupted or zero-length transitions.
        const timer = setTimeout(() => {
          if (doorPhaseRef.current !== phase) return
          const cell = doorCellRef.current
          if (phase === 'opening') {
            doorPhaseRef.current = 'open'
            // the graph never moved, so hand the offset to the view and drop the transform
            setSlide(null)
            if (cell !== null) setView((current) => ({ ...current, x: current.x + cell.left }))
            syncShell()
            if (collapseAfterOpenRef.current === true) {
              collapseAfterOpenRef.current = false
              // The sheet covers the sidebar now, so putting it away cannot be seen. A host that
              // will not move it is not a reason to stay stuck; the door still opens and closes.
              if (toggleHostSidebar() === true) {
                sidebarHiddenByUsRef.current = true
              } else if (sidebarWarnedRef.current !== true) {
                sidebarWarnedRef.current = true
                console.warn('[node-canvas] the host sidebar cannot be toggled; the sheet stays over it')
              }
              windowBusyRef.current = false
            }
            return
          }
          if (phase === 'closingNow') {
            doorPhaseRef.current = 'idle'
            setSlide(null)
            setDoor(null)
            if (cell !== null) setView((current) => ({ ...current, x: current.x - cell.left }))
            syncShell()
          }
        }, DOOR_MS + 60)
        return () => clearTimeout(timer)
      }, [slide])

      // While the door travels the on-screen window changes shape, but React only holds the final
      // view and size. Track the real geometry frame by frame so the overview box grows with it
      // instead of jumping to its final shape and correcting later.
      React.useLayoutEffect(() => {
        if (slide === null || slide.animate !== true) return undefined
        const shell = shellRef.current
        const rectEl = viewportRectRef.current
        const geometry = miniGeomRef.current
        if (shell === null || rectEl === null || geometry === null) return undefined

        const view = viewRef.current
        const start = shell.getBoundingClientRect()
        // The graph is pinned for the whole slide, so its screen origin never moves.
        const originX = start.left + view.x
        const shellWidth = start.width
        const windowRight = window.innerWidth
        const height = start.height

        const paint = () => {
          const box = shell.getBoundingClientRect()
          const visibleLeft = Math.max(box.left, 0)
          const visibleRight = Math.min(box.left + shellWidth, windowRight)
          const pixelWidth = Math.max(1, visibleRight - visibleLeft)
          const worldLeft = (visibleLeft - originX) / view.k
          rectEl.setAttribute('x', String(geometry.ox + worldLeft * geometry.scale))
          rectEl.setAttribute('y', String(geometry.oy + (-view.y / view.k) * geometry.scale))
          rectEl.setAttribute('width', String(Math.max(4, (pixelWidth / view.k) * geometry.scale)))
          rectEl.setAttribute('height', String(Math.max(4, (height / view.k) * geometry.scale)))
        }

        paint()
        let frame = requestAnimationFrame(function tick() {
          paint()
          frame = requestAnimationFrame(tick)
        })
        return () => cancelAnimationFrame(frame)
      }, [slide])

      function iconButton(name, title, onClick, options) {
        const on = options?.on === true
        const off = options?.off === true
        return h('button', {
          key: name,
          type: 'button',
          title,
          'aria-label': title,
          disabled: off,
          style: off ? { ...S.iconBtn, ...S.iconBtnOff } : on ? { ...S.iconBtn, ...S.iconBtnOn } : S.iconBtn,
          onClick,
        }, Glyph(name, 15))
      }

      // The pack definitions are the widget schema: a node's `widgets` array is positional, so
      // the definition has to be found to know which inputs become controls and in what order.
      // Definitions are indexed by the origin a node carries, so a type two libraries both declare
      // is not a question: a node asks its own pack, and only its own pack.
      const libraries = librariesOf(packs)
      const definitionFor = (node) => defOfNode(node, libraries)

      // Definitions live in the packs, so every node is re-derived whenever the pack set
      // changes. The effect compares the derived shape first and only writes real differences,
      // which keeps it from looping.
      React.useEffect(() => {
        if (packsReady !== true) return
        let changed = false
        let rejectedInline = 0
        const nodes = graph.nodes.map((node) => {
          if (typeof node.program?.source === 'string' && node.program.source.trim() !== ''
            && sourceIsSelfContained(node.program.source) !== true) {
            rejectedInline += 1
          }
          // A node from a file that predates the field is stamped once, as soon as the packs can
          // say which one declares its type. A node that already answers is never asked again.
          const origin = typeof node.origin === 'string' && node.origin !== ''
            ? node.origin
            : stampOrigin(node, graph, libraries)
          const stamped = origin === undefined || origin === node.origin ? node : { ...node, origin }
          const next = hydrateNode(stamped, definitionFor)
          const same = stamped === node
            && Boolean(node.missing) === Boolean(next.missing)
            && Boolean(node.wire) === Boolean(next.wire)
            && (node.inputs?.length ?? 0) === next.inputs.length
            && (node.outputs?.length ?? 0) === next.outputs.length
            && (node.widgetSpecs?.length ?? 0) === next.widgetSpecs.length
            && (node.widgets?.length ?? 0) === next.widgets.length
            && String(node.preview?.root ?? '') === String(next.preview?.root ?? '')
            && String(node.preview?.prefixFrom ?? '') === String(next.preview?.prefixFrom ?? '')
          if (same) return node
          changed = true
          return next
        })
        if (changed === true) {
          if (rejectedInline > 0) showNotice(tr('notice.programsRejected', { n: rejectedInline }))
          // Re-deriving nodes from the packs is not an edit: when the canvas was saved, it stays
          // saved even though the in-memory graph changed.
          const before = graphSignature(graph)
          const after = graphSignature({ ...graph, nodes })
          updateGraph({ nodes, links: graph.links })
          if (baseline !== null && currentWorkflow !== null && baseline.name === currentWorkflow
            && baseline.json === before) {
            const rebased = { ...baseline, json: after }
            activeDoc.saved = rebased
            setBaseline(rebased)
            storeBaseline(rebased)
          }
        }
      }, [packsReady, packs, graph.nodes, baseline, currentWorkflow])

      // Recover drafts without discarding missing definitions or silently writing to disk.
      React.useEffect(() => {
        if (pendingPinnedAudit === 0) return
        const rejected = pendingPinnedAudit
        pendingPinnedAudit = 0
        showNotice(tr('notice.programsRejected', { n: rejected }))
      }, [graph])

      React.useEffect(() => {
        if (packsReady !== true) return
        const store = getCanvasStore()
        if (store.ensure('draftApplied', false) === true) return
        const draft = pendingDraftRef.current
        if (draft === null) {
          store.set('draftApplied', true)
          return
        }
        pendingDraftRef.current = null
        store.set('draftApplied', true)
        const restored = hydrateGraph(draft.graph, definitionFor)
        const missing = restored.nodes.some((node) => node.missing)
        const doc = docs.record(draft.home, draft.workflow)
        const saved = loadBaseline()
        doc.saved = saved?.home === draft.home && saved.name === draft.workflow ? saved : null
        doc.revision = draft.revision ?? doc.saved?.revision ?? null
        // Recovery must never overwrite a newer disk version on startup.
        doc.blocked = true
        if (draft.workflow === null) docs.pending = doc
        activateDocument(doc, restored)
        showNotice(tr(missing ? 'notice.draftMissing' : 'notice.draftRestored'))
      }, [packsReady, packs])

      function widgetSpecsOf(node) {
        // A node carries its own schema; the pack is only consulted for nodes created before
        // schemas were baked in (or imported from a workflow).
        if (Array.isArray(node.widgetSpecs) && node.widgetSpecs.length > 0) {
          return node.widgetSpecs.map((spec, index) => ({ ...spec, index }))
        }
        const entry = definitionFor(node)
        if (entry === undefined) return []
        const modelsRoot = typeof entry.pack?.modelsRoot === 'string' ? entry.pack.modelsRoot : ''
        const specs = []
        for (const spec of Array.isArray(entry.def.inputs) ? entry.def.inputs : []) {
          if (spec.widget !== true) continue
          specs.push(snapshotWidgetSpec(spec, modelsRoot))
        }
        return specs.map((spec, position) => ({ ...spec, index: position }))
      }

      /** Input names drawn as controls instead of sockets; the node's own schema decides. */
      function widgetInputNames(node) {
        if (Array.isArray(node.widgetInputs) && node.widgetInputs.length > 0) return node.widgetInputs
        if (Array.isArray(node.widgetSpecs) && node.widgetSpecs.length > 0) {
          return node.widgetSpecs.map((spec) => spec.name)
        }
        const entry = definitionFor(node)
        if (entry === undefined) return []
        return (Array.isArray(entry.def.inputs) ? entry.def.inputs : [])
          .filter((spec) => spec.widget === true)
          .map((spec) => spec.name)
      }

      function socketInputsOf(node) {
        const names = new Set(widgetInputNames(node))
        if (names.size === 0) return node.inputs
        return node.inputs.filter((port) => names.has(port.name) !== true)
      }

      /** The row a port is drawn on: sockets first, then the widget stack. */
      function portRowIndex(node, kind, port) {
        if (kind !== 'in') return node.outputs.findIndex((item) => item.id === port.id)
        const names = widgetInputNames(node)
        if (names.length === 0) return node.inputs.findIndex((item) => item.id === port.id)
        const widgetAt = names.indexOf(port.name)
        if (widgetAt >= 0) {
          const sockets = node.inputs.filter((item) => names.includes(item.name) !== true)
          return sockets.length + widgetAt
        }
        let row = 0
        for (const item of node.inputs) {
          if (item.id === port.id) return row
          if (names.includes(item.name) !== true) row += 1
        }
        return -1
      }

      function portAnchor(node, kind, portId) {
        kind = node.inputs.some(p => p.id === portId) ? 'in' : 'out'
        const list = kind === 'in' ? node.inputs : node.outputs
        const port = list.find((item) => item.id === portId)
        if (port === undefined) return null
        const measured = node.wire && richViews?.registry.has(node.type) && viewOffsets.current.get(node.id)?.get(port.name)
        if (measured) {
          const left = measured.side === 'left'
          return {owner:node.id, top:node.y, side:left?'in':'out', x:node.x + (left ? BORDER : node.w - BORDER), y:node.y + measured.y}
        }
        const row = portRowIndex(node, kind, port)
        if (row < 0) return null
        return {
          // the node draws a 1px border, so port dots sit on the content box edge, not the outer box
          owner: node.id, top: node.y, side: kind, x: kind === 'in' ? node.x + BORDER : node.x + node.w - BORDER,
          y: node.y + BORDER + HEADER_H + PAD_TOP + row * PORT_H + PORT_H / 2,
        }
      }

      function setWidgetValue(nodeId, index, value, options) {
        const node = graphRef.current.nodes.find((item) => item.id === nodeId)
        if (node === undefined) return
        const widgets = Array.isArray(node.widgets) ? node.widgets.slice() : []
        while (widgets.length <= index) widgets.push(null)
        if (Object.is(widgets[index], value)) return
        widgets[index] = value
        const spec = widgetSpecsOf(node)[index]
        const widgetStore = { ...widgetStoreOf(node) }
        if (spec !== undefined) widgetStore[spec.name] = value
        if (options === undefined || options.push !== false) pushHistory()
        const current = graphRef.current
        updateGraph({
          nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, widgets, widgetStore } : item)),
          links: current.links,
        })
      }

      /** ComfyUI clamps a numeric widget to its declared range and rounds integers. */
      function clampWidgetValue(spec, value) {
        const number = Number(value)
        if (Number.isFinite(number) !== true) return value
        if (spec.type !== 'INT' && spec.type !== 'FLOAT') return value
        let next = number
        if (typeof spec.min === 'number' && next < spec.min) next = spec.min
        if (typeof spec.max === 'number' && next > spec.max) next = spec.max
        return spec.type === 'INT' ? Math.round(next) : next
      }

      function widgetStep(spec) {
        if (typeof spec.step === 'number' && spec.step > 0) return spec.step
        return spec.type === 'INT' ? 1 : 0.01
      }

      /** Dragging a number sideways scrubs it, exactly like ComfyUI's canvas widgets. */
      function scrubWidget(event, node, spec) {
        if (event.button !== 0) return
        event.stopPropagation()
        const target = event.currentTarget
        const startX = event.clientX
        const startValue = Number(Array.isArray(node.widgets) ? node.widgets[spec.index] : 0)
        const step = widgetStep(spec)
        let scrubbing = false
        if (typeof target.setPointerCapture === 'function') {
          try {
            target.setPointerCapture(event.pointerId)
          } catch {
            // The row still receives the moves without capture.
          }
        }
        const onMove = (moveEvent) => {
          const dx = moveEvent.clientX - startX
          if (scrubbing !== true && Math.abs(dx) < 3) return
          if (scrubbing !== true) {
            scrubbing = true
            pushHistory()
            const field = target.querySelector('input')
            if (field !== null) field.blur()
          }
          const base = Number.isFinite(startValue) ? startValue : 0
          setWidgetValue(node.id, spec.index, clampWidgetValue(spec, base + dx * step), { push: false })
        }
        const finish = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      }

      /** Number formatting that mirrors ComfyUI: precision follows the widget's step. */
      function formatWidgetValue(spec, value) {
        if (value === null || value === undefined) return ''
        if (spec.type !== 'INT' && spec.type !== 'FLOAT') return String(value)
        const number = Number(value)
        if (Number.isFinite(number) !== true) return String(value)
        const step = Number(spec.step)
        const precision = Number.isFinite(Number(spec.precision))
          ? Number(spec.precision)
          : Number.isFinite(step) && step > 0
            ? Math.max(0, -Math.floor(Math.log10(step)))
            : spec.type === 'INT' ? 0 : 3
        return number.toFixed(precision)
      }

      /**
       * One control row, drawn like ComfyUI's canvas widgets: a pill inset 15px from each side
       * with the label on the left and the value on the right. Multiline strings get a textarea
       * that fills the space the node reserves for them.
       */
      function renderWidgetRow(node, spec, top, height, skin) {
        const value = Array.isArray(node.widgets) ? node.widgets[spec.index] : undefined
        const stop = (event) => event.stopPropagation()
        const commit = (next) => setWidgetValue(node.id, spec.index, next)
        const shown = formatWidgetValue(spec, value)
        const row = {
          position: 'absolute',
          left: '15px',
          right: '15px',
          top: top + 'px',
          height: height + 'px',
          display: 'flex',
          alignItems: 'center',
          gap: '5px',
          boxSizing: 'border-box',
          padding: '0 10px',
          borderRadius: Math.min(5, height / 2) + 'px',
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'color-mix(in srgb, var(--nc-bg) 45%, transparent)',
          color: skin.text,
          fontSize: '12px',
          lineHeight: '1',
          overflow: 'hidden',
        }

        if (spec.multiline === true) {
          return h('div', {
            key: 'w:' + spec.index, className: 'nc-widget',
            style: { ...row, alignItems: 'stretch', padding: '4px 8px', borderRadius: '8px' },
          }, h('textarea', {
            ...NO_SPELL,
            defaultValue: shown,
            style: {
              width: '100%',
              height: '100%',
              boxSizing: 'border-box',
              background: 'transparent',
              border: 'none',
              outline: 'none',
              resize: 'none',
              color: 'inherit',
              font: 'inherit',
              lineHeight: '1.35',
              padding: 0,
            },
            onPointerDown: stop,
            onDoubleClick: stop,
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.stopPropagation()
                event.currentTarget.dataset.revert = '1'
                event.currentTarget.blur()
              }
            },
            onBlur: (event) => {
              const target = event.currentTarget
              if (target.dataset.revert === '1') {
                delete target.dataset.revert
                target.value = shown
                return
              }
              commit(target.value)
            },
          }))
        }
        const label = h('span', {
          key: 'label',
          style: {
            flex: 'none',
            maxWidth: '58%',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: 'var(--dsw-alias-label-secondary)',
          },
        }, spec.name)
        const field = {
          flex: '1 1 auto',
          minWidth: 0,
          height: '100%',
          boxSizing: 'border-box',
          background: 'transparent',
          border: 'none',
          outline: 'none',
          color: 'inherit',
          font: 'inherit',
          padding: 0,
          textAlign: 'right',
        }

        if (spec.type === 'BOOLEAN') {
          const on = value === true
          return h('div', { key: 'w:' + spec.index, className: 'nc-widget', style: row }, [
            label,
            h('span', {
              key: 'value',
              style: {
                marginLeft: 'auto',
                color: on ? skin.text : 'var(--dsw-alias-label-secondary)',
                whiteSpace: 'nowrap',
              },
            }, on ? 'true' : 'false'),
            h('span', {
              key: 'dot',
              style: {
                width: '14px',
                height: '14px',
                flex: 'none',
                borderRadius: '50%',
                background: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)',
              },
            }),
            h('button', {
              key: 'hit',
              type: 'button',
              tabIndex: -1,
              style: { position: 'absolute', inset: 0, opacity: 0, cursor: 'pointer', border: 'none', background: 'transparent' },
              onPointerDown: stop,
              onClick: (event) => {
                event.stopPropagation()
                commit(on !== true)
              },
            }),
          ])
        }

        if (spec.type === 'COMBO') {
          const declared = Array.isArray(spec.options) ? spec.options.slice() : []
          const files = spec.folder === undefined || spec.modelsRoot === undefined
            ? []
            : (fileLists[spec.modelsRoot + '|' + spec.folder] ?? [])
          const options = declared.slice()
          for (const file of files) {
            if (options.includes(file) !== true) options.push(file)
          }
          if (options.length === 0) {
            return h('div', { key: 'w:' + spec.index, className: 'nc-widget', style: row }, [label, h('input', {
              ...NO_SPELL,
              defaultValue: shown,
              style: field,
              onPointerDown: stop,
              onDoubleClick: stop,
              onKeyDown: (event) => {
                event.stopPropagation()
                if (event.key === 'Enter') event.currentTarget.blur()
                if (event.key === 'Escape') {
                  event.currentTarget.dataset.revert = '1'
                  event.currentTarget.blur()
                }
              },
              onBlur: (event) => {
                const target = event.currentTarget
                if (target.dataset.revert === '1') {
                  delete target.dataset.revert
                  target.value = shown
                  return
                }
                commit(target.value)
              },
            })])
          }
          if (options.includes(shown) !== true && shown !== '') options.unshift(shown)
          return h('div', { key: 'w:' + spec.index, className: 'nc-widget', style: row }, [
            label,
            h('span', {
              key: 'value',
              style: { marginLeft: 'auto', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
            }, [shown === '' ? '—' : shown, h('span', { key: 'chevron', style: { marginLeft: '5px', opacity: 0.6, fontSize: '9px' } }, '▾')]),
            h('div', {
              key: 'hit',
              style: { position: 'absolute', inset: 0, cursor: 'pointer' },
              onPointerDown: (event) => {
                event.stopPropagation()
                toggleComboMenu(event, node, spec, options, shown)
              },
            }),
          ])
        }

        const numeric = spec.type === 'INT' || spec.type === 'FLOAT'
        return h('div', {
          key: 'w:' + spec.index, className: 'nc-widget',
          style: row,
          onPointerDown: numeric === true
            ? (event) => scrubWidget(event, node, spec)
            : stop,
        }, [label, h('input', {
          ...NO_SPELL,
          defaultValue: shown,
          style: field,
          onPointerDown: stop,
          onDoubleClick: stop,
          onKeyDown: (event) => {
            event.stopPropagation()
            if (event.key === 'Enter') event.currentTarget.blur()
            if (event.key === 'Escape') {
              event.currentTarget.dataset.revert = '1'
              event.currentTarget.blur()
            }
          },
          onBlur: (event) => {
            const target = event.currentTarget
            if (target.dataset.revert === '1') {
              delete target.dataset.revert
              target.value = shown
              return
            }
            if (spec.type !== 'INT' && spec.type !== 'FLOAT') {
              commit(target.value)
              return
            }
            const parsed = Number(target.value)
            if (Number.isFinite(parsed) !== true) {
              target.value = shown
              return
            }
            const next = clampWidgetValue(spec, parsed)
            commit(next)
            target.value = formatWidgetValue(spec, next)
          },
        })])
      }

      /** Open the themed list under a combo pill, kept inside the panel. */
      function openComboMenu(event, node, spec, options, current) {
        const page = pageRef.current
        if (page === null) return
        const pageRect = page.getBoundingClientRect()
        const pill = event.currentTarget.parentElement ?? event.currentTarget
        comboAnchorRef.current = pill
        const pillRect = pill.getBoundingClientRect()
        const rowHeight = 22
        const estimated = Math.min(options.length, 10) * rowHeight + 8
        let width = Math.max(160, Math.round(pillRect.width))
        let top = Math.round(pillRect.bottom - pageRect.top + 2)
        if (top + estimated > pageRect.height - 8) {
          top = Math.max(8, Math.round(pillRect.top - pageRect.top - estimated - 2))
        }
        let left = Math.round(pillRect.left - pageRect.left)

        // Like the sidebar shoving the panel aside: when the library menu is open and the list
        // would land under it, slide the list to the menu's right edge instead of stacking.
        const menuRect = menuBox()
        if (menuRect !== null) {
          const overlapsVertically = top < menuRect.bottom && top + estimated > menuRect.top
          if (overlapsVertically && left < menuRect.right + 8
            && left + width > menuRect.left) {
            left = menuRect.right + 8
          }
        }

        if (left + width > pageRect.width - 8) {
          width = Math.max(140, Math.round(pageRect.width - 8 - left))
        }
        left = Math.max(8, Math.min(left, Math.round(pageRect.width - width - 8)))
        setComboMenu({ nodeId: node.id, index: spec.index, options, current, left, top, width })
      }

      /** A second press on the same pill closes the list instead of reopening it. */
      function toggleComboMenu(event, node, spec, options, current) {
        if (comboMenu !== null && comboMenu.nodeId === node.id && comboMenu.index === spec.index) {
          setComboMenu(null)
          comboAnchorRef.current = null
          return
        }
        openComboMenu(event, node, spec, options, current)
      }

      // A click anywhere outside the list closes it; a click inside must reach the item.
      React.useEffect(() => {
        if (comboMenu === null) return undefined
        const onDown = (event) => {
          const list = comboMenuRef.current
          if (list !== null && event.target instanceof Node && list.contains(event.target)) return
          // A press on the pill that owns the list is the toggle's job, not the dismiss's.
          const anchor = comboAnchorRef.current
          if (anchor !== null && event.target instanceof Node && anchor.contains(event.target)) return
          setComboMenu(null)
          comboAnchorRef.current = null
        }
        document.addEventListener('pointerdown', onDown, true)
        return () => document.removeEventListener('pointerdown', onDown, true)
      }, [comboMenu])

      function renderPortRow(node, kind, port, index, skin) {
        const isInput = kind === 'in'
        const connected = linkedPorts.get(node.id)?.has(port.id)
        const editingPort = editing !== null && (editing.kind === 'port' || editing.kind === 'portType')
          && editing.nodeId === node.id && editing.portKind === kind && editing.portId === port.id
        const editingType = editingPort && editing.kind === 'portType'
        const isHovered = hoverPort !== null && hoverPort.nodeId === node.id
          && hoverPort.kind === kind && hoverPort.portId === port.id
        const isTarget = temp !== null && temp.target !== null && temp.target !== undefined
          && temp.target.nodeId === node.id && temp.target.kind === kind && temp.target.portId === port.id
        const isOrigin = temp !== null && temp.origin !== undefined
          && temp.origin.nodeId === node.id && temp.origin.kind === kind && temp.origin.portId === port.id
        // hovered, dragged-from, or under the pointer while a link is in flight
        const active = isHovered || isTarget || isOrigin
        const rejected = isTarget && temp.ok === false
        const ringColor = rejected ? 'var(--dsw-alias-state-error-primary)' : typeColor(port.type)
        const dotSize = active ? 10 : 9
        const dot = h('div', {
          key: 'dot',
          style: isInput ? S.dotWrapIn : S.dotWrapOut,
          title: port.name + ' · ' + port.type,
          onPointerDown: (event) => onPortPointerDown(event, node, kind, port),
          onContextMenu: (event) => onPortContextMenu(event, node, kind, port),
          onPointerEnter: () => setHoverPort({ nodeId: node.id, kind, portId: port.id }),
          onPointerLeave: () => setHoverPort((current) => (current !== null
            && current.nodeId === node.id && current.kind === kind && current.portId === port.id
            ? null
            : current)),
        }, h('div', {
          style: {
            ...S.dot,
            width: dotSize + 'px',
            height: dotSize + 'px',
            background: typeColor(port.type),
            // Socket rings stay independent of the extension's card background.
            boxShadow: active
              ? '0 0 0 2px var(--nc-panel), 0 0 0 4px ' + ringColor
              : connected
                ? '0 0 0 2px var(--nc-panel), 0 0 0 3px ' + typeColor(port.type)
                : '0 0 0 2px var(--nc-panel)',
          },
        }))

        if (index === null) {
          const anchor = portAnchor(node, kind, port.id)
          if (!anchor) return null
          return h('div', {key:port.id, style:{position:'absolute', zIndex:3, left:anchor.x-node.x-BORDER-10,
            top:anchor.y-node.y-BORDER-10, width:20, height:20}}, React.cloneElement(dot,{style:{...S.dotWrapIn,marginLeft:0}}))
        }
        function inlineEditor(initial, commit) {
          return h('input', {
            ...NO_SPELL,
            key: 'input',
            autoFocus: true,
            defaultValue: initial,
            style: { ...S.portInput, color: skin.text, background: skin.input },
            onPointerDown: (event) => event.stopPropagation(),
            onDoubleClick: (event) => event.stopPropagation(),
            onKeyDown: (event) => {
              event.stopPropagation()
              if (event.key === 'Enter') event.currentTarget.blur()
              if (event.key === 'Escape') {
                cancelEditRef.current = true
                event.currentTarget.blur()
              }
            },
            onBlur: (event) => {
              const value = event.currentTarget.value
              const cancelled = cancelEditRef.current
              cancelEditRef.current = false
              setEditing(null)
              if (cancelled !== true) commit(value)
            },
          })
        }

        const label = editingPort
          ? inlineEditor(editingType ? port.type : port.name, editingType
            ? (value) => renamePortType(node.id, kind, port.id, value)
            : (value) => renamePort(node.id, kind, port.id, value))
          : h('span', {
              key: 'label',
              style: { ...S.portLabel, color: active ? skin.text : skin.muted },
              title: port.name + ' · ' + port.type,
              onDoubleClick: (event) => {
                event.stopPropagation()
                setEditing({ kind: 'port', nodeId: node.id, portKind: kind, portId: port.id })
              },
            }, port.name)

        return h('div', {
          key: kind + ':' + port.id,
          style: {
            ...S.portRow,
            ...(isInput ? S.portRowIn : S.portRowOut),
            top: PAD_TOP + index * PORT_H,
          },
        }, isInput ? [dot, label] : [label, dot])
      }

      function patchParams(node, patch) {
        const current = graphRef.current
        const live = current.nodes.find(item => item.id === node.id)
        if (!live || docs.active !== activeDoc || live.type !== node.type) return
        const widgetStore = { ...widgetStoreOf(live) }
        const widgets = [...(live.widgets || [])]
        let changed = false
        for (const spec of widgetSpecsOf(live)) {
          if (!Object.hasOwn(patch,spec.name) || Object.is(widgetStore[spec.name],patch[spec.name])) continue
          widgets[spec.index] = widgetStore[spec.name] = patch[spec.name]
          changed = true
        }
        if (!changed) return
        const drag = parameterDrag.current
        if (!drag || drag.nodeId !== node.id || !drag.recorded) pushHistory()
        if (drag && drag.nodeId === node.id) drag.recorded = true
        updateGraph({nodes:current.nodes.map(n=>n===live ? {...n,widgetStore,widgets}:n)})
      }

      async function callNode(node, action, payload = {}) {
        const state = runDetail?.nodes?.[node.id]
        if (!state || runDetail.status !== 'running' || runDetail.workflow !== currentWorkflow
          || (state.classType && state.classType !== node.type)) {
          throw Error(prefersChinese() ? '请先运行连接图' : 'Start the network first')
        }
        const response = await fetch('/node-canvas/run/' + runDetail.id + '/action', {
          method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:node.id,action,payload}),
        })
        const reply = await response.json()
        if (!reply.ok) throw Error(reply.error)
        return reply.result
      }

      function renderRich(node, spec, selected, full, skin) {
        const state = runDetail?.nodes?.[node.id]
        const running = !!state && runDetail.status === 'running' && runDetail.workflow === currentWorkflow
        const ports = [...node.inputs,...node.outputs]
        const props = {
          definition:spec.definition, title:node.title, nodeId:node.id, params:{...widgetStoreOf(node)}, selected, running, skin,
          notify:showNotice, status:state?.status, error:state?.error ?? (state && runDetail?.error),
          result:state?.result ?? (state?.value == null ? undefined : {value:state.value}),
          connected:ports.filter(p=>linkedPorts.get(node.id)?.has(p.id)).map(p=>p.name),
          t:(zh,en)=>prefersChinese()?zh:en, update:patch=>patchParams(node,patch),
          call:(action,payload) => callNode(node,action,payload),
        }
        const measure = next => {
          const old = viewOffsets.current.get(node.id)
          if (old && old.size === next.size && [...next].every(([id,p])=>old.get(id)?.y===p.y && old.get(id)?.side===p.side)) return
          viewOffsets.current.set(node.id,next)
          redrawView()
        }
        return h('div',{key:'rich',style:{position:'absolute',inset:(full?0:HEADER_H)+'px 0 0',borderRadius:'inherit'}},
          h(richViews.Boundary,{key:node.type, onFail:()=>{
            viewOffsets.current.delete(node.id)
            setFailedViews(prev=>new Set(prev).add(node.id))
            showNotice(tr('wire.missingView'))
          }, fallback:h('div',{style:{padding:12}},tr('wire.missingView'))},
            h(richViews.Content,{component:spec.component,measure,full,props})))
      }

      function renderNode(node, phantom) {
        const rich = !phantom && node.wire && !failedViews.has(node.id) && richViews?.registry.get(node.type)
        const full = rich && rich.definition.frame === 'custom'
        const selected = phantom !== true && selection.has('n:' + node.id)

        const editingTitle = phantom !== true && editing !== null && editing.kind === 'title' && editing.nodeId === node.id
        const sockets = socketInputsOf(node)
        const widgetSpecs = widgetSpecsOf(node)
        const drawnWidgets = widgetSpecs.filter((spec) => spec.hidden !== true)
        const portRows = Math.max(sockets.length, node.outputs.length)
        const overrides = extensionSkin(designer.current.ownerOf(node), () => nodeContext(node))
        const skin = nodeSkin(overrides)
        const sourceLabel = sourceLabelOf(node)
        const preview = previewOf(node)
        // An extension may add an extra area below the controls for node types it knows.
        const view = preview === null && phantom !== true ? nodeViewOf(node) : null
        const fixedWidgets = drawnWidgets.filter((spec) => spec.multiline !== true).length
        const multilineWidgets = drawnWidgets.length - fixedWidgets
        // An image preview reserves a four-row minimum, then takes whatever space is left.
        const previewMin = preview === null ? 0 : 4 * PORT_H
        // A view may need more room than two port rows; it says how much when it registers.
        const viewMin = view === null
          ? 0
          : (typeof view.minHeight === 'number' && view.minHeight > 0 ? view.minHeight : 2 * PORT_H)
        const tailMin = Math.max(previewMin, viewMin, node.wire ? 2 * PORT_H : 0)
        const minBody = portRows * PORT_H + fixedWidgets * PORT_H + multilineWidgets * 60 + tailMin
        const contentHeight = 2 * BORDER + HEADER_H + Math.max(minBody, PORT_H) + PAD_TOP + PAD_BOTTOM
        const height = rich ? Math.max(nodeHeight(node), rich.definition.minHeight || 0) : Math.max(nodeHeight(node), contentHeight)
        if (!phantom) drawnHeights.set(node.id, height)
        const leftover = Math.max(0,
          height - 2 * BORDER - HEADER_H - portRows * PORT_H - fixedWidgets * PORT_H - tailMin)
        const multilineHeight = multilineWidgets > 0
          ? Math.max(60, Math.floor(leftover / multilineWidgets))
          : PORT_H
        let cursor = portRows * PORT_H
        const widgetEls = drawnWidgets.map((spec) => {
          const rowHeight = spec.multiline === true ? multilineHeight : PORT_H
          const element = renderWidgetRow(node, spec, cursor, rowHeight, skin)
          cursor += rowHeight
          return element
        })
        const previewHeight = preview === null
          ? 0
          : Math.max(previewMin, height - 2 * BORDER - HEADER_H - cursor)
        const previewEl = preview === null
          ? null
          : renderPreview(node, preview, cursor, previewHeight, skin)
        const viewHeight = view === null
          ? 0
          : Math.max(viewMin, height - 2 * BORDER - HEADER_H - cursor)
        const viewEl = view === null
          ? null
          : h('div', {
              key: 'ext-view',
              // Everything inside this area belongs to the view: presses there are not gestures of
              // the canvas, and the view's own controls keep their clicks.
              'data-nc-view': '1',
              style: {
                position: 'absolute',
                left: '15px',
                right: '15px',
                top: cursor + 'px',
                height: viewHeight + 'px',
                display: 'flex',
                overflow: 'hidden',
              },
            }, renderNodeView(node, view, skin))
        const bodyHeight = Math.max(cursor + Math.max(previewHeight, viewHeight, node.wire ? height - 2 * BORDER - HEADER_H - PAD_TOP - PAD_BOTTOM - cursor : 0), PORT_H)
        const nodeState = phantom ? null : runDetail?.nodes?.[node.id]
        const muted = num(node.mode, 0) === 2
        const bypassed = num(node.mode, 0) === 4
        return h('div', {
          key: node.id,
          // The drag moves this element directly, without waking React.
          'data-node-id': node.id,
          // Capture before resize grips, widgets and extension views stop propagation. Leave
          // focus, text selection and pointer capture to their existing handlers.
          onPointerDownCapture: phantom ? undefined : (event) => {
            if (event.button !== 0) return
            if ((event.shiftKey || event.ctrlKey || event.metaKey) && selectionRef.current.has('n:' + node.id)) return
            if (rich && event.target.closest?.('[data-wire-body] input[type=range]')) parameterDrag.current = {nodeId:node.id}
            raiseNodes(new Set([node.id]))
          },
          style: {
            ...S.node,
            zIndex: layers.get(node.id) ?? 0,
            left: node.x,
            top: node.y,
            width: node.w,
            height,
            background: skin.body,
            borderColor: skin.border,
            // Muted nodes read as inactive; bypassed ones keep their colour but go flat.
            ...(muted ? { opacity: 0.45 } : null),
            ...(phantom === true ? { pointerEvents: 'none' } : null),
            ...(selected ? S.nodeSelected : null),
            // The node the local executor is on right now: a live edge, not a stored state.
            ...(phantom !== true && runningNodeIds.has(node.id)
              ? { outline: '2px solid var(--dsw-alias-brand-primary)', outlineOffset: '1px' }
              : null),
          },
          onPointerDown: (event) => onNodePointerDown(event, node),
          onDoubleClick: (event) => event.stopPropagation(),
          onContextMenu: (event) => onNodeContextMenu(event, node),
        }, [
          full ? null : h('div', {
            key: 'header',
            style: {
              ...S.header,
              background: bypassed === true
                ? 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, ' + skin.header + ')'
                : skin.header,
              borderBottomColor: skin.border,
            },
          }, [
            editingTitle
              ? h('input', {
                  ...NO_SPELL,
                  key: 'input',
                  autoFocus: true,
                  defaultValue: node.title,
                  style: { ...S.titleInput, color: skin.text, background: skin.input },
                  onPointerDown: (event) => event.stopPropagation(),
                  onDoubleClick: (event) => event.stopPropagation(),
                  onKeyDown: (event) => {
                    event.stopPropagation()
                    if (event.key === 'Enter') event.currentTarget.blur()
                    if (event.key === 'Escape') {
                      cancelEditRef.current = true
                      event.currentTarget.blur()
                    }
                  },
                  onBlur: (event) => {
                    const value = event.currentTarget.value
                    const cancelled = cancelEditRef.current
                    cancelEditRef.current = false
                    setEditing(null)
                    if (cancelled !== true) renameNode(node.id, value)
                  },
                })
              : h('span', {
                  key: 'title',
                  style: { ...S.titleText, color: skin.text },
                  title: node.title,
                  onDoubleClick: (event) => {
                    event.stopPropagation()
                    setEditing({ kind: 'title', nodeId: node.id })
                  },
                }, node.title === '' ? tr('node.new', { n: '' }).trim() : node.title),
            !nodeState ? null : h('span', {
              key: 'execution-status', title: nodeState.error || nodeState.resource || tr('run.' + nodeState.status),
              style: { ...S.nodeSource, color: nodeState.status === 'error' ? 'var(--dsw-alias-state-error-primary)' : skin.text },
            }, tr('run.' + nodeState.status) + (nodeState.iteration ? ' ' + nodeState.iteration : '')),
            sourceLabel === '' ? null : h('span', {
              key: 'source',
              style: {
                ...S.nodeSource, maxWidth: '35%', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap',
                color: skin.text,
                background: 'color-mix(in srgb, ' + skin.text + ' 14%, transparent)',
              },
            }, sourceLabel),
          ]),
          rich ? renderRich(node,rich,selected,full,overrides) : h('div', {
            key: 'ports',
            style: { position: 'relative', height: bodyHeight + PAD_TOP + PAD_BOTTOM },
          }, [
            ...sockets.map((port, index) => renderPortRow(node, 'in', port, index, skin)),
            ...node.outputs.map((port, index) => renderPortRow(node, 'out', port, index, skin)),
            ...widgetEls,
            node.wire && !view && !preview ? h('div', {
              key: 'wire-value', 'data-nc-view': '', 'data-wire-value': '', title: nodeState?.value ?? nodeState?.error ?? runDetail?.error ?? '',
              style: { position: 'absolute', top: PAD_TOP + cursor, left: 10, right: 10, bottom: PAD_BOTTOM,
                overflow: 'auto', userSelect: 'text', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12,
                color: skin.text, opacity: nodeState?.value == null ? 0.65 : 1 },
            }, nodeState?.value ?? nodeState?.error ?? runDetail?.error ?? (nodeState ? tr('run.' + nodeState.status) : '↔ ' + node.type)) : null,
            previewEl,
            viewEl,
            node.missing === true
              ? h('div', {
                  key: 'missing',
                  style: { ...S.noPorts, color: 'var(--dsw-alias-state-error-primary)' },
                }, tr('node.missingType', { type: node.type }))
              : portRows === 0 && widgetSpecs.length === 0
                ? h('div', { key: 'none', style: { ...S.noPorts, color: skin.muted } }, tr('node.noPorts'))
                : null,
          ]),
          ...(rich ? [...node.inputs.map(p=>renderPortRow(node,'in',p,null,skin)),...node.outputs.map(p=>renderPortRow(node,'out',p,null,skin))] : []),
          selected ? h('div', { key: 'resize-e', style: S.resizeEdgeRight, onPointerDown: (event) => onResizePointerDown(event, node, 1, 0) }) : null,
          selected ? h('div', { key: 'resize-w', style: S.resizeEdgeLeft, onPointerDown: (event) => onResizePointerDown(event, node, -1, 0) }) : null,
          selected ? h('div', { key: 'resize-s', style: S.resizeEdgeBottom, onPointerDown: (event) => onResizePointerDown(event, node, 0, 1) }) : null,
          selected ? h('div', { key: 'resize-n', style: S.resizeEdgeTop, onPointerDown: (event) => onResizePointerDown(event, node, 0, -1) }) : null,
          selected ? h('div', { key: 'resize-se', style: S.resizeCornerSE, onPointerDown: (event) => onResizePointerDown(event, node, 1, 1) }) : null,
          selected ? h('div', { key: 'resize-sw', style: S.resizeCornerSW, onPointerDown: (event) => onResizePointerDown(event, node, -1, 1) }) : null,
          selected ? h('div', { key: 'resize-nw', style: S.resizeCornerNW, onPointerDown: (event) => onResizePointerDown(event, node, -1, -1) }) : null,
          selected ? h('div', { key: 'resize-ne', style: S.resizeCornerNE, onPointerDown: (event) => onResizePointerDown(event, node, 1, -1) }) : null,
        ])
      }

      function renderLink(link, byId) {
        const fromNode = byId.get(link.from[0])
        const toNode = byId.get(link.to[0])
        if (fromNode === undefined || toNode === undefined) return null
        const from = portAnchor(fromNode, 'out', link.from[1])
        const to = portAnchor(toNode, 'in', link.to[1])
        if (from === null || to === null) return null
        const d = linkPath(from, to)
        const selected = selection.has('l:' + link.id)
        // A link takes the colour of the output it leaves, so the line and its port dot agree.
        const sourcePort = [...fromNode.outputs, ...fromNode.inputs].find((port) => port.id === link.from[1])
        const lineColor = typeColor(sourcePort === undefined ? '*' : sourcePort.type)
        // the link layer is scaled with the canvas, so widths divide by zoom to stay constant on screen
        const zoom = view.k
        return h('g', { key: link.id }, [
          h('path', {
            key: 'hit',
            'data-link-id': link.id,
            d,
            fill: 'none',
            stroke: 'transparent',
            strokeWidth: 14 / zoom,
            style: { pointerEvents: 'stroke', cursor: 'pointer' },
            onPointerDown: (event) => {
              if (event.button !== 0) return
              event.stopPropagation()
              focusShell()
              const next = event.shiftKey ? new Set(selectionRef.current) : new Set()
              next.add('l:' + link.id)
              select(next, false)
            },
            onContextMenu: (event) => openMenu(event, [
              {
                glyph: 'trash', danger: true, label: tr('menu.delete'),
                run: () => {
                  pushHistory()
                  const current = graphRef.current
                  updateGraph({
                    nodes: current.nodes,
                    links: current.links.filter((item) => item.id !== link.id),
                  })
                  select(new Set())
                },
              },
            ]),
          }),
          h('path', {
            key: 'line',
            'data-link-id': link.id,
            d,
            fill: 'none',
            stroke: selected ? 'var(--dsw-alias-brand-primary)' : lineColor,
            strokeWidth: (selected ? 2.4 : 1.8) / zoom,
            strokeLinecap: 'round',
          }),
        ])
      }

      function renderMenu() {
        return menu && h(CanvasMenu, { key: 'menu', menu, dismiss: () => setMenu(null), focusShell })
      }

      function renderProperties() {
        if (props === null) return null
        const node = graph.nodes.find((item) => item.id === props.nodeId)
        if (node === undefined) return null
        return h('div', {
          key: 'props',
          className: 'nc-properties', style: S.propsBackdrop,
          onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); closeNodeProperties() } },
          onPointerDown: (event) => {
            event.stopPropagation()
            closeNodeProperties()
          },
          onContextMenu: (event) => {
            event.preventDefault()
            event.stopPropagation()
          },
        }, h('div', {
          role: 'dialog',
          'aria-label': tr('props.title'),
          style: S.propsCard,
          onPointerDown: (event) => event.stopPropagation(),
        }, [
          h('div', { key: 'head', style: S.propsHead }, [
            h('span', { key: 'title', style: S.propsTitle }, tr('props.title')),
            h('button', {
              key: 'close',
              type: 'button',
              title: tr('props.done'),
              'aria-label': tr('props.done'),
              style: S.iconBtn,
              onClick: closeNodeProperties,
            }, Glyph('close', 15)),
          ]),
          h('label', { key: 'label-name', style: S.fieldLabel }, tr('props.name')),
          h('input', {
            ...NO_SPELL,
            key: 'name',
            autoFocus: true,
            defaultValue: node.title,
            style: S.fieldInput,
            onPointerDown: (event) => event.stopPropagation(),
            onChange: (event) => setNodeTitle(node.id, event.target.value),
            onKeyDown: (event) => {
              event.stopPropagation()
              if (event.key === 'Enter' || event.key === 'Escape') closeNodeProperties()
            },
          }),
          h('label', { key: 'label-type', style: S.fieldLabel }, tr('props.type')),
          h('input', {
            ...NO_SPELL,
            key: 'type',
            defaultValue: node.type,
            placeholder: tr('props.typeHint'),
            spellCheck: false,
            style: S.fieldInput,
            onPointerDown: (event) => event.stopPropagation(),
            onChange: (event) => setNodeType(node.id, event.target.value),
            onKeyDown: (event) => {
              event.stopPropagation()
              if (event.key === 'Enter' || event.key === 'Escape') closeNodeProperties()
            },
          }),
          h('div', { key: 'size', style: S.sizeGrid }, [
            h('div', { key: 'w' }, [
              h('label', { key: 'label', style: S.fieldLabel }, tr('props.width')),
              h('input', {
                ...NO_SPELL,
                key: 'input',
                type: 'number',
                min: 1,
                defaultValue: Math.round(node.w - 2 * BORDER),
                style: S.sizeInput,
                onPointerDown: (event) => event.stopPropagation(),
                onKeyDown: (event) => {
                  event.stopPropagation()
                  if (event.key === 'Enter') event.currentTarget.blur()
                },
                onBlur: (event) => setNodeSize(node.id, Number(event.currentTarget.value), undefined),
              }),
            ]),
            h('div', { key: 'h' }, [
              h('label', { key: 'label', style: S.fieldLabel }, tr('props.height')),
              h('input', {
                ...NO_SPELL,
                key: 'input',
                type: 'number',
                min: 1,
                defaultValue: Math.round(nodeHeight(node) - 2 * BORDER - HEADER_H),
                style: S.sizeInput,
                onPointerDown: (event) => event.stopPropagation(),
                onKeyDown: (event) => {
                  event.stopPropagation()
                  if (event.key === 'Enter') event.currentTarget.blur()
                },
                onBlur: (event) => setNodeSize(node.id, undefined, Number(event.currentTarget.value)),
              }),
            ]),
          ]),
          h('label', { key: 'label-widgets', style: S.fieldLabel }, tr('props.widgets')),
          h('textarea', {
            ...NO_SPELL,
            key: 'widgets',
            rows: 3,
            spellCheck: false,
            placeholder: '[]',
            value: props.widgetsText,
            style: S.fieldArea,
            onPointerDown: (event) => event.stopPropagation(),
            onChange: (event) => {
              const value = event.currentTarget.value
              const ok = applyWidgetsText(node.id, value)
              setProps((current) => (current === null
                ? current
                : { ...current, widgetsText: value, widgetsError: ok ? null : tr('props.widgetsError') }))
            },
          }),
          props.widgetsError === null || props.widgetsError === undefined
            ? null
            : h('div', { key: 'widgets-error', style: S.fieldError }, props.widgetsError),
          h('div', { key: 'widgets-hint', style: S.fieldHint }, tr('props.widgetsHint')),
          h('div', { key: 'foot', style: S.propsFoot }, [
            h('button', {
              key: 'done',
              type: 'button',
              style: S.primary,
              onClick: closeNodeProperties,
            }, tr('props.done')),
          ]),
        ]))
      }

      function renderMinimap() {
        if (graph.nodes.length === 0 || shellReady !== true || compact) return null
        // The box and the gate both come from the shell's own rect, read here; the resize observer
        // only reports the one crossing that has to change the tree.
        const shellRect = shellRef.current === null ? null : shellRef.current.getBoundingClientRect()
        if (shellRect === null) return null
        const width = 168
        const height = 108
        const pad = 10
        const bounds = boundsOf(graph.nodes)
        const graphWidth = Math.max(40, bounds.maxX - bounds.minX)
        const graphHeight = Math.max(40, bounds.maxY - bounds.minY)
        const scale = Math.min((width - pad * 2) / graphWidth, (height - pad * 2) / graphHeight)
        const ox = (width - graphWidth * scale) / 2 - bounds.minX * scale
        const oy = (height - graphHeight * scale) / 2 - bounds.minY * scale
        miniGeomRef.current = { ox, oy, scale }
        // The viewport box follows the shell's live rectangle, read in the same render.
        const boxView = view
        const boxSize = { w: shellRect.width, h: shellRect.height }
        const viewport = {
          x: -boxView.x / boxView.k,
          y: -boxView.y / boxView.k,
          w: (boxSize.w > 0 ? boxSize.w : width) / boxView.k,
          h: (boxSize.h > 0 ? boxSize.h : height) / boxView.k,
        }
        const children = graph.nodes.map((node) => h('rect', {
          key: node.id,
          ref: (element) => {
            if (element === null) miniNodesRef.current.delete(node.id)
            else miniNodesRef.current.set(node.id, element)
          },
          x: ox + node.x * scale,
          y: oy + node.y * scale,
          width: Math.max(2, node.w * scale),
          height: Math.max(2, nodeHeight(node) * scale),
          rx: 1.5,
          fill: 'var(--dsw-alias-label-secondary)',
          // Light enough that the crosshair pointer stays readable over a dense block of them.
          opacity: 0.3,
        }))
        children.push(h('rect', {
          key: 'viewport',
          ref: viewportRectRef,
          x: ox + viewport.x * scale,
          y: oy + viewport.y * scale,
          width: Math.max(4, viewport.w * scale),
          height: Math.max(4, viewport.h * scale),
          rx: 2,
          fill: 'none',
          stroke: 'var(--dsw-alias-brand-primary)',
          strokeWidth: 1.2,
          opacity: 0.9,
        }))
        return h('div', {
          key: 'minimap',
          style: {
            ...S.minimap,
            pointerEvents: 'auto',
            // The overview belongs to the window, not to the graph: it sits in the shell and
            // cancels the page's own slide with the same transition, so it never moves on screen
            // while the sheet travels under it.
            transform: pageShift === 0 ? 'none' : 'translateX(' + (-pageShift) + 'px)',
            transition: animating ? 'transform ' + DOOR_MS + 'ms ease' : 'none',
          },
          title: tr('minimap'),
          onPointerDown: onMinimapPointerDown,
          onPointerMove: onMinimapPointerMove,
          onPointerUp: onMinimapPointerUp,
          onPointerCancel: onMinimapPointerUp,
        }, h('svg', {
          width,
          height,
          viewBox: '0 0 ' + width + ' ' + height,
          style: { display: 'block' },
        }, children))
      }

      const nodeCount = graph.nodes.length
      const visible = visibleGraph(graph, view, shellSize())
      const byId = visible.byId
      // Derived from the door's slide state; everything below the toolbar reads these, so they
      // are computed first.
      const animating = slide !== null && slide.animate === true
      const canvasShift = slide === null ? 0 : slide.content
      const pageShift = slide === null ? 0 : slide.page

      /**
       * A window centred in the sheet: widening it by cell.left would move the centre by half of
       * that, so the half-shift cancels the jump and animates it back to the new centre.
       */
      function doorCentered(base) {
        return {
          transform: base + ' translateX(' + (-pageShift / 2) + 'px)',
          transition: animating ? 'transform ' + DOOR_MS + 'ms ease' : 'none',
        }
      }

      /**
       * Chrome anchored to the sheet's right edge travels with the slide; this cancels exactly
       * that shift, on the same clock, so the element keeps its place on screen. It rides in its
       * own layer so the pixels are rasterised once instead of per frame.
       */
      function doorPinned() {
        return {
          transform: 'translate3d(' + (-pageShift) + 'px, 0, 0)',
          transition: animating ? 'transform ' + DOOR_MS + 'ms ease' : 'none',
          backfaceVisibility: 'hidden',
        }
      }

      const missingTypes = [...new Set(graph.nodes.filter(n => n.missing).map(n => n.type))]
      // The canvas always *is* one library workflow, so the run it follows is that workflow's.
      const localRun = currentWorkflow === null ? null : (latestRun(currentWorkflow) ?? null)
      const localRunning = localRun !== null && localRun.status === 'running'
      // The graph node the local executor is on. Only a local run reports this: a mapped
      // ComfyUI workflow runs somewhere else and has no per-node picture to offer.
      const runningNodeIds = new Set(localRunning ? (localRun.active ?? [localRun.current]).filter(Boolean).map((task) => task.node) : [])

      const task = localRun
      const stopping = task?.cancelling || task?.cleaning
      const taskActive = task?.status === 'running'
      function runCurrentDocument() {
        if (stopping) return
        if (!currentWorkflow) {
          if (!docs.pending) {
            docs.pending = activeDoc
            setPendingSource(activeDoc.home)
          }
          askToSavePending()
        } else void runWorkflow(currentWorkflow, currentHome)
      }
      const review = localRunning && localRun.active?.find(item => item.status === 'waiting_user')
      const [controlBusy, setControlBusy] = React.useState(false)
      async function controlTask(action, accepted) {
        if (!localRun || controlBusy || stopping) return
        setControlBusy(true)
        try {
          const response = await fetch('/node-canvas/run/' + localRun.id + '/' + action, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(action === 'review' ? { canvasId: review.node, accepted } : {}),
          })
          const result = await response.json()
          if (!response.ok || !result.ok) throw new Error(result.error ?? 'HTTP ' + response.status)
        } catch (error) { showNotice(error.message) }
        finally { await runController.refreshRuns(); setControlBusy(false) }
      }
      function controlButton(key, action) {
        return h('button', { key, type: 'button', onClick: action, disabled: controlBusy || !!stopping,
          style: { ...S.iconBtn, width: 'auto', padding: '0 8px', fontSize: '12px', whiteSpace: 'nowrap' },
        }, tr('run.' + key))
      }
      const toolbar = h('div', { key: 'toolbar', ref: toolbarRef, className: 'nc-toolbar-scroll', style: S.toolbar }, [
        h('button', {
          key: 'brand', className: 'nc-brand',
          type: 'button',
          title: windowFull ? tr('fullscreen.exit') : tr('fullscreen.enter'),
          'aria-label': windowFull ? tr('fullscreen.exit') : tr('fullscreen.enter'),
          'aria-pressed': windowFull,
          style: windowFull ? { ...S.brand, ...S.brandOn } : S.brand,
          onClick: toggleWindowState,
        }, [
          h('span', { key: 'icon', style: S.iconSlot }, PanelGlyph(18)),
          h('span', { key: 'text', style: S.brandText }, tr('title')),
        ]),
        h('div', { key: 'sep1', style: S.sep }),
        h('button', {
          key: 'bar-menu',
          ref: barMenuButtonRef,
          type: 'button',
          title: tr('barMenu'),
          'aria-label': tr('barMenu'),
          'aria-expanded': barMenu !== null,
          style: barMenu !== null ? { ...S.iconBtn, ...S.iconBtnOn } : S.iconBtn,
          onClick: toggleBarMenu,
        }, Glyph('bars', 16)),
        iconButton('undo', tr('undo'), undo, { off: history.past.length === 0 }),
        iconButton('redo', tr('redo'), redo, { off: history.future.length === 0 }),
        h('div', { key: 'sep2', style: S.sep }),
        iconButton('grid', tr('grid'), () => setView({ ...viewRef.current, grid: view.grid !== true }), { on: view.grid === true }),
        iconButton('save', currentWorkflow === null ? tr('save') : tr('save') + ' · ' + currentWorkflow, saveWorkflow),
        iconButton('saveAs', tr('saveAs'), saveWorkflowAs),
        iconButton('exportWorkflow', tr('exportWorkflow'), exportWorkflow),
        h('button', { key: 'run-current', className: taskActive ? 'nc-run nc-stop' : 'nc-run', type: 'button', onClick: runCurrentDocument,
          disabled: !!stopping || (!taskActive && graph.nodes.length === 0),
          title: (taskActive ? tr('workflow.stop') : tr('workflow.run')) + ' · ' + (currentWorkflow ?? tr('workflow.unnamed')),
          style: { ...S.primary, gap: '6px', whiteSpace: 'nowrap', boxSizing: 'border-box' },
        }, [h('span',{key:'glyph'},Glyph(taskActive ? 'stop' : 'play',16)),
          stopping ? tr('run.stopping') : taskActive ? tr('run.stop') : tr('run.start')]),
        runDetail ? controlButton('detail', () => setInspectRun(true)) : null,
        review ? h('span', { key: 'review', role: 'status', title: review.message,
          style: { display:'flex', alignItems:'center', gap:'4px', fontSize:'12px', whiteSpace:'nowrap' },
        }, [h('span', { key:'prompt',style:{maxWidth:'32ch',overflow:'hidden',textOverflow:'ellipsis'} }, review.message || tr('run.waiting_user')),
          controlButton('accept', () => controlTask('review', true)), controlButton('reject', () => controlTask('review', false))]) : null,
        // Extension actions sit with the core tools: same size, same behaviour, additive only.
        ...extensionFeatures.toolbarActions.map((action) => h('button', {
          key: 'ext-action:' + action.id,
          type: 'button',
          title: action.title ?? action.id,
          'aria-label': action.title ?? action.id,
          style: S.iconBtn,
          onClick: () => {
            try {
              Promise.resolve(action.run(extensionHelpers())).catch(error => showNotice(error.message))
            } catch (error) {
              showNotice(error instanceof Error ? error.message : String(error))
            }
          },
        }, typeof action.icon === 'string'
          ? Glyph(action.icon, 15)
          : h('span', { style: { fontSize: '11px', padding: '0 2px' } }, action.label ?? action.id))),
        // Right-hand side: run the canvas (the one temporary workflow) and show whether it is
        // the saved library workflow or a draft.
        h('div', {
          key: 'workflow-state', className: 'nc-document-state',
          style: {
            marginLeft: 'auto',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            // The sheet slides under this cluster; the counter-shift keeps it still.
            ...doorPinned(),
          },
        }, [
          currentWorkflow ? h('span', { key: 'document-name', className: 'nc-document-name', title: currentWorkflow,
            style: { maxWidth: '16ch', textOverflow: 'ellipsis', whiteSpace: 'nowrap', overflow: 'hidden', fontSize: '12px' },
          }, currentWorkflow) : null,
          task?.error ? h('span', { key: 'run-error', role: 'alert', title: task.error,
            style: { color: 'var(--dsw-alias-state-error-primary)', maxWidth:'22ch', fontSize:'12px', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' },
          }, taskActive ? tr('run.offline') : task.error) : null,
          (saveIssue || unsaved) ? h('button', {
            key: 'save-state', className: 'nc-save-state', type: 'button', title: saveIssue ? saveIssue + ' · ' + tr('saveAs') : tr('save'),
            onClick: saveIssue ? saveWorkflowAs : saveWorkflow,
            style: { ...S.iconBtn, width: 'auto', padding: '0 9px', fontSize: '12px', whiteSpace: 'nowrap',
              background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-state-warn-primary)' },
          }, saveIssue ? tr('notice.paused') : tr('workflow.unsaved')) : null,
          missingTypes.length ? h('button', {
            key: 'missing-types', type: 'button', title: missingTypes.join('\n'),
            style: { ...S.iconBtn, width: 'auto', padding: '0 8px', color: 'var(--dsw-alias-state-warn-primary)' },
            onClick: () => openSettings(EXTENSIONS_SECTION),
          }, tr('workflow.reading.missing') + ' · ' + missingTypes.length) : null,
          avatarGlyph(30, true),
          h('button', {
            key: 'extensions',
            type: 'button',
            title: tr('extensions.open'),
            'aria-label': tr('extensions.open'),
            'aria-expanded': extensionMenu,
            style: extensionMenu ? { ...S.iconBtn, ...S.iconBtnOn } : S.iconBtn,
            onClick: () => {
            setExtensionHover(null)
            setExtensionMenu((open) => open !== true)
          },
          }, Glyph('puzzle', 15)),
        ]),
      ])

      // SVG-native transform: a CSS transform on the <svg> scales around its centre, which is
      // what detached the links from the nodes while zooming.
      const canvasTransform = 'translate(' + view.x + ' ' + view.y + ') scale(' + view.k + ')'

      const linksSvg = h('svg', {
        key: 'links',
        style: S.linksSvg,
        'aria-hidden': true,
      }, h('g', { transform: canvasTransform }, visible.links.map((link) => renderLink(link, byId))))

      // The phantom lives in graph space, so it lands exactly where the node will: same size,
      // same zoom, same position on screen.
      const dragPhantom = nodeDrag === null || nodeDrag.inside === true || nodeDrag.node === null
        ? null
        : h('div', {
            key: 'drag-phantom',
            ref: phantomRef,
            style: { position: 'absolute', left: 0, top: 0, zIndex: layers.size + 1, pointerEvents: 'none' },
          }, renderNode(nodeDrag.node, true))

      const nodesLayer = h('div', {
        key: 'nodes',
        style: { ...S.nodesLayer, transform: 'translate(' + view.x + 'px, ' + view.y + 'px) scale(' + view.k + ')' },
      }, [richViews ? h('style',{key:'kit-css'},richViews.css):null, ...visible.nodes.map((node) => renderNode(node)), dragPhantom])

      const overlaySvg = h('svg', {
        key: 'overlay',
        style: S.linksSvg,
        'aria-hidden': true,
      }, h('g', { transform: canvasTransform }, temp === null ? null : h('path', {
        d: temp.kind === 'out' ? linkPath(temp.from, temp.to) : linkPath(temp.to, temp.from),
        fill: 'none',
        stroke: temp.ok ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-state-error-primary)',
        strokeWidth: 2 / view.k,
        strokeDasharray: 7 / view.k + ' ' + 5 / view.k,
        strokeLinecap: 'round',
      })))

      const marqueeEl = marquee === null ? null : h('div', {
        key: 'marquee',
        ref: marqueeRef,
        style: {
          position: 'absolute',
          left: view.x + marquee.x * view.k,
          top: view.y + marquee.y * view.k,
          width: marquee.w * view.k,
          height: marquee.h * view.k,
          border: '1px solid var(--dsw-alias-brand-primary)',
          background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)',
          borderRadius: '2px',
          pointerEvents: 'none',
        },
      })

      const emptyEl = nodeCount === 0
        ? h('div', {
            key: 'empty',
            style: {
              ...S.emptyWrap,
              // The card is centred in the shell, but only half of the widening is visible while
              // the sheet travels; half the counter keeps it centred in what the eye can see.
              transform: pageShift === 0 ? 'none' : 'translateX(' + (-pageShift / 2) + 'px)',
              transition: animating ? 'transform ' + DOOR_MS + 'ms ease' : 'none',
              willChange: animating ? 'transform' : 'auto',
            },
          }, h('div', {
            style: S.emptyCard,
            onPointerDown: (event) => event.stopPropagation(),
          }, [
            h('div', { key: 'icon', style: S.emptyIcon }, PanelGlyph(34)),
            h('div', { key: 'title', style: S.emptyTitle }, tr('empty.title')),
            h('div', { key: 'sub', style: S.emptySub }, tr('empty.sub')),
          ]))
        : null

      const noticeEl = h(NoticeBanner, { key: 'notice', hidden: slide !== null })

      // The graph lives in this sheet; it is translated opposite to the door so the nodes keep
      // their screen position while the chrome slides.
      // Everything that pans together; the overview sits outside it so it stays put.
      // The grid sheet is oversized and rides inside the panned layer, so it travels with the
      // graph by transform alone — no gaps at the edges and no per-frame background repaint.
      const gridLayer = h('div', {
        key: 'grid',
        style: {
          position: 'absolute',
          left: -GRID_MARGIN + 'px',
          top: -GRID_MARGIN + 'px',
          width: 'calc(100% + ' + GRID_MARGIN * 2 + 'px)',
          height: 'calc(100% + ' + GRID_MARGIN * 2 + 'px)',
          pointerEvents: 'none',
          ...gridStyle(),
        },
      })

      const graphLayer = h('div', {
        key: 'graph',
        ref: graphLayerRef,
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: '100%',
          height: '100%',
          pointerEvents: 'none',
        },
      }, [gridLayer, linksSvg, nodesLayer, overlaySvg, marqueeEl])

      const canvasContent = h('div', {
        key: 'content',
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: '100%',
          height: '100%',
          pointerEvents: 'none',
          transform: canvasShift === 0 ? 'none' : 'translateX(' + canvasShift + 'px)',
          willChange: animating ? 'transform' : 'auto',
          transition: animating ? 'transform ' + DOOR_MS + 'ms ease' : 'none',
        },
      }, [graphLayer])
      const shell = h('div', {
        key: 'shell',
        ref: shellRef,
        tabIndex: 0,
        role: 'application',
        'aria-label': tr('title'),
        style: S.shell,
        onPointerDown: onShellPointerDown,
        onPointerMove: onShellPointerMove,
        onPointerUp: onShellPointerUp,
        onPointerCancel: onShellPointerCancel,
        onContextMenu: onShellContextMenu,
      }, [canvasContent, renderMinimap(), emptyEl, noticeEl, renderMenu(), renderProperties()])

      // Where the menu is, in the only frame the panel has: the page. Everything else about it —
      // the band under it, both drag handles — is a calc() of these three variables, so a window
      // resize is the browser's job rather than a state update here.
      const menuGeometry = barMenu === null
        ? null
        : {
            '--nc-menu-top': barMenu.top + 'px',
            '--nc-menu-w': barMenu.width + 'px',
            '--nc-menu-split': String(barMenu.split),
            // The room below the toolbar, split between the menu and the band under it. Both are
            // plain calc() of the page height, so a resize needs no code at all.
            '--nc-menu-h': 'calc((100% - var(--nc-menu-top) - 6px) * var(--nc-menu-split))',
            '--nc-menu-room': 'calc((100% - var(--nc-menu-top) - 6px) * (1 - var(--nc-menu-split)))',
          }
      // The width the drawn menu takes: the asked-for width, clipped to the page.
      const menuDrawnWidth = 'min(calc(100% - 16px), var(--nc-menu-w))'

      // A flush sheet is measured against the viewport, not against a snapshot of it: its width
      // and its height below the toolbar are viewport units, so dragging a window edge while the
      // door is open needs no listener and cannot be a frame late.
      const doorAnchored = door !== null && door.flush === true && Math.abs(door.left) <= 1
      const pageBase = door === null
        ? S.page
        : {
            ...S.page,
            position: 'fixed',
            left: door.left + 'px',
            top: door.top + 'px',
            width: doorAnchored ? '100%' : door.width + 'px',
            height: doorAnchored ? 'calc(100vh - ' + door.top + 'px)' : door.height + 'px',
            zIndex: 100,
            transform: pageShift === 0 ? 'none' : 'translateX(' + pageShift + 'px)',
            // Promoted before the slide starts, not on the same frame: a layer created mid-flight
            // re-rasterises the chrome once, which reads as a flicker.
            willChange: 'transform',
            boxShadow: animating ? '0 0 34px rgba(0, 0, 0, 0.30)' : 'none',
            // only transform animates: the layout never moves, so nothing has to chase it
            transition: animating ? 'transform ' + DOOR_MS + 'ms ease' : 'none',
          }
      const pageStyle = menuGeometry === null ? pageBase : { ...pageBase, ...menuGeometry }

      /**
       * The menu's footprint in page coordinates, read from the elements that are drawn. Nothing
       * here is cached: a resize, a drag or the door changes the rect and the next call follows.
       */
      function menuBox() {
        if (barMenu === null || barMenu.open !== true) return null
        const page = pageRef.current
        const menu = menuElRef.current
        if (page === null || menu === null) return null
        const pageRect = page.getBoundingClientRect()
        const rect = menu.getBoundingClientRect()
        const band = bandElRef.current
        const bottom = band === null ? rect.bottom : band.getBoundingClientRect().bottom
        return {
          left: rect.left - pageRect.left,
          right: rect.right - pageRect.left,
          top: rect.top - pageRect.top,
          bottom: bottom - pageRect.top,
        }
      }

      /** True while the pointer is over the menu or the band it opened. */
      function menuContains(clientX, clientY) {
        if (barMenu === null) return false
        const menu = menuElRef.current
        if (menu === null) return false
        const rect = menu.getBoundingClientRect()
        const band = bandElRef.current
        const bottom = band === null ? rect.bottom : band.getBoundingClientRect().bottom
        return clientX >= rect.left && clientX <= rect.right
          && clientY >= rect.top && clientY <= bottom
      }

      function clientToGraph(clientX, clientY) {
        const shell = shellRef.current
        if (shell === null) return null
        const rect = shell.getBoundingClientRect()
        const current = viewRef.current
        return {
          x: (clientX - rect.left - current.x) / current.k,
          y: (clientY - rect.top - current.y) / current.k,
        }
      }

      /** The compact miniature that rides the cursor while it is still inside the library. */
      function placeGhost(clientX, clientY) {
        const ghost = ghostRef.current
        const page = pageRef.current
        if (ghost === null || page === null) return
        const pageRect = page.getBoundingClientRect()
        ghost.style.transform = 'translate(' + Math.round(clientX - pageRect.left + 14) + 'px, '
          + Math.round(clientY - pageRect.top + 14) + 'px)'
      }

      /** Put the life-size phantom where the node would actually land, in graph coordinates. */
      function placePhantom(point) {
        const phantom = phantomRef.current
        if (phantom === null || point === null) return
        phantom.style.transform = 'translate('
          + Math.round(point.x - NODE_W / 2) + 'px, ' + Math.round(point.y - 14) + 'px)'
      }

      function startNodeDrag(event, entry) {
        if (event.button !== 0) return
        event.preventDefault()
        const row = event.currentTarget
        if (typeof row.setPointerCapture === 'function') {
          try {
            row.setPointerCapture(event.pointerId)
          } catch {
            // Capture is an optimisation; the row's own handlers still see the moves.
          }
        }
        const phantom = nodeForType(entry, { x: 0, y: 0 })
        nodeDragRef.current = { entry, inside: true, point: null, clientX: event.clientX, clientY: event.clientY }
        setNodePreview(null)
        // The phantom is drawn at the origin and moved by transform, so its own offset must be
        // zero: `nodeForType` centres a node on its anchor and would otherwise bias it by half
        // a node width.
        setNodeDrag({ def: entry.def, inside: true, node: { ...phantom, x: 0, y: 0 } })
      }

      function moveNodeDrag(event) {
        const drag = nodeDragRef.current
        if (drag === null) return
        drag.clientX = event.clientX
        drag.clientY = event.clientY
        const inside = menuContains(event.clientX, event.clientY)
        const point = inside ? null : clientToGraph(event.clientX, event.clientY)
        drag.point = point
        if (inside !== drag.inside) {
          drag.inside = inside
          // Crossing the border swaps the compact miniature for the life-size phantom.
          setNodeDrag((current) => (current === null ? current : { ...current, inside }))
        }
        if (inside) placeGhost(event.clientX, event.clientY)
        else placePhantom(point)
      }

      function endNodeDrag(event, cancelled) {
        const drag = nodeDragRef.current
        nodeDragRef.current = null
        setNodeDrag(null)
        if (drag === null || cancelled === true) return
        // Releasing over the menu means "never left the library": nothing is placed.
        if (menuContains(event.clientX, event.clientY)) return
        const point = clientToGraph(event.clientX, event.clientY)
        if (point === null) return
        createFromType(drag.entry, point)
      }

      function showNodePreview(event, def) {
        previewAnchor.current = event.currentTarget
        setNodePreview({ def })
      }

      // The ghost is positioned imperatively so a drag never re-renders the graph.
      React.useLayoutEffect(() => {
        if (nodeDrag === null) return
        const drag = nodeDragRef.current
        if (drag === null) return
        if (drag.inside === true) placeGhost(drag.clientX, drag.clientY)
        else placePhantom(drag.point)
      }, [nodeDrag])

      const libraryRows = {
        hint: (text) => h('div', { key: 'hint:' + text, style: S.libraryHint }, text),
        packRow: (pack) => {
          const expanded = openPack === pack.id
          return h('button', {
            key: 'pack:' + pack.id, className: 'nc-library-row',
            type: 'button',
            title: [pack.name, pack.id, ...(pack.sources || []), pack.error].filter(Boolean).join(' · '),
            style: S.typeRow,
            onClick: () => setOpenPack(expanded ? null : pack.id),
          }, [
            h('span', { key: 'name', style: S.typeName }, pack.name),
            pack.sources?.length ? h('span', { key: 'source', style: { color: 'var(--nc-muted)', maxWidth: '40%', fontSize: '11px', whiteSpace: 'nowrap', overflow:'hidden', textOverflow:'ellipsis' } }, pack.sources.join(' · ')) : null,
            h('span', { key: 'chevron', style: S.typeChevron }, expanded ? '▾' : '▸'),
          ])
        },
        packOpen: (packOrId) => openPack === (typeof packOrId === 'string' ? packOrId : packOrId?.id),
        nodeRow: (pack, def) => h('button', {
          key: 'node:' + pack.id + ':' + def.type, className: 'nc-library-row',
          type: 'button',
          title: def.type,
          style: S.nodeRow,
          onPointerDown: (event) => startNodeDrag(event, { def, pack }),
          onPointerMove: moveNodeDrag,
          onPointerUp: (event) => endNodeDrag(event, false),
          onPointerCancel: (event) => endNodeDrag(event, true),
          onPointerEnter: (event) => {
            if (nodeDragRef.current === null) showNodePreview(event, def)
          },
          onPointerLeave: () => {
            if (nodeDragRef.current === null) setNodePreview(null)
          },
        }, [
          h('span', { key: 'name', style: S.nodeName }, [
            h('span', { key: 'dot', style: S.nodeDot }),
            h('span', { key: 'text' }, def.display_name || def.type),
          ]),
        ]),
      }

      /**
       * One pack with its nodes, unfolded in place. The band under the menu holds these, so they are
       * a flat list.
       */
      function libraryPackRows(list) {
        const rows = []
        for (const pack of list) {
          rows.push(libraryRows.packRow(pack))
          if (libraryRows.packOpen(pack) !== true) continue
          if (typeof pack.error === 'string' && pack.error !== '') rows.push(libraryRows.hint(pack.error))
          for (const def of Array.isArray(pack.nodes) ? pack.nodes : []) rows.push(libraryRows.nodeRow(pack, def))
        }
        return rows
      }

      const shownPacks = filterPacks(packs, packSearch)
      const packRows = [h('input', {
        key: 'search', type: 'search', value: packSearch, placeholder: tr('library.search'), 'aria-label': tr('library.search'),
        onChange: e => setPackSearch(e.target.value), onKeyDown: e => { if (e.key !== 'Escape') e.stopPropagation() },
        style: { width:'100%', padding:'6px 8px', boxSizing:'border-box', background:'var(--nc-bg)', color:'var(--nc-ink)', border:'1px solid var(--nc-line)', borderRadius:6, fontSize:12 },
      })]
      if (!packsReady) packRows.push(libraryRows.hint(tr('library.loading')))
      else if (!shownPacks.length) packRows.push(libraryRows.hint(tr(packSearch.trim() ? 'library.noMatches' : 'library.empty')))
      else packRows.push(...libraryPackRows(shownPacks))
      /** The one-word state a library row reports for a document it holds. */
      function readingCapsule(item) {
        const reading = readingOf(item)
        const tone = reading === 'local'
          ? 'var(--dsw-alias-state-success-primary)'
          : reading === 'missing'
            ? 'var(--dsw-alias-state-warn-primary)'
            : 'var(--dsw-alias-label-secondary)'
        return h('span', {
          key: 'reading',
          style: {
            ...S.workflowState,
            background: 'color-mix(in srgb, ' + tone + ' 16%, var(--dsw-alias-bg-base))',
            color: tone,
          },
        }, reading === 'local'
          ? tr('workflow.reading.local')
          : reading === 'missing'
            ? tr('workflow.reading.missing')
            : reading === 'unknown' ? tr('workflow.reading.unknown') : tr('workflow.reading.foreign'))
      }

      const workflowParts = WorkflowList({
        activeSource,
        currentWorkflow,
        currentHome,
        pendingSource,
        newWorkflowAsk,
        setNewWorkflowAsk,
        canStartWorkflow: () => true,
        importerOf,
        pickWorkflowFile,
        startPendingWorkflow,
        openPendingWorkflow,
        discardPendingWorkflow,
        deleteWorkflow,
        renameWorkflow,
        setDialog,
        setRunHover,
        scheduleRunHide,
        cancelRunHide,
        readingCapsule,
        workflowRunState,
        pageRef,
        openMenu,
        workflows,
        workflowsReady,
        openWorkflow,
        readingOf,
      })
      const workflowRows = workflowParts.rows
      // The band slides down out of the menu like a sash window: the slot is already at its final
      // size and the panel inside travels from above it into place, so the content moves with it
      // instead of being revealed line by line.
      const bandStyle = h('style', { key: 'band-style' },
        '@keyframes node-canvas-band-in{from{transform:translateY(-100%);opacity:0}to{transform:translateY(0);opacity:1}}'
        + '@keyframes node-canvas-band-out{from{transform:translateY(0);opacity:1}to{transform:translateY(-100%);opacity:0}}'
        + '.nc-combo-item{display:flex;align-items:center;height:22px;padding:0 8px;border-radius:5px;font-size:12px;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
        + '.nc-combo-item:hover{background:var(--dsw-alias-bg-layer-2)}'
        + '.nc-combo-item[data-selected="true"]{color:var(--dsw-alias-brand-primary)}'
        + `
          .nc-workspace .nc-toolbar-scroll,.nc-workspace .nc-menu-scroll,.nc-workspace .nc-actions,.nc-workspace .nc-form,.nc-workspace .nc-properties [role=dialog]{scrollbar-width:thin;scrollbar-color:var(--dsw-alias-border-l2) transparent;overscroll-behavior:contain}
          .nc-workspace .nc-toolbar-scroll>button,.nc-workspace .nc-document-state>button,.nc-workspace .nc-actions>button,.nc-workspace .nc-form button,.nc-workspace .nc-properties button,.nc-workspace .nc-library-row{transition:background-color .13s,border-color .13s,color .13s,box-shadow .13s}
          .nc-workspace .nc-toolbar-scroll>button:not(.nc-run):enabled:hover,.nc-workspace .nc-document-state>button:enabled:hover,.nc-workspace .nc-actions>button:enabled:hover,.nc-workspace .nc-actions>button:focus-visible,.nc-workspace .nc-library-row:hover,.nc-workspace .nc-addon-frame>div:first-child>button:hover{background:var(--nc-rise)!important;border-color:var(--nc-line)!important}
          .nc-workspace .nc-toolbar-scroll>button:not(.nc-run):enabled:hover{color:var(--nc-ink)!important}
          .nc-workspace .nc-toolbar-scroll>button:disabled{opacity:.45;cursor:default!important}
          .nc-workspace .nc-run:enabled:hover,.nc-workspace .nc-dialog-primary:enabled:hover{filter:brightness(.9)}
          .nc-workspace .nc-stop{color:var(--nc-danger)!important;background:color-mix(in srgb,var(--nc-danger) 10%,var(--nc-bg))!important;border-color:color-mix(in srgb,var(--nc-danger) 38%,transparent)!important}
          .nc-workspace .nc-save-state{position:static;flex:none;pointer-events:auto}
          .nc-workspace .nc-actions{outline:none}
          .nc-workspace .nc-actions-title{padding:5px 10px 7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--nc-muted);font-size:12px}
          .nc-workspace .nc-actions>.nc-danger{color:var(--nc-danger)!important}
          .nc-workspace .nc-actions>.nc-danger:enabled:hover{background:color-mix(in srgb,var(--nc-danger) 9%,var(--nc-panel))!important}
          .nc-workspace .nc-form{box-shadow:var(--nc-dialog-shadow)!important;border-radius:16px!important;font-size:13px;line-height:1.5}
          .nc-workspace .nc-form button:enabled:hover,.nc-workspace .nc-properties button:enabled:hover{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2)}
          .nc-workspace :is(.nc-toolbar-scroll,.nc-form,.nc-properties,.nc-actions) :is(button,input,textarea,select):focus-visible,.nc-workspace .nc-library-row:focus-visible,.nc-workspace .nc-addon-frame>div:first-child>button:focus-visible{outline:2px solid var(--nc-key)!important;outline-offset:-2px}
          .nc-workspace .nc-widget:focus-within{box-shadow:inset 0 0 0 1px var(--nc-key)}
          .nc-workspace .nc-addon-frame{border-radius:12px!important}
          .nc-workspace .nc-addon-frame>div:first-child{padding:7px 12px!important}
          .nc-workspace .nc-menu-scroll{scrollbar-gutter:auto}
          .nc-workspace .nc-document-state{flex:none}
          .nc-workspace .nc-toolbar-scroll{container-type:inline-size;container-name:nc-tools}
          @container nc-tools (max-width:860px){.nc-workspace .nc-brand>span:last-child{display:none}.nc-workspace .nc-document-name{max-width:10ch!important}.nc-workspace .nc-document-state{gap:4px!important}}
          @container nc-tools (max-width:630px){.nc-workspace .nc-document-name{max-width:7ch!important}.nc-workspace .nc-source-state{padding-inline:5px!important}}
          @media(prefers-reduced-motion:reduce){.nc-workspace .nc-toolbar-scroll>button,.nc-workspace .nc-actions>button,.nc-workspace .nc-library-row{transition:none}}
        `
        + '.nc-resize-x:hover,.nc-resize-y:hover{background:color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent)}'
        // Dragged over by the selection rectangle, before the selection is committed: the same
        // look a selected node has, so the commit at the end changes nothing on screen.
        + '.nc-marquee-hit{border-color:var(--dsw-alias-brand-primary)!important;'
        + 'box-shadow:0 0 0 1px var(--nc-key),0 3px 12px color-mix(in srgb,var(--nc-key) 12%,transparent)!important}'
        + '.nc-resize-x:active,.nc-resize-y:active{background:color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent)}')

      const submenuRows = barSection === 'nodes' ? packRows : barSection === 'workflows' ? workflowRows : []
      const menuRows = ['nodes', 'workflows'].map(id => h('button', {
        key: 'section:' + id, className: 'nc-library-row', type: 'button',
        style: barSection === id ? { ...S.typeRow, ...S.typeRowActive } : S.typeRow,
        onClick: () => sectionClicked(id),
      }, [h('span', { key: 'label', style: S.typeName }, tr('library.section.' + id)),
        h('span', { key: 'chevron', style: S.typeChevron }, barSection === id ? '▾' : '▸')]))
      const barMenuEl = barMenu === null
        ? null
        : h('div', {
            key: 'bar-menu-panel',
            ref: menuElRef,
            'data-nc-menu': 'bar',
            style: {
              position: 'absolute',
              left: 0,
              top: 'var(--nc-menu-top)',
              width: menuDrawnWidth,
              minWidth: MENU_MIN_WIDTH + 'px',
              height: 'var(--nc-menu-h)',
              overflow: 'hidden',
              zIndex: 25,
              pointerEvents: barMenu.open === true ? 'auto' : 'none',
            },
            onPointerDown: (event) => event.stopPropagation(),
          }, h('div', {
            key: 'body',
            ref: barMenuBodyRef,
            role: 'menu',
            className: 'nc-menu-scroll',
            style: {
              boxSizing: 'border-box',
              height: '100%',
              overflowY: 'auto',
              animation: (barMenu.closing === true ? 'node-canvas-band-out ' : 'node-canvas-band-in ')
                + BAR_MENU_MS + 'ms cubic-bezier(0.22, 0.61, 0.36, 1)'
                + (barMenu.closing === true ? ' forwards' : ''),
              padding: '10px',
              background: 'var(--dsw-alias-bg-base)',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderTop: 'none',
              borderRadius: '0 0 12px 0',
            },
            onAnimationEnd: (event) => {
              // The retract animation, not a timer, decides when the menu is gone.
              if (event.target !== event.currentTarget) return
              if (barMenu.closing === true) settleBarMenu()
            },
          }, menuRows))

      const resizeWidthEl = barMenu === null || barMenu.open !== true
        ? null
        : h('div', {
            key: 'resize-width',
            className: 'nc-resize-x',
            title: tr('menu.resizeWidth'),
            'aria-hidden': true,
            style: {
              position: 'absolute',
              // Straddle the drawn edge, whichever of the two the page width allowed.
              left: 'min(calc(100% - 19px), calc(var(--nc-menu-w) - 3px))',
              top: 'var(--nc-menu-top)',
              width: '6px',
              height: barSection === null
                ? 'var(--nc-menu-h)'
                : 'calc(var(--nc-menu-h) + var(--nc-menu-room))',
              cursor: 'col-resize',
              zIndex: 26,
              background: 'transparent',
            },
            onPointerDown: (event) => beginResize(event, 'width'),
            onPointerMove: moveResize,
            onPointerUp: endResize,
            onPointerCancel: endResize,
            onDoubleClick: () => resetResize('width'),
          })

      const resizeSplitEl = barMenu === null || barMenu.open !== true
        ? null
        : h('div', {
            key: 'resize-split',
            className: 'nc-resize-y',
            title: tr('menu.resizeHeight'),
            'aria-hidden': true,
            style: {
              position: 'absolute',
              left: 0,
              top: 'calc(var(--nc-menu-top) + var(--nc-menu-h) - 3px)',
              width: menuDrawnWidth,
              height: '6px',
              cursor: 'row-resize',
              zIndex: 26,
              background: 'transparent',
            },
            onPointerDown: (event) => beginResize(event, 'height'),
            onPointerMove: moveResize,
            onPointerUp: endResize,
            onPointerCancel: endResize,
            onDoubleClick: () => resetResize('height'),
          })

      const barSubmenuEl = barMenu === null || barMenu.open !== true || barSection === null
        ? null
        : h('div', {
            key: 'bar-menu-submenu',
            ref: bandElRef,
            'data-nc-menu': 'band',
            style: {
              position: 'absolute',
              left: 0,
              top: 'calc(var(--nc-menu-top) + var(--nc-menu-h))',
              width: menuDrawnWidth,
              minWidth: MENU_MIN_WIDTH + 'px',
              height: 'var(--nc-menu-room)',
              overflow: 'hidden',
              zIndex: 25,
              pointerEvents: bandClosing === true ? 'none' : 'auto',
            },
            onPointerDown: (event) => event.stopPropagation(),
          }, h('div', {
            key: 'submenu-panel',
            className: 'nc-menu-scroll',
            style: {
              boxSizing: 'border-box',
              height: '100%',
              position: 'relative',
              overflowY: 'auto',
              padding: '10px',
              background: 'var(--dsw-alias-bg-base)',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderTop: 'none',
              borderRadius: '0 0 12px 12px',
              animation: (bandClosing === true ? 'node-canvas-band-out ' : 'node-canvas-band-in ')
                + BAND_MS + 'ms cubic-bezier(0.22, 0.61, 0.36, 1)'
                + (bandClosing === true ? ' forwards' : ''),
            },
          }, submenuRows))

      // The run control sits outside the panel, in line with the hovered row. Its wrapper starts
      // exactly at the panel edge, so travelling right from the row never crosses dead space.
      const runButtonEl = h(RunControl, {
        key: 'workflow-run',
        hidden: barMenu === null || barMenu.open !== true,
        section: barSection,
        width: menuDrawnWidth,
        runStateOf: workflowRunState,
        isRemote: () => false,
        onControl: (hover, remote) => {
          // An unnamed workflow has nothing to run: the click becomes the prompt to name it.
          if (hover.pending === true) {
            askToSavePending()
            return
          }
          const home = hover.home === undefined ? 'local' : hover.home
          void runWorkflow(hover.name, home)
        },
        onEnter: cancelRunHide,
        onLeave: scheduleRunHide,
      })

      const nodePreviewEl = h(NodePreviewCard, {
        key: 'node-preview', anchor: previewAnchor,
        hidden: barMenu === null || barMenu.open !== true || barSection === null,
      })

      // Inside the library the cursor carries the compact miniature; over the canvas it
      // carries the life-size phantom instead, so the drop position is never a surprise.
      const nodeGhostEl = nodeDrag === null || nodeDrag.inside !== true
        ? null
        : h('div', {
            key: 'node-ghost',
            ref: ghostRef,
            style: {
              position: 'absolute',
              left: 0,
              top: 0,
              width: PREVIEW_W + 'px',
              zIndex: 27,
              pointerEvents: 'none',
              background: 'var(--dsw-alias-bg-layer-1)',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '8px',
              boxShadow: 'var(--nc-shadow)',
              overflow: 'hidden',
              willChange: 'transform',
            },
          }, [
            h('div', { key: 'head', style: S.previewHead }, nodeDrag.def.display_name || nodeDrag.def.type),
            h('div', { key: 'body', style: S.previewBody }, previewRows(nodeDrag.def)),
          ])

      const viewerEl = previewViewer === null
        ? null
        : h('div', {
            key: 'preview-viewer',
            style: {
              position: 'absolute',
              inset: 0,
              zIndex: 31,
              display: 'grid',
              placeItems: 'center',
              padding: '16px',
              boxSizing: 'border-box',
              background: 'var(--dsw-alias-bg-mask-3)',
              cursor: 'zoom-out',
            },
            onPointerDown: (event) => {
              event.stopPropagation()
              setPreviewViewer(null)
            },
          }, h('img', {
            key: 'full',
            alt: '',
            draggable: false,
            src: '/node-canvas/output-file?root=' + encodeURIComponent(previewViewer.root)
              + '&name=' + encodeURIComponent(previewViewer.name),
            style: { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: '4px' },
          }))

      /** Tooltip for an extension tile: name, the author's blurb, then the drag hint. */
      function extensionTitle(extension) {
        // An extension that draws its own hover card replaces the native tooltip entirely.
        if (extensionFeatures.hovers.length > 0) return undefined
        const lines = [extension.name + (extension.present === false ? '（' + tr('extensions.missing') + '）' : '')]
        if (typeof extension.description === 'string' && extension.description !== '') {
          lines.push('', extension.description)
        }
        lines.push('', tr('extensions.dragHint'))
        return lines.join('\n')
      }

      /** Draw an extension's hover card; a throwing card must not take the canvas down. */
      function renderExtensionHover(extension, hover) {
        try {
          return hover.render({
            extension,
            React,
            iconUrl: typeof extension.icon === 'string' ? extensionIconUrl(extension) : '',
          })
        } catch (error) {
          return h('div', {
            style: { fontSize: '10px', padding: '4px', color: 'var(--dsw-alias-state-error-primary)' },
          }, 'extension: ' + (error instanceof Error ? error.message : String(error)))
        }
      }

      /**
       * The account avatar as SVG: clip, photo and ring are all drawn, so it is a true circle at
       * any size. Used by the toolbar ring and by the menu's current-source badge.
       */
      function avatarGlyph(size, withTitle) {
        const hasAvatar = account !== null && typeof account.avatarUrl === 'string' && account.avatarUrl !== ''
        const clipId = 'nc-avatar-clip-' + size
        const initial = account !== null && typeof account.name === 'string' && account.name.trim() !== ''
          ? account.name.trim().charAt(0).toUpperCase()
          : ''
        const half = size / 2
        return h('svg', {
          key: 'avatar',
          viewBox: '0 0 30 30',
          width: size,
          height: size,
          role: 'img',
          'aria-label': tr('account.avatar'),
          style: { ...S.avatarSvg, width: size + 'px', height: size + 'px' },
        }, [
          withTitle === true
            ? h('title', { key: 'title' },
                account !== null && typeof account.name === 'string' && account.name !== ''
                  ? account.name
                  : tr('account.anonymous'))
            : null,
          h('clipPath', { key: 'clip', id: clipId },
            h('circle', { cx: 15, cy: 15, r: 14 })),
          hasAvatar
            ? h('image', {
                key: 'image',
                href: account.avatarUrl,
                x: 0,
                y: 0,
                width: 30,
                height: 30,
                preserveAspectRatio: 'xMidYMid slice',
                'clip-path': 'url(#' + clipId + ')',
              })
            : h('text', {
                key: 'initial',
                x: half,
                y: half,
                textAnchor: 'middle',
                dominantBaseline: 'central',
                fontSize: 12,
                fill: 'var(--dsw-alias-label-primary)',
              }, initial),
          h('circle', {
            key: 'ring',
            cx: 15,
            cy: 15,
            r: 14.5,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: size <= 16 ? 1.6 : 1,
          }),
        ])
      }

      /** Where the canvas fetches an extension's icon from (the Host serves the file). */
      function extensionIconUrl(extension) {
        return new URL('/node-canvas/extension-file?id=' + encodeURIComponent(extension.id)
          + '&path=' + encodeURIComponent(extension.icon)
          + '&v=' + encodeURIComponent(String(extension.version ?? 0)), location.href).href
      }

      /** Persist the stacking order (top = highest priority) and rebuild the registrations. */
      async function persistExtensionOrder() {
        const order = extensionsRef.current.map((extension) => extension.id)
        try {
          const response = await fetch('/node-canvas/extensions/order', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ order }),
          })
          if (response.ok !== true) throw new Error('HTTP ' + response.status)
          await loadAdapters()
        } catch {
          // The Host refused; show what is actually stored.
          loadExtensions()
        }
      }

      /** Move the dragged extension to `target` in the stack (0 = top = highest priority). */
      function moveExtension(id, target) {
        const list = extensionsRef.current
        const from = list.findIndex((extension) => extension.id === id)
        if (from < 0) return
        const to = Math.max(0, Math.min(list.length - 1, target))
        if (from === to) return
        const next = list.slice()
        const [moved] = next.splice(from, 1)
        next.splice(to, 0, moved)
        extensionsRef.current = next
        setExtensions(next)
      }

      function startExtensionDrag(event, extension) {
        if (event.button !== 0) return
        event.stopPropagation()
        extensionDragRef.current = {
          id: extension.id,
          pointerId: event.pointerId,
          moved: false,
          started: false,
          x: event.clientX,
          y: event.clientY,
        }
        if (extensionHoldTimerRef.current !== 0) clearTimeout(extensionHoldTimerRef.current)
        // A hold followed by motion changes the priority.
        extensionHoldTimerRef.current = setTimeout(() => {
          extensionHoldTimerRef.current = 0
          const drag = extensionDragRef.current
          if (drag === null || drag.id !== extension.id) return
          drag.armed = true
        }, EXTENSION_ARM_MS)
      }

      function onExtensionDragMove(event) {
        const drag = extensionDragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        if (drag.started !== true) {
          if (drag.armed !== true) return
          // A few pixels of travel is what makes this a reorder rather than a click.
          const travelled = Math.abs(event.clientY - drag.y) > 3 || Math.abs(event.clientX - drag.x) > 3
          if (travelled !== true) return
          drag.started = true
          // Capture now, so the rest of the gesture is delivered even outside the tile.
          if (typeof event.currentTarget.setPointerCapture === 'function') {
            try {
              event.currentTarget.setPointerCapture(drag.pointerId)
            } catch {
              // Capture is an optimisation; the handlers below still see the moves.
            }
          }
          setExtensionDrag(drag.id)
        }
        const menu = extensionMenuRef.current
        if (menu === null) return
        const tiles = [...menu.querySelectorAll('[data-extension-tile]')]
        if (tiles.length === 0) return
        // Count the tiles whose centre sits above the pointer: that is the insertion index.
        let target = 0
        for (const tile of tiles) {
          const rect = tile.getBoundingClientRect()
          if (event.clientY > rect.top + rect.height / 2) target += 1
        }
        drag.moved = true
        moveExtension(drag.id, target)
      }

      function endExtensionDrag(event) {
        const drag = extensionDragRef.current
        if (extensionHoldTimerRef.current !== 0) {
          clearTimeout(extensionHoldTimerRef.current)
          extensionHoldTimerRef.current = 0
        }
        if (drag === null) return
        if (drag.started !== true) {
          extensionDragRef.current = null
          return
        }
        extensionDragRef.current = null
        setExtensionDrag(null)
        if (drag.moved === true) void persistExtensionOrder()
      }

      /** Render an extension panel; a throwing panel must not take the canvas down. */
      function renderPanel(panel) {
        try {
          return panel.render({
            React,
            helpers: extensionHelpers(),
            close: () => setOpenPanels((current) => current.filter((id) => id !== panel.id)),
            notify: showNotice,
          })
        } catch (error) {
          return h('div', {
            style: { fontSize: '11px', color: 'var(--dsw-alias-state-error-primary)' },
          }, 'extension: ' + (error instanceof Error ? error.message : String(error)))
        }
      }

      const panelsEl = extensionFeatures.panels
        .filter((panel) => openPanels.includes(panel.id))
        .map((panel) => h('div', {
          key: 'panel:' + panel.id, className: 'nc-addon-frame',
          style: {
            position: 'absolute',
            left: '10px',
            top: 'calc(var(--nc-bar-h) + 6px)',
            width: (typeof panel.width === 'number' ? panel.width : 260) + 'px',
            maxWidth: 'calc(100% - 20px)',
            maxHeight: '60%',
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dsw-alias-bg-layer-1)',
            border: '1px solid var(--dsw-alias-border-l2)',
            borderRadius: '10px',
            zIndex: 26,
            overflow: 'hidden',
          },
          onPointerDown: (event) => event.stopPropagation(),
        }, [
          h('div', {
            key: 'head',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 8px',
              borderBottom: '1px solid var(--dsw-alias-border-l1)',
            },
          }, [
            h('span', {
              key: 'title',
              style: { flex: '1 1 auto', minWidth: 0, fontSize: '14px', fontWeight: 600, color: 'var(--nc-ink)' },
            }, panel.title ?? panel.id),
            h('button', {
              key: 'close',
              type: 'button',
              title: tr('extensions.close'),
              style: { ...S.iconBtn, width: '28px', height: '28px' },
              onClick: () => setOpenPanels((current) => current.filter((id) => id !== panel.id)),
            }, Glyph('close', 10)),
          ]),
          h('div', {
            key: 'body',
            style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '8px' },
          }, renderPanel(panel)),
        ]))

      // The puzzle menu drops straight down from the button, as wide as the button itself, and
      // stops short of the minimap so the overview is never covered.
      const extensionMenuEl = extensionMenu !== true
        ? null
        : h('div', {
            key: 'extension-menu',
            ref: extensionMenuRef,
            className: 'nc-menu-scroll',
            style: {
              ...doorPinned(),
              position: 'absolute',
              right: '10px',
              top: 'calc(var(--nc-bar-h) + 6px)',
              width: '46px',
              padding: '2px',
              boxSizing: 'border-box',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '6px',
              maxHeight: 'calc(100% - var(--nc-bar-h) - 16px)',
              overflowY: 'auto',
              background: 'var(--dsw-alias-bg-layer-1)',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '9px',
              zIndex: 27,
            },
            onPointerDown: (event) => event.stopPropagation(),
          }, [
            ...extensionFeatures.panels.map((panel) => h('button', {
              key: 'panel-tile:' + panel.id,
              type: 'button',
              title: panel.title ?? panel.id,
              style: openPanels.includes(panel.id)
                ? { ...S.extensionTile, borderColor: 'var(--dsw-alias-brand-primary)' }
                : S.extensionTile,
              onClick: (event) => {
                event.stopPropagation()
                setOpenPanels((current) => (current.includes(panel.id)
                  ? current.filter((id) => id !== panel.id)
                  : [...current, panel.id]))
              },
            }, Glyph('panel', 18))),
            ...extensions.map((extension) => {
              const title = [extension.name || extension.id, extension.enabled === false ? tr('extensions.off') : '', extensionErrors[extension.id], tr('extensions.dragHint')].filter(Boolean).join(' · ')
              return h('div', {
              key: 'extension:' + extension.id,
              title,
              'data-extension-tile': extension.id,
              style: {
                ...S.extensionTile, opacity: extension.enabled === false || extension.present === false ? 0.5 : 1,
                cursor: extensionDrag === extension.id ? 'grabbing' : 'grab',
                ...(extensionDrag === extension.id
                  ? { opacity: 0.55, boxShadow: '0 0 0 2px var(--dsw-alias-brand-primary)' }
                  : null),
              },
              draggable: false,
              onDragStart: (event) => event.preventDefault(),
              onPointerDown: (event) => startExtensionDrag(event, extension),
              onPointerMove: onExtensionDragMove,
              onPointerUp: endExtensionDrag,
              onPointerCancel: endExtensionDrag,
              onPointerEnter: (event) => {
                if (extensionFeatures.hovers.length === 0) return
                const page = pageRef.current
                if (page === null) return
                const rect = event.currentTarget.getBoundingClientRect()
                const pageRect = page.getBoundingClientRect()
                setExtensionHover({ id: extension.id, top: Math.round(rect.top - pageRect.top) })
              },
              onPointerLeave: () => {
                setExtensionHover((current) => (current !== null && current.id === extension.id ? null : current))
                // Pressing and leaving means "not this tile"; nothing should start a reorder.
                const drag = extensionDragRef.current
                if (drag !== null && drag.id === extension.id && drag.started !== true) {
                  if (extensionHoldTimerRef.current !== 0) {
                    clearTimeout(extensionHoldTimerRef.current)
                    extensionHoldTimerRef.current = 0
                  }
                  extensionDragRef.current = null
                }
              },
              onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
            }, [
              extension.enabled !== false && typeof extension.icon === 'string' && extension.icon !== ''
                ? h('img', {
                    key: 'icon',
                    src: extensionIconUrl(extension),
                    alt: extension.name,
                    draggable: false,
                    // Square by design; the slot is small, so the browser scales it down.
                    style: {
                      width: '100%',
                      height: '100%',
                      objectFit: 'cover',
                      borderRadius: '5px',
                      display: 'block',
                      userSelect: 'none',
                    },
                    onError: (event) => {
                      event.currentTarget.style.visibility = 'hidden'
                    },
                  })
                : Glyph('puzzle', 16),
            ])
            }),
            h('button', {
              key: 'extension-settings',
              type: 'button',
              title: tr('settings.open'),
              style: { ...S.extensionTile, ...S.extensionTileAdd },
              onClick: (event) => {
                event.stopPropagation()
                openSettings()
              },
            }, Glyph('gear', 18)),
          ])

      function extensionFailure(error) {
        setSettingsError(error?.message ?? String(error))
      }

      async function toggleExtension(extension) {
        const enabled = extension.enabled === false
        setExtensionBusy(true)
        setSettingsError(null)
        try {
          const response = await fetch('/node-canvas/extensions/enabled', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: extension.id, enabled }),
          })
          const payload = await response.json()
          if (!response.ok || !payload.ok) throw new Error(payload.error || 'HTTP ' + response.status)
          await loadExtensions()
          loadPacks()
          await loadAdapters()
        } catch (error) { extensionFailure(error) }
        finally { setExtensionBusy(false) }
      }

      async function exportExtension(extension) {
        try {
          const res = await fetch('/node-canvas/extensions/export?id=' + encodeURIComponent(extension.id), { cache: 'no-store' })
          const { archive, error } = await res.json()
          if (!res.ok || !archive) throw new Error(error || 'HTTP ' + res.status)
          const link = document.createElement('a')
          link.href = URL.createObjectURL(new Blob([JSON.stringify(archive)], { type: 'application/json' }))
          link.download = extension.id + '.canvas-extension.json'
          link.click()
          setTimeout(() => URL.revokeObjectURL(link.href), 30000)
        } catch (error) { extensionFailure(error) }
      }

      async function importExtension(file) {
        if (!file) return
        try {
          const archive = JSON.parse(await file.text())
          if (archive?.format !== 'canvas-extension' || archive.version !== 1 || !Array.isArray(archive.files)) throw new Error(tr('extensions.invalid'))
          await installExtensionBody({ name: archive.name, files: archive.files, format: archive.format, version: archive.version })
        } catch (error) { extensionFailure(error) }
      }

      function extensionActions(extension) {
        const actions = []
        if (extension.present !== false) {
          actions.push({ glyph: extension.enabled ? 'pause' : 'play', label: tr(extension.enabled ? 'extensions.disable' : 'extensions.enable'), run: () => toggleExtension(extension) })
          actions.push({ glyph: 'exportWorkflow', label: tr('extensions.export'), run: () => exportExtension(extension) })
        }
        if (extension.removable) actions.push({ glyph: 'trash', danger: true, label: tr('extensions.remove'), run: () => {
          setDialog({ mode: 'remove-extension', value: extension.id, name: extension.name, error: null })
        } })
        return actions
      }

      function starterExtension(name) {
        const id = 'custom-' + crypto.randomUUID()
        const manifest = { id, name, version: '1.0.0', client: './client.mjs' }
        const pack = { id: 'main', name, sources: [], nodes: [{ type: 'Echo', title: 'Echo', ports: [{ name: 'channel' }] }] }
        return { name: id, files: [
          { path: 'extension.json', text: JSON.stringify(manifest, null, 2) },
          { path: 'pack.json', text: JSON.stringify(pack, null, 2) },
          { path: 'program.mjs', text: `export const programs = {
  async Echo({ ports, report }) {
    await Promise.all((ports.channel ?? []).map(async line => {
      const value = await line.receive()
      report(value)
      await line.send(value)
    }))
  },
}\n` },
          { path: 'client.mjs', text: `export function activate(ctx) {
  ctx.commands.register({ label: ctx.name, run() {
    ctx.notify(ctx.name + ' · ' + ctx.documents.snapshot().nodes.length)
  } })
}\n` },
        ] }
      }

      function extensionDetails(selected) {
        const { id } = selected
        const busy = extensionBusy || settingsBusy
        const button = (key, label, onClick, danger = false) => h('button', {
          key, type: 'button', disabled: busy, onClick, style: { ...S.dialogButton, ...(danger ? { color: 'var(--nc-danger)' } : {}) },
        }, label)
        const row = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }
        const caption = { fontSize: 12, color: 'var(--nc-muted)', overflowWrap: 'anywhere' }
        const own = packs.filter(pack => pack.extension === id)
        return [
            h('div', { key: 'status', style: { ...row, fontSize:12 } }, [
              h('span', { key:'enabled', style:{color: selected.enabled ? 'var(--nc-key)' : 'var(--nc-muted)'} }, tr(selected.enabled ? 'extensions.on' : 'extensions.off')),
              h('span', { key:'id', style:caption }, id),
            ]),
            selected.description && h('div', { key: 'desc', style: caption }, selected.description),
            h('div', { key: 'path', style: { ...caption, userSelect: 'text', cursor: 'text' } }, selected.path),
            selected.present === false ? h('span', { key:'missing' }, tr('extensions.missing')) : null,
            extensionErrors[id] && h('div', { key: 'activation-error', style: { ...caption, color:'var(--nc-danger)' } }, extensionErrors[id]),
            ...own.map(pack => h('div', { key: 'pack:' + pack.id, style: caption }, pack.name + ' · ' + (pack.error || pack.nodes.length + (prefersChinese() ? ' 个节点' : ' nodes')))),
            h('div', { key:'detail-actions', style:row }, extensionActions(selected).map(a => button(a.glyph, a.label, a.run, a.danger))),
        ]
      }

      function extensionTools() {
        const busy = extensionBusy
        return [
          h('div', { key:'section-title', style:{ ...S.settingsSectionTitle, display:'flex', alignItems:'center', justifyContent:'space-between' } }, [
            h('span', {key:'name'}, tr('extensions.manage')),
            h('button', {key:'reload', type:'button', disabled:busy, style:S.dialogButton, onClick: () => {
              setSettingsError(null); loadPacks(); loadExtensions(); void loadAdapters()
            }}, tr('extensions.reload')),
          ]),
          h('div', { key:'tools', style:S.settingsBody }, [
            removedBuiltins.length > 0 ? h('div', {key:'removed', style:S.settingsField}, [
              h('strong', {key:'label',style:{fontSize:13}}, tr('extensions.removedBuiltins')),
              ...removedBuiltins.map(item => h('div', {key:'removed:' + item.id, style:S.settingsRow}, [
                h('span', {key:'name',title:item.id,style:{...S.settingsIndexName,flex:1}}, item.name),
                h('button', {key:'restore',type:'button',style:S.dialogButton,disabled:busy,
                  onClick:()=>changeExtensionRegistration(item.id, true)}, tr('extensions.restore')),
              ])),
            ]) : null,
            h('form', { key:'create', style:S.settingsField, onSubmit:event => {
              event.preventDefault()
              const value = event.currentTarget.elements.namedItem('name').value.trim()
              if (value) void installExtensionBody(starterExtension(value), true)
            } }, [
              h('div', { key:'row', style:S.settingsRow }, [
                h('input', {key:'name', name:'name', required:true, maxLength:80, placeholder:tr('extensions.name'), 'aria-label':tr('extensions.name'), style:S.settingsInput}),
                h('button', {key:'submit', type:'submit', disabled:busy, style:S.dialogButton}, tr('extensions.create')),
              ]),
              h('div', {key:'hint',style:S.settingsHint},tr('extensions.template')),
            ]),
            h('strong', {key:'add',style:{fontSize:13}},tr('extensions.add')),
            h('div', {
              key: 'hint',
              style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
            }, tr('extensions.hint')),
            h('input', { key:'archive', type:'file', accept:'.json', disabled:busy, 'aria-label':tr('extensions.add'),
              onChange: event => { void importExtension(event.target.files?.[0]); event.target.value = '' } }),
            h('div', {
              key: 'drop',
              style: S.extensionDrop,
              onDragOver: (event) => {
                event.preventDefault()
                event.stopPropagation()
              },
              onDrop: (event) => {
                event.preventDefault()
                event.stopPropagation()
                void (async () => {
                  try {
                    const first = event.dataTransfer.files?.[0]
                    if (first?.name.endsWith('.canvas-extension.json')) return await importExtension(first)
                    const files = await readDroppedFolder(event.dataTransfer)
                    const slash = files[0].path.indexOf('/')
                    const name = slash < 0 ? '' : files[0].path.slice(0, slash)
                    await installExtensionBody({ name, files })
                  } catch (error) {
                    extensionFailure(error)
                  }
                })()
              },
            }, tr('extensions.drop')),
            h('div', {
              key: 'path',
              style: { display: 'flex', gap: '6px' },
            }, [
              h('input', {
                ...NO_SPELL,
                key: 'input',
                ref: extensionPathRef,
                placeholder: tr('extensions.pathPlaceholder'),
                style: {
                  flex: '1 1 auto',
                  minWidth: 0,
                  height: '26px',
                  boxSizing: 'border-box',
                  padding: '0 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-base)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontSize: '12px',
                  outline: 'none',
                },
                onKeyDown: (event) => {
                  event.stopPropagation()
                  if (event.key === 'Enter') void registerExtensionPath(event.currentTarget.value)
                  if (event.key === 'Escape') closeSettings()
                },
              }),
              h('button', {
                key: 'register',
                type: 'button',
                style: S.dialogButton,
                onClick: () => {
                  const field = extensionPathRef.current
                  void registerExtensionPath(field === null ? '' : field.value)
                },
              }, tr('extensions.register')),
            ]),
            settingsError && h('div', {key:'error', role:'alert', style:S.settingsFieldError}, settingsError),
          ]),
        ]
      }

      // A hover card opens to the left of the tile, outside the scrolling menu (which would clip it).
      const hoveredExtension = extensionHover === null || extensionMenu !== true
        ? null
        : extensions.find((extension) => extension.id === extensionHover.id) ?? null
      const extensionHoverEl = hoveredExtension === null || extensionFeatures.hovers.length === 0
        ? null
        : h('div', {
            key: 'extension-hover',
            style: {
              ...doorPinned(),
              position: 'absolute',
              right: '64px',
              top: extensionHover.top + 'px',
              zIndex: 28,
              pointerEvents: 'none',
            },
          }, renderExtensionHover(hoveredExtension, extensionFeatures.hovers[0]))

      function inspectBox(title, body, close, confirm) {
        return h('section', { role:'dialog', key:'inspection', className:'nc-form nc-inspection', 'aria-label':title, onPointerDown:event=>event.stopPropagation(),
          onKeyDown:event=>{ event.stopPropagation(); if (event.key === 'Escape') close() },
          style: { position:'absolute', left:'50%', top:'calc(var(--nc-bar-h) + 12px)', ...doorCentered('translateX(-50%)'), width:'min(580px, 92%)', maxHeight:'75%',
            display:'flex', flexDirection:'column', padding:'16px', boxSizing:'border-box', gap:'10px', zIndex:36, borderRadius:'12px',
            color:'var(--dsw-alias-label-primary)', background:'var(--dsw-alias-bg-layer-1)', border:'1px solid var(--dsw-alias-border-l2)' },
        }, [h('strong',{key:'title',style:dialogTitle},title),h('div',{key:'body',style:{ overflow:'auto', fontSize:'12px', whiteSpace:'pre-wrap', overflowWrap:'anywhere' }},body),
          h('div',{key:'actions',style:{display:'flex',gap:'8px',justifyContent:'flex-end'}},[
            h('button',{key:'close',type:'button',autoFocus:true,onClick:close,style:S.dialogButton},tr(confirm ? 'dialog.cancel' : 'extensions.close')),
            confirm ? h('button',{key:'run',type:'button',onClick:confirm,style:{...S.dialogButton,...S.dialogButtonPrimary}},tr('run.once')) : null])])
      }
      const inspectionEl = inspectRun && runDetail ? inspectBox(tr('run.detail') + ' · ' + (runDetail.workflow ?? ''), [
          runDetail.error, runDetail.archiveError, runDetail.archived ? tr('run.archived') : null,
          ...Object.entries(runDetail.nodes ?? {}).map(([id, item]) => {
            const title = graph.nodes.find(n=>n.id === id)?.title || item.classType
            const duration = item.startedAt && item.finishedAt ? ' · ' + (item.finishedAt - item.startedAt) + ' ms' : ''
            return title + ' · ' + tr('run.' + item.status) + duration + (item.value != null ? ' · ' + item.value : '') + (item.error ? '\n' + item.error : '')
          }), ...((runDetail.log ?? []).filter(entry=>entry.message).map(entry=>String(entry.message))),
        ].filter(Boolean).join('\n'), () => setInspectRun(false)) : null

      const dialogEl = dialog === null
        ? null
        : h('div', {
            key: 'name-dialog', className: 'nc-form',
            style: {
              position: 'absolute',
              left: '50%',
              top: 'calc(var(--nc-bar-h) + 12px)',
              ...doorCentered('translateX(-50%)'),
              width: 'min(380px, 94%)',
              maxHeight: 'calc(100% - 80px)', overflowY: 'auto',
              padding: '20px',
              boxSizing: 'border-box',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              background: 'var(--dsw-alias-bg-layer-1)',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '10px',
              boxShadow: 'var(--nc-dialog-shadow)',
              zIndex: dialog.mode === 'remove-extension' ? 33 : 30,
            },
            onPointerDown: (event) => event.stopPropagation(),
          }, [
            h('div', {
              key: 'title',
              style: dialogTitle,
            }, dialog.mode === 'save'
              ? tr('dialog.saveTitle')
              : dialog.mode === 'saveAs'
                ? tr('dialog.saveAsTitle')
                : dialog.mode === 'rename'
                  ? tr('dialog.renameTitle')
                  : dialog.mode === 'cannotRun'
                    ? tr('dialog.cannotRunTitle')
                    : dialog.mode === 'remove-extension'
                      ? tr('extensions.removeTitle')
                      : tr('dialog.deleteTitle')),
            dialog.mode === 'delete' || dialog.mode === 'remove-extension' || dialog.mode === 'cannotRun'
              ? h('div', {
                  key: 'message',
                  style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
                }, dialog.mode === 'cannotRun'
                  ? tr('dialog.cannotRunMessage')
                  : dialog.mode === 'remove-extension'
                    ? tr('extensions.removeMessage', { name: dialog.name ?? dialog.value })
                    : tr('dialog.deleteMessage', { name: dialog.value }))
              : h('input', {
                  ...NO_SPELL,
                  key: 'name',
                  ref: nameInputRef,
                  autoFocus: true,
                  defaultValue: dialog.value,
                  placeholder: tr('dialog.name'),
                  style: {
                    width: '100%',
                    height: '28px',
                    boxSizing: 'border-box',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-base)',
                    color: 'var(--dsw-alias-label-primary)',
                    fontSize: '12px',
                    outline: 'none',
                  },
                  onKeyDown: (event) => {
                    event.stopPropagation()
                    if (event.key === 'Enter') void submitWorkflowName(event.currentTarget.value)
                    if (event.key === 'Escape') setDialog(null)
                  },
                }),
            dialog.hint === undefined || dialog.hint === null ? null : h('div', {
              key: 'hint',
              style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
            }, dialog.hint),
            dialog.error === null ? null : h('div', {
              key: 'error',
              style: { fontSize: '11px', color: 'var(--dsw-alias-state-error-primary)' },
            }, dialog.error),
            h('div', {
              key: 'actions',
              style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' },
            }, [
              dialog.mode === 'cannotRun' ? null : h('button', {
                key: 'cancel',
                type: 'button',
                style: S.dialogButton,
                onClick: () => setDialog(null),
              }, tr('dialog.cancel')),
              h('button', {
                key: 'confirm',
                type: 'button',
                className: 'nc-dialog-primary',
                style: dialog.mode === 'delete' || dialog.mode === 'remove-extension'
                  ? {
                      ...S.dialogButton,
                      background: 'var(--dsw-alias-state-error-primary)',
                      borderColor: 'transparent',
                      color: 'var(--nc-bg)',
                    }
                  : { ...S.dialogButton, ...S.dialogButtonPrimary },
                onClick: () => {
                  if (dialog.mode === 'delete') {
                    void deleteWorkflow(dialog.value)
                    return
                  }
                  if (dialog.mode === 'cannotRun') {
                    setDialog(null)
                    return
                  }
                  if (dialog.mode === 'remove-extension') {
                    setDialog(null)
                    void changeExtensionRegistration(dialog.value)
                    return
                  }
                  const field = nameInputRef.current
                  void submitWorkflowName(field === null ? dialog.value : field.value)
                },
              }, dialog.mode === 'cannotRun'
                ? tr('dialog.ok')
                : dialog.mode === 'remove-extension' ? tr('extensions.confirmRemove')
                : dialog.mode === 'delete'
                  ? tr('dialog.delete')
                  : tr('dialog.confirm')),
            ]),
          ])

      const comboMenuEl = comboMenu === null
        ? null
        : h('div', {
            key: 'combo-menu',
            ref: comboMenuRef,
            style: {
              position: 'absolute',
              left: comboMenu.left + 'px',
              top: comboMenu.top + 'px',
              width: comboMenu.width + 'px',
              maxHeight: '240px',
              overflowY: 'auto',
              padding: '4px',
              zIndex: 28,
              boxSizing: 'border-box',
              background: 'var(--dsw-alias-bg-layer-1)',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '8px',
              boxShadow: 'var(--nc-shadow)',
            },
            onPointerDown: (event) => event.stopPropagation(),
          }, comboMenu.options.map((option) => h('div', {
            key: option,
            className: 'nc-combo-item',
            'data-selected': option === comboMenu.current ? 'true' : 'false',
            title: option,
            onClick: () => {
              setWidgetValue(comboMenu.nodeId, comboMenu.index, option)
              setComboMenu(null)
              comboAnchorRef.current = null
            },
          }, option)))

      // Extension controls share the same section as their optional manifest form.
      const settingsEl = settingsDialog === null
        ? null
        : h('div', {
            key: 'settings-dialog', className: 'nc-form',
            style: { ...S.settingsWindow, ...doorCentered('translate(-50%, -50%)') },
            onPointerDown: (event) => event.stopPropagation(),
          }, [
            h('div', { key: 'header', style: S.settingsHeader }, [
              h('span', { key: 'icon', style: { display: 'flex', color: 'var(--dsw-alias-label-secondary)' } }, Glyph('gear', 15)),
              h('span', {
                key: 'title',
                style: dialogTitle,
              }, tr('settings.title')),
              h('button', {
                key: 'close',
                type: 'button',
                title: tr('settings.close'),
                disabled: extensionBusy,
                style: S.settingsClose,
                onClick: closeSettings,
              }, Glyph('close', 14)),
            ]),
            h('div', { key: 'panes', style: S.settingsPanes }, [
              h('div', { key: 'index', style: S.settingsIndex }, settingsSections().map((item) => {
                    const active = settingsDialog.id === item.id
                    return h('button', {
                      key: 'section:' + item.id,
                      type: 'button',
                      title: item.name ?? item.id,
                      disabled: extensionBusy || settingsBusy,
                      'aria-current': active ? 'page' : undefined,
                      style: { ...S.settingsIndexItem, ...(active ? S.settingsIndexItemActive : {}), opacity: item.enabled === false && !active ? 0.65 : 1 },
                      onClick: () => { if (!active) selectSettings(item.id) },
                    }, [
                      !item.icon || item.enabled === false
                        ? h('span', { key: 'icon', style: S.settingsIndexIcon },
                            Glyph(item.core === true ? 'gear' : 'puzzle', 13))
                        : h('img', {
                            key: 'icon',
                            src: extensionIconUrl(item),
                            alt: '',
                            draggable: false,
                            style: S.settingsIndexIconImage,
                            onError: (event) => {
                              event.currentTarget.style.visibility = 'hidden'
                            },
                          }),
                      h('span', { key: 'name', style: S.settingsIndexName }, item.name ?? item.id),
                    ])
                  })),
              h('div', { key: 'panel:' + settingsDialog.id, style: S.settingsPanel }, settingsSectionItem === null
                ? h('div', { key:'empty', style: S.settingsHint }, tr('settings.empty'))
                : settingsSectionItem.tools ? extensionTools()
                : settingsSectionItem.core === true
                  ? [
                      h('div', { key: 'section-title', style: S.settingsSectionTitle }, settingsSectionItem.name),
                      h('div', { key: 'fields', style: S.settingsBody }, [
                        h('label', { key: 'field:language', style: S.settingsField }, [
                          h('span', { key: 'label', style: S.settingsFieldLabel }, tr('settings.language')),
                          h('select', {
                            key: 'input',
                            value: languageOverride === '' ? 'auto' : languageOverride,
                            style: S.settingsInput,
                            onChange: (event) => {
                              const value = event.currentTarget.value
                              setLanguageOverride(value === 'auto' ? '' : value)
                              // Redraw the window, including its own labels, in the new language.
                              setSettingsDialog({ id: CORE_SECTION })
                            },
                          }, [
                            h('option', { key: 'auto', value: 'auto' }, tr('settings.languageAuto')),
                            h('option', { key: 'zh', value: 'zh-CN' }, tr('settings.languageZh')),
                            h('option', { key: 'en', value: 'en' }, tr('settings.languageEn')),
                          ]),
                        ]),
                        h('div', { key: 'hint', style: S.settingsHint }, tr('settings.languageHint')),
                      ]),
                    ]
                  : [
                    h('div', { key: 'section-title', style: S.settingsSectionTitle }, settingsSectionItem.name ?? settingsSectionItem.id),
                    h('div', { key: 'fields', style: S.settingsBody }, [
                      ...extensionDetails(settingsSectionItem),
                      ...(settingsSectionItem.settings ?? []).map((field) => h('label', {
                      key: 'field:' + field.key,
                      style: S.settingsField,
                    }, [
                      h('span', { key: 'label', style: S.settingsFieldLabel }, settingsText(field.label ?? field.key)),
                      field.type === 'boolean'
                        ? h('input', {
                            ...NO_SPELL,
                            key: 'input',
                            type: 'checkbox',
                            checked: settingsDraft[field.key] === true,
                            style: { width: '14px', height: '14px' },
                            onChange: (event) => setSettingsDraft((current) => ({ ...current, [field.key]: event.target.checked })),
                          })
                        : field.type === 'select'
                          ? h('select', {
                              key: 'input',
                              value: settingsDraft[field.key] ?? '',
                              style: S.settingsInput,
                              onChange: (event) => setSettingsDraft((current) => ({ ...current, [field.key]: event.target.value })),
                            }, (field.options ?? []).map((option) => {
                              const value = typeof option === 'string' ? option : String(option.value ?? '')
                              const label = typeof option === 'string' ? option : settingsText(option.label ?? value)
                              return h('option', { key: 'option:' + value, value }, label)
                            }))
                          : h('div', { key: 'row', style: S.settingsRow }, [
                              h('input', {
                                ...NO_SPELL,
                                key: 'input',
                                type: field.type === 'number' ? 'number' : 'text',
                                value: settingsDraft[field.key] ?? '',
                                placeholder: typeof field.placeholder === 'string' ? field.placeholder : '',
                                style: S.settingsInput,
                                onChange: (event) => {
                                  setSettingsFieldErrors((errors) => {
                                    if (errors[field.key] === undefined) return errors
                                    const next = { ...errors }
                                    delete next[field.key]
                                    return next
                                  })
                                  setSettingsDraft((current) => ({ ...current, [field.key]: event.target.value }))
                                },
                              }),
                              field.pick === undefined
                                ? null
                                : h('button', {
                                    key: 'browse',
                                    type: 'button',
                                    title: tr('settings.browse'),
                                    style: S.settingsBrowse,
                                    onClick: () => {
                                      void browseSettingsField(field)
                                    },
                                  }, tr('settings.browse')),
                            ]),
                      field.hint === undefined
                        ? null
                        : h('span', { key: 'hint', style: S.settingsHint }, settingsText(field.hint)),
                      settingsFieldErrors[field.key] === undefined
                        ? null
                        : h('span', { key: 'error', style: S.settingsFieldError }, settingsFieldErrors[field.key]),
                    ]))]),
                    settingsError === null
                      ? null
                      : h('div', {
                          key: 'error',
                          style: { padding: '0 12px 8px', fontSize: '11px', color: 'var(--dsw-alias-state-error-primary)' },
                        }, settingsError),
                    fieldOwner && h('div', { key: 'footer', style: S.settingsFooter }, [
                      h('span', { key: 'stored', style: S.settingsHint }, tr('settings.stored')),
                      h('button', {
                        key: 'settings-cancel',
                        type: 'button',
                        style: S.dialogButton,
                        onClick: closeSettings,
                      }, tr('settings.cancel')),
                      h('button', {
                            key: 'save',
                            type: 'button',
                            disabled: settingsBusy || extensionBusy,
                            style: { ...S.dialogButton, ...S.dialogButtonPrimary, opacity: settingsBusy ? 0.6 : 1 },
                            onClick: () => {
                              void saveSettings()
                            },
                          }, settingsBusy ? tr('settings.saving') : tr('settings.save')),
                    ]),
                  ]),
            ]),
          ])

      const settingsPickerEl = settingsPicker === null
        ? null
        : h('div', {
            key: 'settings-picker', className: 'nc-form',
            style: { ...S.pickerWindow, ...doorCentered('translate(-50%, -50%)') },
            onPointerDown: (event) => event.stopPropagation(),
          }, [
            h('div', { key: 'header', style: S.settingsHeader }, [
              h('span', { key: 'icon', style: { display: 'flex', color: 'var(--dsw-alias-label-secondary)' } }, Glyph('folder', 15)),
              h('span', {
                key: 'title',
                style: dialogTitle,
              }, settingsPicker.kind === 'file' ? tr('settings.pickFile') : tr('settings.pickDirectory')),
              h('button', {
                key: 'close',
                type: 'button',
                title: tr('settings.close'),
                style: S.settingsClose,
                onClick: () => setSettingsPicker(null),
              }, Glyph('close', 14)),
            ]),
            h('div', { key: 'bar', style: S.pickerBar }, [
              h('button', {
                key: 'up',
                type: 'button',
                title: tr('settings.up'),
                disabled: settingsPicker.parent === null,
                style: { ...S.settingsBrowse, opacity: settingsPicker.parent === null ? 0.45 : 1 },
                onClick: () => {
                  if (settingsPicker.parent !== null) void loadPicker(settingsPicker.parent)
                },
              }, tr('settings.up')),
              h('input', {
                ...NO_SPELL,
                key: 'path',
                value: settingsPicker.path,
                placeholder: tr('settings.pathHint'),
                style: S.settingsInput,
                onChange: (event) => setSettingsPicker((current) => (current === null ? current : { ...current, path: event.target.value })),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void loadPicker(settingsPicker.path)
                  }
                  event.stopPropagation()
                },
              }),
            ]),
            h('div', { key: 'list', style: S.pickerList }, settingsPicker.error !== null
              ? h('div', { key: 'error', style: S.settingsHint }, settingsPicker.error)
              : settingsPicker.entries.length === 0
                ? h('div', { key: 'empty', style: S.settingsHint }, settingsPicker.loading ? tr('settings.loading') : tr('settings.emptyFolder'))
                : settingsPicker.entries.map((entry) => h('button', {
                    key: 'entry:' + entry.path,
                    type: 'button',
                    style: entry.isDirectory === true
                      ? S.pickerRow
                      : (settingsPicker.selected === entry.path ? { ...S.pickerRow, ...S.pickerRowActive } : S.pickerRow),
                    onClick: () => {
                      if (entry.isDirectory === true) {
                        void loadPicker(entry.path)
                        return
                      }
                      if (settingsPicker.kind !== 'file') return
                      setSettingsPicker((current) => (current === null ? current : { ...current, selected: entry.path }))
                    },
                    onDoubleClick: () => {
                      if (entry.isDirectory === true || settingsPicker.kind !== 'file') return
                      applyPickedPath(entry.path)
                    },
                  }, [
                    h('span', { key: 'icon', style: S.pickerIcon }, Glyph(entry.isDirectory === true ? 'folder' : 'file', 14)),
                    h('span', { key: 'name', style: S.pickerName }, entry.name),
                  ]))),
            h('div', { key: 'footer', style: S.settingsFooter }, [
              h('span', { key: 'current', style: S.settingsHint }, settingsPicker.kind === 'file'
                ? (settingsPicker.selected ?? settingsPicker.path)
                : settingsPicker.path),
              h('button', {
                key: 'cancel',
                type: 'button',
                style: S.dialogButton,
                onClick: () => setSettingsPicker(null),
              }, tr('settings.cancel')),
              h('button', {
                key: 'choose',
                type: 'button',
                disabled: settingsPicker.kind === 'file' ? settingsPicker.selected === null : settingsPicker.path === '',
                style: { ...S.dialogButton, ...S.dialogButtonPrimary },
                onClick: confirmPicker,
              }, tr('settings.choose')),
            ]),
          ])

      const page = h('div', {
        key: 'page',
        ref: pageRef,
        className: 'nc-workspace',
        style: { ...chrome, ...pageStyle },
        // One handler for the whole panel: keys pressed while the toolbar or the library has
        // focus must still reach the canvas, which a shell-only handler would miss.
        onKeyDown,
        onDragOver: canvasDragOver,
        onDrop: canvasDrop,
      }, [bandStyle, toolbar, shell, barMenuEl, barSubmenuEl, resizeWidthEl, resizeSplitEl, runButtonEl, nodePreviewEl, nodeGhostEl, dialogEl, inspectionEl, viewerEl, extensionMenuEl, extensionHoverEl, settingsEl, settingsPickerEl, panelsEl, comboMenuEl])

      // The frame is what the host lays out. The page inside it becomes a fixed sheet while the
      // door is open, so the frame is the only place the canvas can still be located: its left edge
      // is exactly the room the sidebar leaves, open or put away.
      return h('div', { key: 'host-frame', ref: hostFrameRef, style: S.hostFrame }, page)
    }

    function PanelIcon(props) {
      return PanelGlyph(typeof props?.size === 'number' ? props.size : 20)
    }

    function activeLocaleId(locale) {
      try {
        const snapshot = locale.getLocale()
        if (snapshot !== null && typeof snapshot.active === 'string') return snapshot.active
      } catch {
        // A locale read must never take the canvas down.
      }
      return browserLocale()
    }

    /**
     * The canvas is one component; if it throws, the slot below it goes blank and the cause is
     * invisible. This turns that into a readable card with a reload button.
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        try {
          console.error('[node-canvas] the panel crashed', error, info)
        } catch {
          // Logging must not throw a second time.
        }
      }

      render() {
        if (this.state.error === null) return this.props.children
        const message = this.state.error instanceof Error
          ? this.state.error.message
          : String(this.state.error)
        return h('div', { style: S.crash }, [
          h('div', { key: 'title', style: S.crashTitle }, 'DSH Canvas 出错啦'),
          h('div', { key: 'body', style: S.crashBody }, message),
          h('button', {
            key: 'reload',
            type: 'button',
            style: S.crashButton,
            onClick: () => location.reload(),
          }, '重新加载'),
        ])
      }
    }

    /** The slot component: the boundary outside, the canvas inside. */
    function CanvasPanel(props) {
      return h(PanelBoundary, null, h(Panel, props))
    }

    return {
      // Locale is declared so the canvas applies after the dictionary service exists: without it
      // the plugin can come up before its translations are registered and speak English.
      inject: ['slots', 'locale'],
      apply(ctx) {
        const runs = getRunController()
        runs.start()
        ctx.effect(() => () => runs.stop())
        hostLayoutOf = () => {
          try {
            const layout = ctx.get('layout')
            return layout === undefined || layout === null ? null : layout
          } catch {
            return null
          }
        }
        const locale = ctx.get('locale')
        if (locale !== undefined && locale !== null) {
          ctx.effect(() => {
            const disposeEn = locale.register(NS, 'en', EN)
            const disposeZh = locale.register(NS, 'zh-CN', ZH)
            return () => {
              disposeEn()
              disposeZh()
            }
          })
          const bound = locale.bind(NS)
          uiLocaleId = activeLocaleId(locale)
          translator = (key) => {
            // A language picked in the general settings wins over the app's own binding.
            if (languageOverride !== '') {
              const chosen = languageOverride === 'zh-CN' ? ZH : EN
              return chosen[key] ?? EN[key] ?? key
            }
            const value = bound(key)
            if (typeof value === 'string' && value !== key) return value
            const dict = prefersChinese() ? ZH : EN
            return dict[key] ?? EN[key] ?? key
          }
          ctx.effect(() => locale.subscribe(() => {
            uiLocaleId = activeLocaleId(locale)
            for (const listener of [...localeListeners]) listener()
          }))
        }

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: NS,
          order: 40,
          label: () => tr('title'),
        }, PanelIcon))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: NS,
        }, CanvasPanel))
      },
    }
  },
})
