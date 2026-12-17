// A blank panel is the failure mode nobody can debug from a screenshot: render the canvas once,
// with the extension loader and the host unanswered, and insist that the frame is there.
const fs = require('node:fs')
const path = require('node:path')
const CLIENT = path.join(__dirname, '..', 'client.js')

const el = () => ({
  style: { setProperty() {}, removeProperty() {} },
  dataset: {},
  setAttribute() {},
  appendChild(c) { return c },
  addEventListener() {},
  removeEventListener() {},
  getBoundingClientRect: () => ({ left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600 }),
  querySelector: () => null,
  focus() {},
  closest: () => null,
})
const documentStub = {
  documentElement: el(), body: el(), createElement: el, createElementNS: el,
  addEventListener() {}, removeEventListener() {}, querySelector: () => null,
  querySelectorAll: () => [], elementFromPoint: () => null, activeElement: null,
}
const mem = new Map()
const localStorageStub = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
}
const windowStub = {
  innerWidth: 1400, innerHeight: 900, devicePixelRatio: 1, localStorage: localStorageStub,
  addEventListener() {}, removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: () => 0, cancelAnimationFrame() {},
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  __ModuleLoader__: { load(def) { windowStub.__def = def } },
}
class Component {
  constructor(props) {
    this.props = props
    this.state = {}
  }

  setState(patch) {
    this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) }
  }
}
const React = {
  Component,
  createElement: (type, props, ...children) => ({
    type, props: props || {}, key: props ? props.key : undefined,
    children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
  }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useReducer: (r, init) => [typeof init === 'function' ? init() : init, () => {}],
  useRef: (v) => ({ current: v }),
  useEffect: () => {}, useLayoutEffect: () => {}, useCallback: (f) => f, useMemo: (f) => f(),
  memo: (f) => f, Fragment: 'fragment',
}
let Panel = null
const ctx = {
  effect() {},
  get: () => undefined,
  slots: { inject(n, f) { if (n === 'main') f() }, register(s, C) { if (s.name === 'main') Panel = C; return {} } },
}
let src = fs.readFileSync(CLIENT, 'utf8')
const patches = [
  ["const [barMenu, setBarMenu] = useStored('barMenu', null)",
    "const [barMenu, setBarMenu] = [{ top: 40, width: 320, split: 0.36, open: true, closing: false }, () => {}]"],
  ['if (graph.nodes.length === 0 || shellReady !== true || compact) return null', 'if (false) return null'],
  ['        const shellRect = shellRef.current === null ? null : shellRef.current.getBoundingClientRect()',
    '        const shellRect = { width: 900, height: 600 }'],
  ['const [slide, setSlide] = React.useState(null)',
    'const [slide, setSlide] = React.useState({ page: 180, content: 0, animate: false })'],
  ['const [door, setDoor] = React.useState(null)',
    'const [door, setDoor] = React.useState({ left: 0, top: 40, width: 1200, height: 860, flush: true })'],
  ["const [barSection, setBarSection] = useStored('barSection', null)",
    "const [barSection, setBarSection] = ['nodes', () => {}]"],
  ["useStored('extensions', [])", "[[{id:'sample',name:'Demo',enabled:true,removable:true,settings:[]},{id:'core',name:'Other',origin:'bundled',removable:true,enabled:false,settings:[{key:'size',type:'number'}]}],()=>{}]"],
  ['const [removedBuiltins, setRemovedBuiltins] = React.useState([])', "const [removedBuiltins, setRemovedBuiltins] = [[{id:'wire-demo',name:'Demo'}],()=>{}]"],
  ["useStored('extensionMenu', false)", "useStored('extensionMenu', true)"],
  // The slot is wrapped in an error boundary; the harness renders the canvas itself.
  ['        }, CanvasPanel))', '        }, Panel))'],
]
for (const [from, to] of patches) {
  if (!src.includes(from)) throw new Error('patch anchor missing: ' + from.slice(0, 40))
  src = src.replace(from, to)
}
new Function(
  'window', 'document', 'localStorage', 'fetch', 'navigator', 'history', 'location',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'console', 'React', src,
)(
  windowStub, documentStub, localStorageStub,
  () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
  { userAgent: 'node', language: 'en' }, { pushState() {} }, { href: 'http://localhost/' },
  () => 0, () => {}, () => 0, () => {}, () => 0, () => {}, console, React,
)
const plugin = windowStub.__def.factory((n) => (n === 'react' ? React : {}))
plugin.apply(ctx)
// React would call the panel's child components while rendering them. The harness only builds the
// elements, so run the ones that can be run outside React: a list component that reaches for a
// helper left behind in the panel throws here instead of on screen.
let ranComponents = 0
function hydrate(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(hydrate)
  const props = node.props ?? {}
  if (typeof node.type === 'function') {
    const source = String(node.type)
    // Hook users need a real renderer, and a class component is not ours to instantiate here.
    if (!source.startsWith('class ') && !source.includes('useStored') && !source.includes('React.use')) {
      ranComponents += 1
      return hydrate(node.type(props))
    }
  }
  // This stub keeps children beside props, the way the canvas' own tree is built here.
  const children = node.children !== undefined ? node.children : props.children
  if (children === undefined) return node
  return { ...node, children: hydrate(children) }
}
const tree = hydrate(Panel())
const elements = new Map()
const keys = new Set()
const found = []
const all = []
const walk = (node) => {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach(walk); return }
  if (node.key === 'extension-dialog' || node.key === 'extension-add') throw Error('Unexpected management popup or shortcut')
  elements.set(node.key, node)
  if (['settings-dialog','index','fields','detail-actions','tools'].includes(node.key) && Array.isArray(node.children)) {
    const siblings = node.children.filter(Boolean).map(child => child.key)
    const duplicate = siblings.find((key, i) => siblings.indexOf(key) !== i)
    if (duplicate !== undefined) throw Error('Duplicate settings key: ' + duplicate)
  }
  keys.add(node.key)
  if (node.props !== undefined && node.props.style !== undefined) {
    const s = node.props.style
    all.push(s)
    if (s.transform !== undefined && String(s.transform).includes('translateX')) found.push(s)
    if (Object.keys(s).some((k) => k.startsWith('--nc-'))) found.push(s)
  }
  walk(node.children)
}
walk(tree)
const minimapDiv = all.find((s) => s.cursor === 'crosshair')
const pageStyle = all.find((s) => s.position === 'fixed')
const menuVars = found.find((s) => '--nc-menu-w' in s)
for (const key of ['search','section:nodes','section:workflows','extension-menu','extension:sample','extension-settings']) {
  if (!keys.has(key)) throw Error('Missing panel element ' + key)
}
function click(key) {
  const item = elements.get(key)
  if (!item || item.props.disabled || typeof item.props.onClick !== 'function') throw Error('Unavailable action: ' + key)
  item.props.onClick({stopPropagation(){}})
  elements.clear()
  walk(hydrate(Panel()))
}
function expectKeys(...names) {
  for (const name of names) if (!elements.has(name)) throw Error('Missing settings element: ' + name)
}
if (elements.get('extension:sample').props.onClick || elements.has('settings-dialog')) throw Error('Extension icon opens a popup')
click('extension-settings')
expectKeys('settings-dialog','section:/general','section:/extensions','section:sample','section:core')
click('section:sample')
expectKeys('detail-actions','pause','exportWorkflow','trash')
if (elements.has('footer')) throw Error('Empty form should have no save button')
click('trash')
expectKeys('name-dialog','settings-dialog')
if (elements.get('name-dialog').props.style.zIndex <= elements.get('settings-dialog').props.style.zIndex) throw Error('Removal confirmation hidden')
click('cancel')
click('section:core')
expectKeys('field:size','play','save')
expectKeys('trash')
click('trash')
expectKeys('name-dialog')
click('cancel')
click('section:/extensions')
expectKeys('create','reload','drop','archive','register','removed:wire-demo','restore')
click('section:sample')
expectKeys('detail-actions','pause')
if (keys.has('section:source')) throw Error('Unexpected source picker')
if (minimapDiv === undefined || pageStyle === undefined || menuVars === undefined) {
  console.log('FAIL the panel did not render its canvas: minimap/minimap vars missing')
  process.exit(1)
}
console.log('ok   the panel renders a canvas, a sheet and its menu variables')
process.exit(0)
