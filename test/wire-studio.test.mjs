import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { WireHost } from '../wire-host.js'
import { catalog } from '../wire-catalog.js'
import { fromWireDocument, toWireDocument } from '../wire-document.js'
import { createViews, describe } from '../wire-views.mjs'
import { views } from '../wire-packs/studio/view.mjs'

test('Studio views, graph and endpoint names agree', async () => {
  const {packs,views:files} = await catalog()
  const pack = packs.find(p=>p.id==='wire-studio')
  assert.ok(files.has(pack.id))
  for (const node of pack.nodes) {
    const def = describe(node)
    assert.equal(typeof views[def.type],'function')
    assert.equal(def.frame,'custom')
    assert.equal(def.ports[0].id,'color')
    assert.ok(def.fields.every(f=>Object.hasOwn(def.defaults,f.id)))
  }
})

test('custom Wire views receive and apply the selected node palette', () => {
  const React = {
    Component: class {},
    createElement(type,props,...children) { return {type,props:props ?? {},children} },
    useRef(current) { return {current} },
    useLayoutEffect() {},
    createContext(value) { return {Provider:'provider',value} },
    useContext(context) { return context.value },
  }
  const kit = createViews(React)
  const skin = {body:'#553333',header:'#332222',border:'#6a4141',text:'#d8cccc',muted:'#a89494'}
  const content = kit.Content({component:()=>null,props:{skin},measure:()=>{},full:true})
  assert.equal(content.props.style['--c2-bg'],'#553333')
  assert.equal(content.props.style['--c2-panel'],'#553333')
  assert.equal(content.props.style['--c2-header'],'#332222')
  assert.equal(content.props.style['--c2-line'],'#6a4141')
  assert.equal(content.props.style['--c2-ink'],'#d8cccc')
  assert.equal(content.props.style['--c2-muted'],'#a89494')
  assert.match(kit.css,/\.wire-studio \.ws-header[^\n]*background:var\(--c2-header\)/)
})

test('custom Wire views preserve the original theme palette when no node color is selected', () => {
  const React = {
    Component: class {},
    createElement(type,props,...children) { return {type,props:props ?? {},children} },
    useRef(current) { return {current} },
    useLayoutEffect() {},
    createContext(value) { return {Provider:'provider',value} },
    useContext(context) { return context.value },
  }
  const content = createViews(React).Content({component:()=>null,props:{skin:null},measure:()=>{},full:true})
  const style = content.props.style
  assert.equal(style['--c2-bg'],'var(--dsw-alias-bg-base)')
  assert.equal(style['--c2-panel'],'var(--dsw-alias-bg-layer-1)')
  assert.equal(style['--c2-soft'],'var(--dsw-alias-bg-layer-2)')
  assert.equal(style['--c2-header'],'transparent')
})

test('color controls operate on live instances and reverse picks preserve the displayed color', async t => {
  const doc = JSON.parse(await readFile(new URL('../wire-examples/实时调色.json',import.meta.url),'utf8'))
  const graph = fromWireDocument(doc)
  assert.deepEqual(toWireDocument(graph),doc)
  const host = new WireHost()
  t.after(()=>host.cancelAll())
  const id = await host.start({read:async()=>({graph,revision:'test'})},{home:'local',workflow:'studio',revision:'test'})
  async function synced(hex) {
    for (let i=0; i<200; i++) {
      const {nodes,status,error} = host.state(id)
      assert.equal(status,'running',error)
      if (nodes.mixer.result?.ack===hex && nodes.palette.result?.hex===hex) return nodes.palette.result
      await wait(20)
    }
    assert.fail('No acknowledgement for '+hex)
  }
  const first = await synced('#596AFF')
  const color = await host.call(id,'mixer','set',{r:255,g:0,b:123})
  assert.equal(color.hex,'#FF007B')
  const latest = await synced(color.hex)
  assert.notEqual(first.colors[3],latest.colors[3])
  const picked = await host.call(id,'palette','pick',{index:3,hex:first.colors[3]})
  assert.equal(picked.hex,first.colors[3])
  await synced(picked.hex)
  await host.cancelAll()
  await assert.rejects(host.call(id,'mixer','set',{r:0}),{status:409})
})
