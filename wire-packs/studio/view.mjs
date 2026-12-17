// Standalone view module. The host supplies React, DSH Canvas controls and an inline Port.
const initial = '#596AFF'
const channels = ['r', 'g', 'b']
const presets = [initial, '#9359EA', '#EF5286', '#FF843F', '#F6C532', '#32BC83', '#259FC5']
const valid = hex => typeof hex === 'string' && /^#[a-f0-9]{6}$/i.test(hex)
function rgb(hex) {
  const n = parseInt((valid(hex) ? hex : initial).slice(1), 16)
  return { r: n >> 16, g: n >> 8 & 255, b: n & 255 }
}
function hexOf(color) {
  return '#' + channels.map(k => Math.max(0, Math.min(255, Math.round(color[k]))).toString(16).padStart(2, '0')).join('').toUpperCase()
}
function tones(hex) {
  const { r, g, b } = rgb(hex)
  return [0.78, 0.43, 0, -0.33, -0.65].map(amount => {
    const mix = n => n * (1 - Math.abs(amount)) + Math.max(0, amount) * 255
    return hexOf({ r: mix(r), g: mix(g), b: mix(b) })
  })
}
function contrast(hex) {
  const linear = n => n <= 10 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4
  const { r, g, b } = rgb(hex)
  const light = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
  const black = (light + 0.05) / 0.05, white = 1.05 / (light + 0.05)
  return { ink: black >= white ? '#000' : '#fff', ratio: Math.max(black, white).toFixed(2) }
}

const css = `
.wire-studio .ws-colors { justify-content:space-between }
.wire-studio .ws-art { border-radius:11px; position:relative; overflow:hidden; display:flex; align-items:center; justify-content:space-between; padding:0 14px; flex:1; min-height:50px; box-shadow:inset 0 0 0 1px var(--line) }
.wire-studio .ws-num { font-family:ui-monospace,Consolas,monospace; font-weight:600 }
.wire-studio .ws-input { padding:0; border:0; width:100%; height:100%; opacity:0; position:absolute; inset:0; cursor:pointer }
.wire-studio .ws-channel { height:27px; display:grid; align-items:center; grid-template-columns:16px minmax(0,1fr) 28px; gap:10px }
.wire-studio .ws-slider { width:100%; margin:0; min-width:0; cursor:ew-resize; accent-color:var(--brand) }
.wire-studio .ws-chip { appearance:none; border:0; color:inherit; font:inherit; cursor:pointer; padding:0; display:grid; place-items:center; border-radius:7px; box-shadow:inset 0 0 0 1px var(--line) }
.wire-studio .ws-chip:hover { box-shadow:inset 0 0 0 2px var(--surface),0 0 0 1px var(--muted) }
.wire-studio :is(button,input):focus-visible,.wire-studio .ws-art:focus-within { outline:2px solid var(--brand); outline-offset:2px }
.wire-studio .ws-scale { flex:none; display:grid; grid-template-columns:repeat(5,1fr); gap:5px }
.wire-studio .ws-stop { display:grid; padding:0; border:none; background:transparent; color:inherit; font:inherit; cursor:pointer; text-align:center; gap:5px; border-radius:7px }
.wire-studio .ws-stop:hover .ws-chip { box-shadow:inset 0 0 0 2px var(--surface),0 0 0 1px var(--muted) }
`

function Card({ props, mixer, hex, message, error, children }) {
  const { React, UI, t, Port, running, connected } = props
  const h = React.createElement
  const linked = connected?.includes('color')
  const state = !running ? t('预览', 'Preview') : linked ? t('实时', 'Live') : t('未连接', 'Unlinked')
  const label = mixer ? t('实时调色', 'Color mixer') : t('色板预览', 'Palette')
  const icon = h('svg', { width: 18, height: 18, viewBox: '0 0 18 18', 'aria-hidden': true },
          mixer ? [0, 1, 2].map(i => h('g', { key: i, stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' },
            h('path', { d: `M2 ${4 + i * 5}h14` }), h('circle', { cx: [6,12,8][i], cy: 4 + i * 5, r: 2, fill: hex })))
            : tones(hex).slice(1,4).map((color,i) => h('rect', { key: i, x: i * 6 + 1, y: 2, width: 5, height: 14, rx: 1.8, fill: color, stroke: 'var(--line)' })))
  return h(UI.StudioCard, { title:label, icon, badge:state, active:running && linked },
    h('style', null, css),
    h('div', { style: { height: 20, flex: 'none' } }, h(Port, { id: 'color', side: mixer ? 'right' : 'left', label: t('颜色', 'Color') })),
    h('div', { className: 'ws-body ws-colors' }, children,
      h('div', { className: 'ws-foot', title: error || message, role: 'status', style: error ? { color: 'var(--dsw-alias-state-error-primary)' } : undefined }, error || message)))
}

function button({ React, UI }, text, onClick) {
  const h = React.createElement
  return UI?.UiButton ? h(UI.UiButton, { variant: 'quiet', size: 'xs', onClick }, text)
    : h('button', { type: 'button', onClick }, text)
}

// Keep one in-flight edit and only the latest pending edit during a drag.
function useEdit({ React, running, call }) {
  const [error, setError] = React.useState('')
  const state = React.useRef({})
  React.useEffect(() => {
    const session = state.current = {}
    setError('')
    return () => { session.closed = true }
  }, [running])
  async function send(action, payload) {
    if (!running) return
    const session = state.current
    session.next = payload
    if (session.busy) return
    session.busy = true
    setError('')
    while (session.next && !session.closed) {
      const next = session.next
      session.next = null
      try { await call(action, next) }
      catch (e) { if (!session.closed) setError(e.message || String(e)) }
    }
    session.busy = false
  }
  return [send, error]
}

function WireMixer(props) {
  const { React, UI, t, result, running, connected, params, update } = props
  const h = React.createElement
  const color = { ...rgb(initial), ...params }
  const hex = hexOf(color)
  const { ink } = contrast(hex)
  const [send, error] = useEdit(props)
  // A returned pick changes the saved starting color, without sending another edit.
  React.useEffect(() => {
    if (running && result?.source === 'palette' && valid(result.hex) && result.hex !== hex) update(rgb(result.hex))
  }, [running, result?.source, result?.hex])
  function change(next) {
    const patch = { r: next.r, g: next.g, b: next.b }
    update(patch)
    void send('set', patch)
  }
  const message = !connected?.includes('color') ? t('连接「色板预览」即可双向选色', 'Link a Palette for two-way editing')
    : !running ? t('运行后，色板会随滑杆实时变化', 'Run to update the palette as you drag')
    : result?.ack === hex ? (result.source === 'palette' ? t('已应用色板回传的颜色', 'Applied a color from the palette') : t('色板已同步', 'Palette synchronized'))
    : t('等待色板确认…', 'Waiting for the palette…')
  return h(Card, { props, mixer: true, hex, message, error },
    h('div', { className: 'ws-art', style: { background: hex, color: ink } },
      h('span', { className: 'ws-num', style: { fontSize: 23, letterSpacing: '.025em' } }, hex),
      h('span', { style: { fontSize: 11, border: '1px solid currentColor', borderRadius: 20, padding: '4px 9px' } }, t('选色', 'Pick color')),
      h('input', { type: 'color', className: 'ws-input', 'aria-label': t('选取自定义颜色', 'Pick custom color'), value: hex, onChange: e => change(rgb(e.target.value)) })),
    h('div', null, channels.map((key,i) => {
      const label = [t('红色','Red'), t('绿色','Green'), t('蓝色','Blue')][i]
      const onChange = value => change({ ...color, [key]: value })
      const controls = { min: 0, max: 255, step: 1, value: color[key], className: 'ws-slider' }
      return h('div', { key, className: 'ws-channel', style: { '--cvui-accent': ['#E35660','#1FAE80','#508BFF'][i] } },
        h('strong', { className: 'ws-num' }, key.toUpperCase()),
        UI?.UiRange ? h(UI.UiRange, { ...controls, ariaLabel: label, onChange })
          : h('input', { ...controls, type: 'range', 'aria-label': label, onChange: e => onChange(Number(e.target.value)) }),
        h('span', { className: 'ws-num', style: { textAlign: 'right' } }, color[key]))
    })),
    h('div', { className: 'ws-row ws-small' }, t('常用色', 'Presets'), button(props, t('重置', 'Reset'), () => change(rgb(initial)))),
    h('div', { role: 'group', 'aria-label': t('常用色', 'Presets'), style: { display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 6 } },
      presets.map(value => h('button', { key: value, type: 'button', className: 'ws-chip', title: value,
        'aria-label': t('应用 ', 'Apply ') + value, 'aria-pressed': hex === value, onClick: () => change(rgb(value)),
        style: { height: 26, background: value, color: contrast(value).ink } }, hex === value ? '✓' : null))))
}

function WirePalette(props) {
  const { React, t, running, result, connected, params, update } = props
  const h = React.createElement
  const [send, error] = useEdit(props)
  const hex = running && valid(result?.hex) ? result.hex : valid(params?.base) ? params.base.toUpperCase() : initial
  const colors = running && result?.colors?.length === 5 && result.colors.every(valid) ? result.colors : tones(hex)
  const { ink, ratio } = contrast(hex)
  function pick(index) {
    update({ base: colors[index] })
    void send('pick', { index, hex:colors[index] })
  }
  const message = !running ? t('点击色块预览，运行后可回传', 'Pick a shade to preview. Run to send it back.')
    : connected?.includes('color') ? t('点击色块，沿同一条线回传颜色', 'Pick a shade to send it back on this wire')
    : t('连接「实时调色」以回传颜色', 'Link a mixer to send colors back')
  return h(Card, { props, hex, message, error },
    h('div', { className: 'ws-art', style: { background: hex, color: ink } },
      h('svg', { viewBox: '0 0 160 120', preserveAspectRatio: 'none', 'aria-hidden': true, style: { position: 'absolute', right: 0, width: '52%', height: '100%' } },
        h('circle', { cx: 113, cy: 34, r: 17, fill: colors[0] }),
        h('path', { d: 'M0 120Q32 80 66 77T160 43V120Z', fill: colors[1] }),
        h('path', { d: 'M0 120Q25 63 65 85T160 59V120Z', fill: colors[3] }),
        h('path', { d: 'M0 120Q59 120 102 93T160 83V120Z', fill: colors[4] })),
      h('div', { style: { position: 'relative' } },
        h('div', { style: { font: 'bold 38px/1 Georgia, serif', marginBottom: 7 } }, 'Aa'),
        h('span', { className: 'ws-num', style: { fontSize: 15, userSelect: 'text' } }, hex))),
    h('div', { className: 'ws-row ws-small' }, t('明暗色阶', 'Shades'), running
      ? h('span', { className: 'ws-num' }, `RGB ${Object.values(rgb(hex)).join(' · ')}`)
      : button(props, t('重置预览', 'Reset preview'), () => update({ base: initial }))),
    h('div', { className: 'ws-scale', role: 'group', 'aria-label': t('明暗色阶', 'Shades') }, colors.map((value, index) =>
      h('button', { key: index, type: 'button', className: 'ws-stop', onClick: () => pick(index), title: value,
        'aria-label': (running ? t('回传 ', 'Send ') : t('预览 ', 'Preview ')) + value, 'aria-pressed': index === 2 },
        h('span', { className: 'ws-chip', style: { height: 36, color: contrast(value).ink, background: value } }, index === 2 ? '✓' : null),
        h('span', { className: 'ws-num', style: { fontSize: 10 } }, value.slice(1))))),
    h('div', { className: 'ws-row ws-small' }, ink === '#000' ? t('黑字对比度', 'Black text contrast') : t('白字对比度', 'White text contrast'),
      h('strong', { className: 'ws-num' }, `${ratio}:1 · ${Number(ratio) >= 7 ? 'AAA' : 'AA'}`)))
}

export const views = { WireMixer, WirePalette }
