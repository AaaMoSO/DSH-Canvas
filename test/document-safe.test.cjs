const assert = require('node:assert/strict')
const { client, buildFunction, grabFunction } = require('./harness.cjs')
const noop = () => {}
const data = new Map()
const scope = { STORE_KEY:'test', loadBaseline:()=>null,localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)}, loadWorkflows: noop, refreshLibrary: noop, focusGraph: noop, tr: key=>key, showNotice:noop, offlineBackendOf:()=>null,
  setSaveIssue:noop,setGraph:noop,setHistory:noop,setCurrentWorkflow:noop,setCurrentHome:noop,setRunHover:noop,setRunDetail:noop,
  setPendingSource:noop,storeBaseline:noop,clearBaseline:noop,setBaseline:noop,select:noop,setEditing:noop,setProps:noop,
  graphRef:{current:{nodes:[],links:[]}},historyRef:{current:{past:[],future:[]}},
  WILDCARD_TYPE:'*',BORDER:1,HEADER_H:30,PORT_H:20,PAD_TOP:0,PAD_BOTTOM:0,NODE_W:190,NODE_MIN_W:1,NODE_MAX_W:4096,
  presetOf:()=>null,num:(x,d)=>Number.isFinite(x)?x:d,clamp:x=>x,librariesOf:()=>new Map(),packsCache:[] }
for (const name of ['documentKey','createDocumentStore','json','widgetStoreOf','normalizeWidgetSpecs','normalizePorts','portIdFor','normalizeGraph','serializeGraph','stableJson','graphSignature','applyHistory','draftKey','checkpointDraft','readDraft']) scope[name]=buildFunction(client,name,scope)
const docs = scope.docs = scope.createDocumentStore()
const a=docs.record('local','A'), b=docs.record('local','B'), other=docs.record('mixed','A')
docs.active = a
const record = (value) => ({nodes:[{id:'n',type:'Demo',title:'Demo',widgetStore:{text:value},widgets:[value],inputs:[],outputs:[]}],links:[]})
let writes=[]
let wait
scope.writeDocument=async (home,name,graph,revision)=>{
  writes.push([home,name,scope.widgetStoreOf(graph.nodes[0]).text,revision])
  if (wait) await wait
  if (name === 'exists') throw new Error('conflict')
  return {revision:'v'+writes.length}
}
for(const name of ['updateGraph','pushHistory','undo','redo','activateDocument'])scope[name]=buildFunction(client,name,scope)
const write = (doc,...args) => buildFunction(client,'writeWorkflow',{...scope,activeDoc:doc})(...args)
;(async()=>{
  scope.activateDocument(a,record('A1')); scope.pushHistory(); scope.updateGraph(record('A2'))
  scope.activateDocument(b,record('B'));scope.undo()
  assert.equal(scope.graphRef.current.nodes[0].widgetStore.text,'B')
  scope.activateDocument(a,a.graph);scope.undo();assert.equal(a.graph.nodes[0].widgetStore.text,'A1')
  scope.redo();assert.equal(a.graph.nodes[0].widgetStore.text,'A2')
  assert.notEqual(a,other)
  scope.checkpointDraft(a,a.graph); scope.checkpointDraft(other,record('other'))
  assert.equal(scope.readDraft(a).graph.nodes[0].widgetStore.text,'A2')
  assert.equal(scope.readDraft(other).graph.nodes[0].widgetStore.text,'other')
  a.revision='v0'
  let release;wait=new Promise(resolve=>release=resolve)
  const saved=write(a,'A');scope.updateGraph(record('A3'));release();await saved
  assert.deepEqual(writes[0],['local','A','A2','v0'])
  assert.notEqual(a.saved.json,scope.graphSignature(a.graph))
  const first=write(a,'A');scope.updateGraph(record('A4'));const second=write(a,'A')
  scope.activateDocument(other,record('other'));await Promise.all([first,second])
  assert.deepEqual(writes.slice(1),[['local','A','A3','v1'],['local','A','A4','v2']])
  assert.equal(docs.active,other);assert.equal(other.graph.nodes[0].widgetStore.text,'other')
  assert.equal(await write(other,'exists',{asCopy:true}),false);assert.equal(writes.at(-1)[3],null)
  assert.equal(docs.active,other)
  const pending=docs.pending=docs.record('mixed',null);scope.activateDocument(pending,record('draft'))
  assert.equal(await write(pending,'first'),true);assert.deepEqual(writes.at(-1),['mixed','first','draft',null]);assert.equal(docs.active.home,'mixed')
  assert.equal(docs.pending,null)
  console.log('document-safe: undo/redo, scoped identity, concurrent saves, revisions and draft creation passed')
})().catch(error=>{console.error(error);process.exitCode=1})
