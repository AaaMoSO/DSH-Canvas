import { bind, css } from './wire-kit.mjs'

// Shared chrome for full-card views. Controls keep their natural height; only the stage grows.
const studioCSS = `
.wire-studio{--muted:var(--c2-muted);--line:var(--c2-line);--surface:var(--c2-panel);--brand:var(--c2-accent);--ws-inset:14px;--ws-gap:6px;--ws-height:26px;background:var(--surface);color:var(--c2-ink);display:flex;flex-direction:column;height:100%;border-radius:inherit;font-size:12px;line-height:1.3;font-variant-numeric:tabular-nums;box-sizing:border-box;min-width:0}
.wire-studio .ws-header,.wire-studio .ws-row{display:flex;align-items:center;gap:8px;justify-content:space-between}
.wire-studio .ws-header{flex:none;height:38px;padding:0 var(--ws-inset);background:var(--c2-header);border-radius:inherit;border-bottom-left-radius:0;border-bottom-right-radius:0;cursor:grab;user-select:none}
.wire-studio .ws-header:active{cursor:grabbing}
.wire-studio .ws-title{display:flex;align-items:center;gap:8px;font-size:14px;letter-spacing:.02em;font-weight:600;min-width:0;margin-right:auto}
.wire-studio .ws-title>svg{flex:none}
.wire-studio .ws-title>span,.wire-studio .ws-foot{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wire-studio .ws-body{padding:8px var(--ws-inset) 12px;flex:1;min-height:0;display:flex;flex-direction:column;gap:var(--ws-gap)}
.wire-studio .ws-small,.wire-studio .ws-foot{font-size:11px;color:var(--muted)}
.wire-studio .ws-foot{min-height:18px;flex:none}
.wire-studio .ws-row{flex:none;min-width:0}
.wire-studio .ws-field{display:flex;align-items:center;gap:8px;flex:0 0 var(--ws-height);min-width:0;color:var(--muted)}
.wire-studio .ws-field>span{flex:none;min-width:50px;font-size:11px}
.wire-studio .ws-field :is(input,select),.wire-studio .ws-button{box-sizing:border-box;height:var(--ws-height);margin:0;padding:0 8px;border:1px solid var(--line);border-radius:7px;background:var(--c2-soft);color:var(--c2-ink);font:inherit;cursor:pointer}
.wire-studio .ws-field :is(input,select){min-width:0;width:0;flex:1;text-overflow:ellipsis}
.wire-studio .ws-field input{cursor:text;user-select:text}
.wire-studio .ws-button{white-space:nowrap;flex:none;font-size:11px}
.wire-studio .ws-button:disabled{opacity:.5;cursor:default}
.wire-studio .ws-button:hover:enabled,.wire-studio .ws-field :is(input,select):hover:enabled{border-color:var(--muted)}
.wire-studio :is(button,input,select):focus-visible{outline:2px solid var(--brand);outline-offset:1px}
.wire-studio .ws-stage{position:relative;flex:1 1 0;min-height:60px;border-radius:11px;overflow:hidden;background:var(--c2-bg);box-shadow:inset 0 0 0 1px var(--line)}
`

// The canvas owns gestures and wires. A view owns its DOM and React state.
const kits = new WeakMap()
export function createViews(React) {
  if (kits.has(React)) return kits.get(React)
  const h = React.createElement
  const UI = { ...bind(React), StudioCard }
  function StudioCard({ title, icon, badge, active, actions, className = '', children }) {
    return h('section', { className: 'wire-studio ' + className, 'aria-label': title },
      h('div', { className: 'ws-header', 'data-wire-drag': '' },
        h('div', { className: 'ws-title' }, icon, h('span', { title }, title)),
        badge && h(UI.UiBadge, { tone: active ? 'accent' : 'muted' }, badge), actions),
      children)
  }
  const Context = React.createContext(null)
  class Boundary extends React.Component {
    state = { failed: false }
    componentDidCatch() { this.props.onFail?.() }
    static getDerivedStateFromError() { return { failed: true } }
    render() { return this.state.failed ? this.props.fallback : this.props.children }
  }
  function Port({ id, label, side }) {
    const { definition, connected } = React.useContext(Context)
    const spec = definition.ports.find(p => p.id === id)
    if (!spec) throw Error('Unknown endpoint ' + id)
    const right = side ? side === 'right' : spec.side === 'right'
    return h('span', { 'data-wire-port': id, 'data-wire-side': right ? 'right' : 'left',
      style: { display:'flex', minHeight:20, alignItems:'center', justifyContent:right?'flex-end':'flex-start',
        color:connected.includes(id)?'var(--c2-accent)':'var(--c2-muted)',fontSize:11 } }, label ?? id)
  }
  function Content({ component, props, measure, full }) {
    const root = React.useRef(null)
    const latest = React.useRef(measure)
    latest.current = measure
    React.useLayoutEffect(() => {
      const el = root.current
      const card = el.closest('[data-node-id]')
      let frame = 0
      const read = () => {
        frame = 0
        const rect = card.getBoundingClientRect()
        if (!rect.width || !card.offsetWidth) return
        const scale = rect.width / card.offsetWidth
        const offsets = new Map()
        for (const row of el.querySelectorAll('[data-wire-port]')) {
          const r = row.getBoundingClientRect()
          if (r.height) offsets.set(row.dataset.wirePort,{ y: Math.max(12, Math.min(card.offsetHeight-12, Math.round((r.top+r.height/2-rect.top)/scale))), side: row.dataset.wireSide })
        }
        latest.current(offsets)
      }
      const schedule = () => { if (!frame) frame = requestAnimationFrame(read) }
      const observer = new ResizeObserver(schedule)
      function observe() {
        observer.disconnect()
        observer.observe(el)
        for (const row of el.querySelectorAll('[data-wire-port]')) observer.observe(row)
        schedule()
      }
      const mutations = new MutationObserver(records => records.some(r => r.type==='childList') ? observe() : schedule())
      mutations.observe(el, { subtree:true, childList:true, attributes:true, attributeFilter:['style','class','data-wire-side'] })
      observe()
      el.addEventListener('scroll', schedule, true)
      return () => { observer.disconnect(); mutations.disconnect(); cancelAnimationFrame(frame); el.removeEventListener('scroll', schedule, true) }
    }, [component,full])
    const skin = props?.skin ?? {}
    return h('div', { ref:root, 'data-nc-view':'1', 'data-wire-body':'',
      style:{ position:'absolute',inset:0,overflow:'auto',borderRadius:'inherit',userSelect:'text',cursor:'default',boxSizing:'border-box',
        '--c2-bg':skin.input ?? skin.body ?? 'var(--dsw-alias-bg-base)',
        '--c2-panel':skin.body ?? 'var(--dsw-alias-bg-layer-1)',
        '--c2-soft':skin.soft ?? skin.header ?? 'var(--dsw-alias-bg-layer-2)', '--c2-header':skin.header ?? 'transparent',
        '--c2-ink':skin.text ?? 'var(--dsw-alias-label-primary)', '--c2-muted':skin.muted ?? 'var(--dsw-alias-label-secondary)',
        '--c2-line':skin.border ?? 'var(--dsw-alias-border-l1)',
        '--c2-accent':'var(--dsw-alias-brand-primary)', '--c2-danger':'var(--dsw-alias-state-error-primary)', '--c2-warn':'var(--dsw-alias-state-warn-primary)' } },
      h(Context.Provider, {value: props}, h(component, {...props, React, UI, Port})))
  }
  const kit = { Boundary, Content, UI, css: css + studioCSS }
  kits.set(React,kit)
  return kit
}

export function describe(def) {
  const fields = def.fields.map(field => ({ ...field, id:field.name }))
  return { ...def, title:def.display_name, fields, defaults:Object.fromEntries(fields.map(f => [f.id, f.default])),
    ports:def.ports.map(p=>({...p,id:p.name,type:p.type||'*',direction:p.side==='right'?'out':'in'})) }
}
