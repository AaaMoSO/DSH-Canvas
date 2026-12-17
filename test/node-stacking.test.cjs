const assert = require('node:assert/strict')
const { client, buildFunction } = require('./harness.cjs')
const saved = new Map()
const localStorage = { getItem:key => saved.get(key) ?? null, setItem:(key,value) => saved.set(key,value) }
const nodeStack = buildFunction(client, 'nodeStack', {localStorage})
const saveStack = buildFunction(client,'saveStack',{localStorage})
const raise = buildFunction(client, 'raiseInStack', {saveStack, nodeStack})
const nodes = ['sampler','decode','upscale'].map(id=>({id,x:0,y:0,w:120,h:100,inputs:[],outputs:[{id:'out'}]}))
const doc = {key:'local/one', name:'one'}
const original = JSON.stringify(nodes)
function top(doc) {
  const scope = {drawnHeights:new Map(),graphRef:{current:{nodes}},layers:nodeStack(doc),nodeHeight:n=>n.h,viewRef:{current:{k:1}},portAnchor:()=>({x:120,y:35})}
  scope.nodeAtPoint=buildFunction(client,'nodeAtPoint',scope)
  const hit = scope.nodeAtPoint({x:100,y:35})
  assert.equal(buildFunction(client,'portAt',scope)(120,35).nodeId,hit.id)
  return hit.id
}
assert.equal(top(doc),'upscale')
assert.equal(raise(doc,nodes,new Set(['sampler'])),true)
assert.equal(top(doc),'sampler')
assert.equal(raise(doc,nodes,new Set(['sampler'])),false)
assert.equal(raise(doc,nodes,new Set()),false)
assert.equal(top(doc),'sampler')
assert.equal(top({key:doc.key,name:doc.name}),'sampler')
assert.equal(top({key:'mixed/one',name:'one'}),'upscale')
raise(doc,nodes,new Set(['decode']))
assert.equal(top(doc),'decode')
raise(doc,nodes,new Set(['sampler','upscale']))
assert.deepEqual([...doc.stack.keys()],['decode','upscale','sampler'])
assert.equal(JSON.stringify(nodes),original)
assert.equal(top(doc),'sampler')
const privateStore = { getItem(){throw Error('unavailable')},setItem(){throw Error('unavailable')} }
const memoryStack = buildFunction(client,'nodeStack',{localStorage:privateStore})
const memoryRaise = buildFunction(client,'raiseInStack',{saveStack:buildFunction(client,'saveStack',{localStorage:privateStore}),nodeStack:memoryStack})
const other={key:'temp',name:'abc'}
assert.equal(memoryRaise(other,nodes,new Set(['decode'])),true)
assert.equal(top(other),'decode')
const remote = id=>({name:'demo',key:'comfyui/demo',graph:{extra:{__dshComfy:{nodes:{[id]:{item:{id:42}}}}}}})
raise(remote('sampler'),nodes,new Set(['sampler']))
assert.equal(top(remote('decode')),'decode')
const extended = buildFunction(client,'nodeAtPoint',{layers:nodeStack(doc),graphRef:{current:{nodes}},drawnHeights:new Map([['sampler',180]]),nodeHeight:n=>n.h})
assert.equal(extended({x:25,y:165}).id,'sampler')
console.log('node-stacking: stable selection, marquee order, persistence, isolation, hit testing, fallback passed')
