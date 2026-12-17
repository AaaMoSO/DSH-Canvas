// DSH Agents · Canvas Wire 调用卡片（浏览器端）。
//
// 卡片只通过同源只读 GET /conversation-api/sessions 读取对话目录，并由浏览器的
// 同源 Cookie 完成页面认证；不写任何 HTTP 接口，也不读取、保存任何凭据。
// 真正的一次调用由 Worker 的受认证 Host RPC 完成（见 program.mjs）。

export const SESSION_CATALOG_PATH = '/conversation-api/sessions'

/** 解析 settings 参数里的 JSON。空值视为 {}；非法内容返回 null。 */
export function parseAgentSettings(raw) {
  if (raw === undefined || raw === null || raw === '') return {}
  if (typeof raw !== 'string') return null
  if (raw.trim() === '') return {}
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function sessionLabel(session) {
  const id = typeof session?.sessionId === 'string' ? session.sessionId : ''
  const title = typeof session?.title === 'string' && session.title.trim() !== '' ? session.title.trim() : '未命名对话'
  const tail = id.length > 8 ? '…' + id.slice(-8) : id
  return (session?.running === true ? '运行中 · ' : '') + title + (tail ? ' · ' + tail : '')
}

/** 只保留可用于选择的未归档会话字段；丢弃无法识别的条目与重复项。 */
export function normalizeSessions(payload) {
  if (!payload || payload.ok !== true || !Array.isArray(payload.sessions)) {
    throw Error(payload?.error || '对话目录响应无效')
  }
  const seen = new Set()
  const sessions = []
  for (const item of payload.sessions) {
    if (!item || typeof item !== 'object') continue
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
    if (!sessionId || seen.has(sessionId)) continue
    seen.add(sessionId)
    sessions.push({
      sessionId,
      title: typeof item.title === 'string' ? item.title : '',
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
      running: item.running === true,
    })
  }
  return sessions
}

/** 选择框选项；已保存但当前不可用的会话仍会保留，避免静默改动 settings.sessionId。 */
export function agentSessionOptions(sessions = [], savedId = '') {
  const options = sessions.map(session => ({
    value: session.sessionId,
    label: sessionLabel(session),
    title: session.title || session.sessionId,
    running: session.running === true,
  }))
  const missing = savedId !== '' && !options.some(option => option.value === savedId)
  if (missing) {
    options.unshift({ value: savedId, label: '已保存的对话 · 当前不可用', title: savedId, running: false })
  }
  return options
}

/**
 * 只读对话目录。同源请求由浏览器自动携带页面 Cookie；不附加认证头，
 * 不把任何凭据读写到节点、存储或工作流。
 */
export async function loadSessions(signal, request = globalThis.fetch) {
  const response = await request(SESSION_CATALOG_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
    headers: { accept: 'application/json' },
  })
  const payload = await response.json().catch(() => null)
  if (response.ok !== true || !payload || payload.ok !== true) {
    throw Error(payload?.error || '无法读取对话列表，请确认 DSH Agents 已启用')
  }
  return normalizeSessions(payload)
}

const css = `
.nc-agents{--fill:var(--c2-soft);--accent:var(--brand)}
.nc-agents *{box-sizing:border-box;min-width:0}
.nc-agents .da-body{position:relative;display:flex;flex-direction:column;flex:1;min-height:0;padding:2px var(--ws-inset) 10px;gap:var(--ws-gap);overscroll-behavior:contain}
.nc-agents .da-line{display:flex;flex:none;min-height:var(--ws-height);align-items:center;gap:6px}
.nc-agents .da-label{flex:none;width:34px;font-size:11px;color:var(--muted)}
.nc-agents .da-line select,.nc-agents .da-line input{flex:1 1 0;width:0;height:var(--ws-height);padding:0 8px;border:1px solid var(--line);border-radius:7px;background:var(--fill);color:var(--c2-ink);font:inherit;font-size:12px}
.nc-agents .da-line select{cursor:pointer}
.nc-agents .da-line input{cursor:text;user-select:text}
.nc-agents .da-line :is(select,input):hover:enabled{border-color:var(--muted)}
.nc-agents .da-line :is(select,input):disabled{opacity:.6;cursor:default}
.nc-agents .da-pair{display:flex;align-items:center;gap:6px;min-width:0;flex:1}
.nc-agents .da-links{justify-content:space-between;gap:10px}
.nc-agents .da-hint{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:11px;color:var(--muted)}
.nc-agents .da-refresh{display:grid;place-items:center;width:23px;height:22px;padding:0;border:none;border-radius:7px;background:transparent;color:var(--muted)}
.nc-agents .da-refresh:hover:enabled{background:var(--fill);color:var(--c2-ink)}
.nc-agents .da-refresh:disabled{opacity:.45;cursor:default}
.nc-agents .da-body .da-stage{display:flex;flex-direction:column;justify-content:center;gap:4px;min-height:54px;padding:6px 9px;overflow:auto;scrollbar-width:thin;cursor:auto;user-select:text;font-size:11px;line-height:1.5;color:var(--muted)}
.nc-agents .da-state{overflow-wrap:anywhere;white-space:pre-wrap}
.nc-agents .da-error{color:var(--c2-danger)}
.nc-agents .da-warn{color:var(--c2-warn)}
.nc-agents .da-meta{flex:none;color:var(--muted)}
.nc-agents .da-preview{margin:0;color:var(--c2-ink);white-space:pre-wrap;overflow-wrap:anywhere}
.nc-agents .da-foot{flex:none;min-height:18px;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
`

const paths = {
  chat: 'M3.1 4.6h13.8a1.3 1.3 0 0 1 1.3 1.3v7.2a1.3 1.3 0 0 1-1.3 1.3h-6.4L6.2 17.4v-3H3.1a1.3 1.3 0 0 1-1.3-1.3V5.9a1.3 1.3 0 0 1 1.3-1.3ZM6.5 9.4h.01M10 9.4h.01M13.5 9.4h.01',
  reload: 'M17 4v5h-5M3 16v-5h5M3.6 7a7 7 0 0 1 13.2 1M16.4 13a7 7 0 0 1-13.2-1',
}

const stop = event => event.stopPropagation()

function createView(React) {
  const { createElement: h, useEffect, useRef, useState } = React
  const icon = (name, size = 16) => h('svg', {
    width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, h('path', { d: paths[name] }))

  function View({
    definition, params, update: patch, Port, UI, title, result, status, error, running, connected,
  }) {
    const [refresh, reload] = useState(0)
    const savedPrompt = typeof params?.prompt === 'string' ? params.prompt : ''
    const [draft, setDraft] = useState(savedPrompt)
    const [data, setData] = useState({})
    const key = 'sessions:' + refresh
    const loading = data.key !== key

    useEffect(() => {
      const controller = new AbortController()
      loadSessions(controller.signal).then(
        value => { if (!controller.signal.aborted) setData({ key, value }) },
        cause => {
          if (!controller.signal.aborted) {
            setData({ key, error: cause?.message ? cause.message : String(cause) })
          }
        },
      )
      return () => controller.abort()
    }, [key])

    useEffect(() => setDraft(savedPrompt), [savedPrompt])

    const body = useRef(null)
    // 画布的缩放监听是原生的，先于 React 的委托监听执行；在这里截住滚轮，让预览区可滚动。
    useEffect(() => {
      const root = body.current
      if (!root) return
      root.addEventListener('wheel', stop, { passive: true })
      return () => root.removeEventListener('wheel', stop)
    }, [])

    const parsed = parseAgentSettings(params?.settings)
    const config = parsed || {}
    const savedId = typeof config.sessionId === 'string' ? config.sessionId.trim() : ''
    const state = data.key === key ? data : {}
    const sessions = state.value || []
    const current = sessions.find(session => session.sessionId === savedId)
    const savedMissing = !loading && !!state.value && !!savedId && !current
    const options = state.value ? agentSessionOptions(sessions, savedId) : []
    const selectedValue = savedId && options.some(option => option.value === savedId) ? savedId : ''
    const connectedPorts = Array.isArray(connected) ? connected : []
    const replyLinked = connectedPorts.includes('回复')
    const promptLinked = connectedPorts.includes('提示词')
    const filesLinked = connectedPorts.includes('文件')
    const busy = running === true
    const notice = typeof error === 'string' ? error : error?.message ? String(error.message) : error ? String(error) : ''

    const write = delta => {
      if (typeof patch === 'function') patch({ settings: JSON.stringify({ ...(parsed || {}), ...delta }) })
    }
    const commitPrompt = () => {
      if (draft !== savedPrompt && typeof patch === 'function') patch({ prompt: draft })
    }

    const receipt = result && typeof result === 'object' && savedId && result.sessionId === savedId
      && typeof result.preview === 'string' && result.preview !== ''
      ? {
          chars: Number.isFinite(result.chars) ? result.chars : result.preview.length,
          preview: result.preview,
          requestId: typeof result.requestId === 'string' ? result.requestId : '',
        }
      : null

    let stage
    if (busy) {
      stage = h('div', { className: 'da-state' }, '正在等待对话回复…')
    } else if (notice) {
      stage = h('div', { className: 'da-state da-error', role: 'alert', title: notice }, notice)
    } else if (state.error) {
      stage = h('div', { className: 'da-state da-error', role: 'alert' },
        h('span', null, '无法读取对话列表：'),
        h('span', null, String(state.error)))
    } else if (receipt) {
      const tail = receipt.requestId ? ' · 请求 ' + (receipt.requestId.length > 8 ? '…' + receipt.requestId.slice(-8) : receipt.requestId) : ''
      stage = h('div', { className: 'da-state da-receipt' },
        h('span', { className: 'da-meta' }, `上次回复 · ${receipt.chars} 字` + tail),
        h('p', { className: 'da-preview' }, receipt.preview + (receipt.chars > receipt.preview.length ? '…' : '')))
    } else if (parsed === null) {
      stage = h('div', { className: 'da-state da-warn' }, '已保存的设置无效，请重新选择目标对话。')
    } else if (!savedId) {
      stage = h('div', { className: 'da-state' }, '请选择目标对话。运行一次只投递一次，不会自动重试。')
    } else if (savedMissing) {
      stage = h('div', { className: 'da-state da-warn' }, '已保存的对话不在当前未归档列表中，请重新选择。')
    } else if (current?.running) {
      stage = h('div', { className: 'da-state da-warn' }, '所选对话正在运行；此时运行会直接提示正忙，请勿重试，等待其空闲后再运行。')
    } else if (status === 'done') {
      stage = h('div', { className: 'da-state' }, replyLinked
        ? '最终回复正文已交给「回复」端点。'
        : '已收到最终回复；未连接「回复」端点，仅在本卡保留摘要。')
    } else if (!promptLinked && !filesLinked && savedPrompt.trim() === '') {
      stage = h('div', { className: 'da-state' }, '填写参数提示词，或连接「提示词」「文件」端点提供内容。')
    } else if (!replyLinked) {
      stage = h('div', { className: 'da-state' }, '运行后在本卡预览回复；连接「回复」端点可交给下游。不会自动重试。')
    } else {
      stage = h('div', { className: 'da-state' }, '运行后等待最终回复，并交给「回复」端点；每次运行只投递一次，不会自动重试。')
    }

    const badge = busy ? '运行中'
      : status === 'error' ? '失败'
        : status === 'done' ? '完成'
          : !savedId ? '未选择'
            : current?.running ? '对话正忙'
              : '待运行'
    const heading = title || definition?.title || '调用对话'
    const refreshButton = h('button', {
      type: 'button',
      className: 'ws-button da-refresh',
      title: state.error ? '重试读取对话列表' : '刷新对话列表',
      'aria-label': state.error ? '重试读取对话列表' : '刷新对话列表',
      disabled: loading,
      onClick: () => reload(value => value + 1),
    }, icon('reload', 14))

    const placeholder = loading ? '正在读取对话…'
      : state.value ? (sessions.length ? '请选择目标对话' : '没有可用的未归档对话')
        : '对话列表不可用'
    const select = h('select', {
      'aria-label': '目标对话',
      value: selectedValue,
      disabled: loading || options.length === 0,
      title: current ? [current.title || '未命名对话', current.cwd].filter(Boolean).join(' · ') : savedMissing ? '已保存的对话不在当前列表中' : undefined,
      onChange: event => {
        const next = event.target.value
        if (next && next !== savedId) write({ sessionId: next })
      },
    },
    h('option', { value: '', disabled: true }, placeholder),
    ...options.map(option => h('option', { key: option.value, value: option.value, title: option.title }, option.label)))

    const promptInput = h('input', {
      type: 'text',
      value: draft,
      placeholder: '参数提示词（可选）',
      'aria-label': '提示词参数',
      title: '「提示词」端点收到文本时优先；未连接或为空时使用这里的参数',
      autoComplete: 'off',
      spellCheck: false,
      onChange: event => setDraft(event.target.value),
      onBlur: commitPrompt,
      onKeyDown: event => {
        if (event.key === 'Enter' && !event.nativeEvent?.isComposing && !event.isComposing) {
          event.currentTarget?.blur?.()
        }
      },
    })

    const filesHint = filesLinked ? '已连接 · 接收路径数组或每行一条' : '可选 · 文件路径'

    return h(UI?.StudioCard ?? 'section', {
      title: heading,
      icon: icon('chat', 18),
      badge,
      active: busy,
      actions: refreshButton,
      className: 'nc-agents',
    },
    h('style', null, css),
    h('div', { ref: body, className: 'ws-body da-body', onKeyDown: stop, onDoubleClick: stop },
      h('div', { className: 'da-line' },
        h('span', { className: 'da-label' }, '对话'),
        select),
      h('div', { className: 'da-line' },
        h(Port, { id: '提示词' }),
        promptInput),
      h('div', { className: 'da-line da-links' },
        h('span', { className: 'da-pair' },
          h(Port, { id: '文件' }),
          h('span', { className: 'da-hint', title: filesHint }, filesHint)),
        h(Port, { id: '回复' })),
      h('div', { className: 'ws-stage da-stage' }, stage),
      h('div', { className: 'ws-foot da-foot', title: '运行一次只投递一次，失败时不会自动重试' }, '一次运行 · 仅投递一次 · 不自动重试')))
  }
  return View
}

const components = new WeakMap()
function DSHAgentCall(props) {
  const { React } = props
  if (!components.has(React)) components.set(React, createView(React))
  return React.createElement(components.get(React), props)
}

export const views = { DSHAgentCall }
