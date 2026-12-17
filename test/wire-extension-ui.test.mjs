import test from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import harness from './harness.cjs'
const { client, buildFunction, grabFunction } = harness
const starter = buildFunction(client, 'starterExtension', { crypto:webcrypto })('Echo test')
const files = Object.fromEntries(starter.files.map(f => [f.path, f.text]))
const mod = text => 'data:text/javascript,' + encodeURIComponent(text)

test('generated extension supplies an independent endpoint and a designer command', async () => {
  assert.equal(JSON.parse(files['extension.json']).id, starter.name)
  const pack = JSON.parse(files['pack.json'])
  const { programs } = await import(mod(files['program.mjs']))
  const sent = [], reported = []
  await programs[pack.nodes[0].type]({ports:{channel:[{receive:async()=>42,send:x=>sent.push(x)}]},report:x=>reported.push(x)})
  assert.deepEqual(sent,[42]); assert.deepEqual(reported,[42])
})

test('client publishes successful registrations together, scopes panel IDs and disposes on disable', async () => {
  const load = client.slice(client.indexOf('const loadAdapters = React.useCallback('),client.indexOf('/** The slice of the canvas'))
  const state = { notices:[] }
  const modules = {
    demo: files['client.mjs'],
    tools: `export function activate(ctx) {
      ctx.onDispose(() => ctx.notify('cleanup'))
      ctx.nodes.register({type:'Echo',extension:'someone-else',menu:[]})
      ctx.nodes.register({type:'Echo',pack:'second',skin:{body:'red'}})
      ctx.menus.register({label:'legacy menu',run(){}})
      ctx.panels.register({id:'info',render(){}})
      ctx.toolbar.register({id:'go', run(){}})
      ctx.events.on('change',()=>{})
      return () => ctx.notify('disposed')
    }`,
    legacy: `export function setup(ctx){ctx.registerPanel({id:'info',render(){}})}`,
    broken: `export function activate(ctx){ctx.onDispose(()=>ctx.notify('rollback'));ctx.commands.register({label:'bad',run(){}});throw Error('fail')}`,
  }
  const rows = Object.keys(modules).map(id=>({id,client:'./client.mjs',name:id,enabled:true}))
  const scope = {
    React:{useCallback:f=>f}, extensionSessionRef:{current:{disposers:[]}},extensionLoadVersionRef:{current:0},
    designer:{current:{snapshot:()=>({nodes:[{}]}),notify:x=>state.notices.push(x)}},
    setExtensionErrors:v=>state.errors=v,setExtensionFeatures:v=>state.features=v,setAdapters(){},setOpenPanels(){},
    fetch:async()=>({ok:true,json:async()=>({extensions:rows})}), location:{href:'http://localhost'},
    URL:class { constructor(path){this.href=mod(modules[new URL(path,'http://localhost').searchParams.get('id')])} },
    showNotice:message=>assert.fail(message),
  }
  const loadAdapters = new Function(...Object.keys(scope), ['emptyFeatures','withDeadline','disposeExtensionList'].map(n=>grabFunction(client,n)).join('\n') + '\n' + load + '\nreturn loadAdapters')(...Object.values(scope))
  await loadAdapters()
  assert.equal(state.errors.broken,'fail')
  assert.deepEqual(state.features.panels.map(p=>p.id),['tools/info','legacy/info'])
  assert.equal(state.features.commands.length,1)
  assert.deepEqual(state.features.nodeOptions.map(r => [r.extension,r.pack,r.type]),
    [['tools','main','Echo'],['tools','second','Echo']])
  assert.equal(state.features.nodeMenus[0].label,'legacy menu')
  state.features.commands[0].run()
  assert.deepEqual(state.notices,['rollback','demo · 1'])
  rows.forEach(x=>x.enabled=false)
  await loadAdapters()
  assert.deepEqual(state.notices,['rollback','demo · 1','cleanup','disposed'])
  assert.ok(Object.values(state.features).every(list=>!list.length))
})

test('missing program keeps settings, layout, port identities and connections through save and restore', () => {
  const scope={ WILDCARD_TYPE:'*', sourceIsSelfContained:()=>false, usableInlineProgram:()=>'', previewFromDef:()=>null }
  for (const name of ['valuesFor','widgetStoreOf','hydrateNode','serializeGraph','defOfNode']) scope[name]=buildFunction(client,name,{...scope})
  const type='demo/main/Echo'
  const node={id:'n',origin:'local:old-folder',type,x:100,y:75,inputs:[{id:'p',name:'line',type:'*'}], outputs:[],widgetStore:{gain:42}}
  const graph={nodes:[node],links:[{id:'e',from:['n','p'],to:['m','q']}]}
  const missing=scope.hydrateNode(node,()=>undefined)
  assert.equal(missing.missing,true)
  assert.deepEqual(scope.serializeGraph({...graph,nodes:[missing]}),scope.serializeGraph(graph))
  const def={wire:true,inputs:[{name:'line'}],outputs:[]}
  const lib=new Map([['local:demo/main',new Map([[type,{def,pack:{}}]])]])
  const restored=scope.hydrateNode(missing,n=>scope.defOfNode(n,lib))
  assert.equal(restored.missing,false)
  assert.equal(restored.inputs[0].id,'p')
  assert.deepEqual(restored.widgetStore,{gain:42})
})
