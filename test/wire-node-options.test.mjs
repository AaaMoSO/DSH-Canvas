import test from 'node:test'
import assert from 'node:assert/strict'
import harness from './harness.cjs'
import { createViews } from '../wire-views.mjs'
import { activate } from '../extensions/dsh-agents/client.mjs'

const { client, buildFunction } = harness
const get = (name, scope = {}) => buildFunction(client, name, scope)
const contribution = get('nodeContribution')
const extensionSkin = get('extensionSkin', {CSS:{supports:(_,v)=>v!=='invalid'}})
const menuBranch = get('menuBranch', {GLYPHS:{refresh:[]}})
const entry = {pack:{extension:'dsh-agents',id:'dsh-agents/main'},def:{localType:'DSHAgentCall'}}
const t = zh => zh

function fixture() {
  const owner = {extension:'dsh-agents', pack:'main'}
  activate({nodes:{register:r => Object.assign(owner,r)}})
  const node = { id:'1', type:'dsh-agents/main/DSHAgentCall', color:'red', wire:true,
    inputs:[], outputs:[], widgetStore:{settings:'{"sessionId":"demo"}',prompt:'hello'}, widgets:['{"sessionId":"demo"}','hello'] }
  const graphRef = {current:{nodes:[node], links:[]}}
  const activeDoc = {}, notices = [], history = [], session = {current:{}}
  const scope = { graphRef,docs:{active:activeDoc},activeDoc,extensionSessionRef:session,menuBranch,
    showNotice:msg=>notices.push(msg), tr:t, clone:structuredClone, runDetail:null, currentWorkflow:'test',
    widgetStoreOf:n=>n.widgetStore, linkedPorts:new Map(), prefersChinese:()=>true,
    parameterDrag:{current:null}, widgetSpecsOf:()=>[{name:'settings',index:0},{name:'prompt',index:1}],
    pushHistory:()=>history.push(graphRef.current), updateGraph:p=>Object.assign(graphRef,{current:{...graphRef.current,...p}}),
  }
  const nodeContext = get('nodeContext',scope)
  scope.nodeContext = nodeContext
  const designer = {current:{ownerOf:()=>owner,nodeContext}}
  const ownerMenu = get('ownerMenu',{...scope,designer,patchParams:get('patchParams',scope)})
  return {owner,node,history,notices,session,scope,designer,ownerMenu,
    menu:()=>ownerMenu(graphRef.current.nodes[0],owner),
    snapshot:()=>nodeContext(graphRef.current.nodes[0])}
}

test('ownership uses the catalog including legacy packs, never a saved origin or a matching local name alone', () => {
  const {owner} = fixture()
  assert.equal(contribution(entry,[owner]),owner)
  assert.equal(contribution(undefined,[owner]),undefined)
  for (const other of [{pack:'sub'},{extension:'other'},{type:'Other'}]) {
    assert.equal(contribution(entry,[{...owner,...other}]),undefined)
  }
  const legacy = {extension:'wire-basic',pack:'main',type:'WireAsk'}
  assert.equal(contribution({pack:{extension:'wire-basic',id:'wire-basic'},def:{localType:'WireAsk'}},[legacy]),legacy)
})

test('native properties and sockets ignore legacy color, old documents keep it', () => {
  assert.doesNotMatch(client,/setNodeColor|props\.color|swatchGrid|presetOf\(node\.color\)/)
  assert.doesNotMatch(harness.grabFunction(client,'renderPortRow'),/skin\.body/)
  const {node} = fixture()
  assert.equal(get('serializeGraph',{widgetStoreOf:n=>n.widgetStore})({nodes:[node],links:[]}).nodes[0].color,'red')
  const skin = get('nodeSkin')
  assert.equal(skin(null).body,'var(--dsw-alias-bg-layer-1)')
  assert.deepEqual(skin(extensionSkin({skin:{body:'blue',border:'invalid',width:'400px'}})),{
    body:'blue',header:'color-mix(in srgb,var(--nc-rise) 72%,var(--nc-panel))',
    border:'var(--dsw-alias-border-l1)',text:'var(--dsw-alias-label-primary)',
    muted:'var(--dsw-alias-label-secondary)',input:'var(--dsw-alias-bg-base)',
  })
  assert.deepEqual(extensionSkin({skin:{body:'blue',border:'invalid',width:'400px'}}),{body:'blue'})
})

test('the conversation extension changes one card through a submenu, preserving session, prompt, theme and undo', async () => {
  const {menu,owner,snapshot,history,notices,scope} = fixture()
  const React = {Component:class {},createElement:(type,props)=>({type,props}),useRef:()=>({}),useLayoutEffect(){},createContext:()=>({})}
  const kit = createViews(React)
  const style = () => kit.Content({props:{skin:extensionSkin(owner,snapshot)},component:()=>null}).props.style
  const original = style()
  assert.equal(typeof owner.menu,'function')
  assert.equal(owner.menu(snapshot()).length,1)
  assert.equal(menuBranch(owner.menu(snapshot()),()=>{}).length,1)
  const [page] = menu()
  assert.equal(page.label,'卡片底色')
  assert.equal(page.items[0].checked,true)
  await page.items[1].run()
  assert.equal(menu()[0].items[1].checked,true)
  assert.match(style()['--c2-panel'],/#3988ed/)
  assert.equal(style()['--c2-ink'],original['--c2-ink'])
  assert.deepEqual(JSON.parse(snapshot().params.settings),{sessionId:'demo',cardTone:'ocean'})
  assert.equal(snapshot().params.prompt,'hello')
  assert.equal(history.length,1)
  await menu()[0].items[0].run()
  assert.deepEqual(style(),original)
  scope.graphRef.current = history.pop()
  assert.match(style()['--c2-panel'],/#3988ed/)
  assert.deepEqual(notices,[])
})

test('owned entries append beside legacy entries and survive a broken legacy predicate', async () => {
  const {node,scope,designer,ownerMenu,notices} = fixture()
  let rows, called
  const legacy = [{when(){throw Error('broken')}},{when:n=>n===node,label:'old',run:n=>{called=n}}]
  const open = get('onNodeContextMenu',{...scope,designer,ownerMenu,rightDraggedRef:{current:false},select(){},
    extensionFeatures:{nodeMenus:legacy},extensionHelpers:()=>({}),duplicateSelection(){},definitionFor:()=>entry,
    openMenu:(_,items)=>{rows=items}})
  open({},node)
  assert.deepEqual(rows.map(item=>item.label ?? '|'),['menu.properties','menu.duplicate','menu.refresh','|','卡片底色','old','|','menu.delete'])
  await rows[5].run()
  assert.equal(called,node)
  assert.deepEqual(notices,['broken'])
  designer.current.ownerOf=()=>undefined
  open({},{...node,wire:false})
  assert.deepEqual(rows.map(item=>item.label ?? '|'),['menu.properties','menu.duplicate','menu.refresh','|','menu.mute','menu.bypass','menu.delete'])
})

test('old callbacks cannot edit a reloaded extension or a different document', async () => {
  for (const change of [f=>{f.session.current={}},f=>{f.scope.docs.active={}},f=>{f.scope.graphRef.current.nodes=[]}]) {
    const f=fixture(), item=f.menu()[0].items[1]
    change(f)
    await item.run()
    assert.equal(f.history.length,0)
    assert.equal(f.notices.length,1)
  }
})

test('normalize nested menus and remove invalid, hidden and empty rows without affecting neighboring actions', () => {
  const sep={separator:true}, item={label:'tool',glyph:'refresh',run(){},disabled:true,danger:true}
  const rows=menuBranch([sep,{...item,hidden:true},item,sep,sep,null,{label:'empty',items:[]},{label:'group',items:[item]},sep],()=>{})
  assert.equal(rows.length,3)
  assert.equal(rows[0].danger,true)
  assert.equal(rows[0].disabled,true)
  assert.equal(rows[1].separator,true)
  assert.equal(rows[2].items[0].glyph,'refresh')
  assert.equal(menuBranch(Array.from({length:80},(_,index)=>({label:'item '+index,run(){}})),()=>{}).length,64)
  assert.equal(menuBranch([{label:'top',items:[{label:'sub',items:[{label:'deep',items:[{label:'deeper',items:[{label:'last',items:[{label:'too deep',items:[{label:'hidden',run(){}}]}]}]}]}]}]}],()=>{}).length,0)
})
