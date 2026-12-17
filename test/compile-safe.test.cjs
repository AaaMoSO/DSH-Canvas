const assert = require('node:assert/strict')
const { client, buildFunction, grabFunction } = require('./harness.cjs')
const scope = { tr: key => key, definitionFor: () => ({ def: {} }), widgetSpecsOf: node => node.specs ?? [], libraries: new Map() }
for (const fn of ['compatible', 'portIdFor', 'toPrompt']) scope[fn] = buildFunction(client, fn, scope)
const { toPrompt, portIdFor } = scope
function node(id, mode = 0) {
  return { id, type: 'demo', mode, inputs: [{ id: 'i', name: 'v', type: 'T' }], outputs: [{ id: 'o', name: 'v', type: 'T' }] }
}
const link = (a,b) => ({ from: [a,'o'], to: [b,'i'] })
const graph = { nodes: [node('a'), node('b',4), node('c'), node('d',2)], links: [link('a','b'),link('b','c')] }
const prompt = toPrompt(graph)
assert.deepEqual(Object.values(prompt).map(n => n.canvasId), ['a','c'])
assert.deepEqual(prompt[2].inputs.v,['1',0])
assert.deepEqual(prompt[2].linkInputs,['v'])
assert.deepEqual(toPrompt(graph,true)[2],{ class_type:'demo', inputs:{v:['1',0]} })
graph.nodes[1].mode = 2
assert.throws(() => toPrompt(graph),/mutedSource/)
graph.nodes[1].mode = 4
graph.links.shift()
assert.throws(() => toPrompt(graph),/bypassAmbiguous/)
assert.throws(() => toPrompt({nodes:[node('a',2)],links:[]}), /noActiveNodes/)
const outputs = [{id:portIdFor('out','same'),name:'same',type:'T'}]
outputs.push({id:portIdFor('out','same',outputs),name:'same',type:'T'})
assert.notEqual(outputs[0].id,outputs[1].id)
for (const slot of [0,1]) {
  const pair = {nodes:[{...node('a'),outputs},node('b')],links:[{from:['a',outputs[slot].id],to:['b','i']}]}
  assert.deepEqual(toPrompt(pair)[2].inputs.v,['1',slot])
}
assert.throws(() => toPrompt({ nodes:[node('one')], links:[link('missing','one')] }), /invalidLink/)
const store = new Map()
const opts = { sameServiceState:buildFunction(client,'sameServiceState',{}), tr:scope.tr, REMOTE_RUN_KEY:'run', REMOTE_RUN_MAX_AGE:21600000,REMOTE_POLL_MS:800,RUNS_POLL_MS:2500,SERVICE_POLL_MS:1500,
  localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},setInterval:()=>1,clearInterval:()=>{},setTimeout:()=>1,fetch:async()=>({ok:false}) }
const controller = buildFunction(client,'createRunController',opts)
;(async () => {
  let cancelled = null
  const backend = {id:'test', start:async()=>({id:'run1'}),cancel:async id=>{cancelled=id;throw Error('network')}, poll:async()=>({status:'running'})}
  const a = controller(); a.setBackends([backend]); await a.startRemoteRun(backend,{},'A')
  await assert.rejects(a.startRemoteRun(backend,{},'B'),/busyRemote/)
  assert.equal(cancelled,null)
  await assert.rejects(a.cancelRemoteRun(),/network/)
  assert.equal(cancelled,'run1'); assert.equal(a.snapshot().remoteRun.label,'A')
  a.stop()
  const b = controller(); b.start(); b.setBackends([backend]); assert.equal(b.snapshot().remoteRun.id,'run1'); b.stop()
  console.log('compile-safe: modes, slots, typed link identities, backend ownership and recovery passed')
})().catch(error=>{console.error(error);process.exitCode=1})
