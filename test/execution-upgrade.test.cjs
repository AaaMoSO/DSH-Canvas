// Standalone executor tests. All disk work uses a private temporary root. No HTTP calls.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const example = require('../packs/流程控制/示例工作流.json')
const controls = require('../packs/流程控制/pack.json')
const flow = (type, inputs) => ({class_type: type, pack: '流程控制', inputs})
const program = (source, inputs = {}) => ({class_type: 'Demo', program: {source}, inputs})
const done = (state, id) => state.log.find(item => item.type === 'node-done' && item.node === id)?.outputs

async function waitFor(exec, id, matches = state => state.status !== 'running' && !state.cleaning) {
  for (let i = 0; i < 600; i++) {
    const state = exec.state(id)
    if (matches(state)) return state
    await delay(10)
  }
  throw Error('timeout waiting for ' + id + ': ' + JSON.stringify(exec.state(id)?.nodes))
}

// Compile the included native v4 example from its port definitions, enforcing its pack interface.
function demo() {
  const prompt = {}
  for (const node of example.graph.nodes) {
    const spec = controls.nodes.find(item => item.type === node.type)
    assert.deepEqual(node.inputs.map(p => p.name), spec.inputs.map(p => p.name))
    assert.deepEqual(node.outputs.map(p => p.name), spec.outputs.map(p => p.name))
    prompt[node.id] = {...flow(node.type, {...node.widgets}), linkInputs: []}
  }
  for (const {from, to} of example.graph.links) {
    const index = example.graph.nodes.find(n => n.id === from[0]).outputs.findIndex(p => p.id === from[1])
    const key = example.graph.nodes.find(n => n.id === to[0]).inputs.find(p => p.id === to[1]).name
    prompt[to[0]].inputs[key] = [from[0],index]
    prompt[to[0]].linkInputs.push(key)
  }
  return prompt
}

async function main() {
  const {Executor, executionOrder} = await import('../executor.js')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-upgrade-'))
  const exec = new Executor({rootDir: root})
  let isolated = false
  exec.loadConfig = async () => { exec.config = {maxParallel: 4, nodeIsolation: isolated ? 'process' : 'in-process'} }
  const run = async (prompt, options) => waitFor(exec, await exec.start(prompt, options))
  try {
    assert.throws(() => executionOrder({a: flow('NCValue',{value:['a',0]})}), /cycle/)
    assert.throws(() => executionOrder({a: {...flow('NCValue',{value:'x'}),linkInputs:['value']}}), /linkInputs/)
    const pair = await run({a:{...flow('NCValue',{value:['chapter',3]}),linkInputs:[]}})
    assert.equal(done(pair,'a')[0].kind,'array')
    const {client, buildFunction} = require('./harness.cjs')
    const graph = structuredClone(example.graph)
    const definitions = new Map(controls.nodes.map(n => [n.type, n]))
    const widgetSpecsOf = n => definitions.get(n.type).inputs.filter(p => p.widget).map((p, index) => ({...p, index}))
    for (const node of graph.nodes) node.widgets = widgetSpecsOf(node).map(p => node.widgets[p.name])
    const toPrompt = buildFunction(client, 'toPrompt', {
      tr: key => key, compatible: buildFunction(client, 'compatible', {}), widgetSpecsOf,
      definitionFor: n => ({pack:{id:'流程控制'},def:definitions.get(n.type)}),
    })
    const compiled = await run(toPrompt(graph))
    assert.equal(compiled.inputs.result.value,14)
    const first = await run(demo(), {workflow:'demo', home:'mixed', revision:7})
    assert.equal(first.status,'done', first.error)
    assert.equal(first.home,'mixed')
    assert.equal(exec.list().find(item=>item.id===first.id).home,'mixed')
    assert.equal(first.workflowRevision,7)
    assert.equal(first.nodes.loop.iteration,3)
    assert.equal(first.nodes.no.status,'skipped')
    assert.equal(first.inputs.result.value,14)
    const second = demo()
    second.compare.inputs.reference = 4
    const alternate = await run(second)
    assert.equal(alternate.nodes.yes.status,'skipped')
    assert.equal(alternate.inputs.result.value,-6)
    assert.equal(alternate.home,'local')
    assert.equal((await run({get:flow('NCGet',{name:'result'})})).status,'error')
    const branch = await run({cond:flow('NCIf',{condition:true,value:null}),
      fail:program('export function run(){throw Error("not allowed")}',{x:['cond',1]}),
      join:flow('NCMerge',{a:['cond',0],b:['fail',0]})})
    assert.equal(branch.status,'done')
    assert.equal(branch.nodes.fail.status,'skipped')
    assert.equal(done(branch,'join')[0].kind,'null')
    assert.equal((await run({merge:flow('NCMerge',{a:null,b:42})})).status,'error')
    for (const count of [0, -1, 101, 2.1]) {
      assert.equal((await run({loop:flow('NCLoop',{value:0,count,body:demo().loop.inputs.body})})).status,'error')
    }
    for (const type of ['NCLoop','NCSubflow','AgentCall','NCAdd']) {
      const body = JSON.stringify({nodes:[{id:'x',type,inputs:{value:{ref:'x'}}}],result:{ref:'x'}})
      assert.equal((await run({x:flow('NCSubflow',{value:0,body})})).status,'error')
    }
    const retry = {...program('let n=0; export function run(){ if (!n++) throw Error("try again"); return [n] }'),retry:{attempts:2,delayMs:1}}
    const retried = await run({retry})
    assert.equal(retried.nodes.retry.attempt,2)
    assert.equal(retried.status,'done')
    const fail = program('export function run(){throw Error("stop") }')
    const failed = await run({a:flow('NCValue',{value:1}),b:fail,c:flow('NCValue',{value:['b',0]})})
    assert.equal(failed.nodes.b.status,'error')
    assert.equal(failed.nodes.c.status,'skipped')
    const reviewGraph = {
      gate:{...flow('NCReview',{value:41,message:'继续计算？'}),canvasId:'review-card'},
      next:flow('NCAdd',{value:['gate',0],delta:1}),
    }
    const reviewing = s => s.nodes['review-card']?.status==='waiting_user'
    const ask = await exec.start(reviewGraph)
    const independent = await exec.start(reviewGraph)
    const approval = await waitFor(exec, ask, reviewing)
    await waitFor(exec, independent, reviewing)
    assert.equal(approval.nodes['review-card'].message,'继续计算？')
    assert.equal(approval.nodes.next.status,'pending')
    assert.equal(exec.review(ask,'wrong',true),false)
    assert.equal(exec.review(ask,'review-card','true'),false)
    assert.equal(exec.pause(ask),true)
    assert.equal(exec.pause(ask),false)
    assert.ok(exec.review(ask,'review-card',true))
    assert.equal(exec.review(ask,'review-card',true),false)
    const suspended = await waitFor(exec,ask,s=>s.nodes['review-card'].status==='done')
    assert.equal(suspended.paused,true)
    assert.equal(suspended.nodes.next.status,'pending')
    assert.ok(exec.list().find(r=>r.id===ask).paused)
    assert.ok(exec.resume(ask))
    assert.equal(exec.resume(ask),false)
    assert.equal(done(await waitFor(exec,ask),'next')[0].value,42)
    assert.ok(reviewing(exec.state(independent)))
    assert.ok(exec.review(independent,'review-card',false))
    const denied = await waitFor(exec,independent)
    assert.equal(denied.status,'error')
    assert.match(denied.error,/拒绝/)
    assert.equal(denied.nodes.next.status,'skipped')
    const stopReview = await exec.start(reviewGraph)
    await waitFor(exec,stopReview,reviewing)
    assert.ok(exec.cancel(stopReview))
    assert.equal((await waitFor(exec,stopReview)).status,'cancelled')
    assert.equal(exec.review(stopReview,'review-card',true),false)
    const stopPause = await exec.start(reviewGraph)
    assert.ok(exec.pause(stopPause))
    await waitFor(exec,stopPause,s=>s.paused && s.nodes['review-card']?.status==='pending')
    assert.ok(exec.cancel(stopPause))
    assert.equal((await waitFor(exec,stopPause)).status,'cancelled')
    assert.equal(exec.resume(stopPause),false)
    const inFlight = await exec.start({first:program('export async function run(){await new Promise(r=>setTimeout(r,100)); return [5]}'),
      second:flow('NCAdd',{value:['first',0],delta:1})})
    await waitFor(exec,inFlight,s=>s.nodes.first?.status==='running')
    assert.ok(exec.pause(inFlight))
    const between = await waitFor(exec,inFlight,s=>s.nodes.first?.status==='done')
    assert.equal(between.nodes.second.status,'pending')
    assert.ok(exec.resume(inFlight))
    assert.equal(done(await waitFor(exec,inFlight),'second')[0].value,6)
    const sideEffect = await run({a:{...fail,class_type:'AgentCall',retry:{attempts:4}}})
    assert.equal(sideEffect.nodes.a.attempt,1)
    const iteration = await run({a:{...fail,class_type:'AgentIterate',retry:{attempts:4}}})
    assert.equal(iteration.nodes.a.attempt,1)
    const held = await exec.acquire('pending-gpu',{id:'other'},new AbortController().signal)
    const queued = await exec.start({task:{...flow('NCValue',{value:5}),concurrency:'exclusive',resource:'pending-gpu'}})
    await waitFor(exec,queued,s=>s.nodes.task?.status==='waiting_resource')
    assert.ok(exec.pause(queued))
    held()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(exec.state(queued).nodes.task.status,'waiting_resource')
    assert.ok(exec.resume(queued))
    assert.equal((await waitFor(exec,queued)).status,'done')
    const text = 'long '.repeat(6000)
    const reply = await run({reply:{...program('export function run(){ return [] }',{text}),class_type:'AgentReply'}})
    assert.equal(reply.inputs.reply.text,text)
    const busy = { ...program('export async function run({ms}){ await new Promise(r=>setTimeout(r,ms)); return [1] }',{ms:35}), concurrency:'exclusive',resource:'gpu'}
    const lease = await exec.acquire('gpu',{id:'external'},new AbortController().signal)
    const blocked = await exec.start({a:busy,b:busy})
    const queue = await waitFor(exec,blocked,s=>s.active.length===2)
    assert.ok(queue.active.every(r=>r.status==='waiting_resource'))
    lease()
    assert.equal((await waitFor(exec,blocked)).status,'done')
    const one = {id:'one',abort:new AbortController()}, two={id:'two',abort:new AbortController()}
    const left = await exec.acquire('left',one), right=await exec.acquire('right',two)
    const waiter=exec.acquire('right',one)
    await assert.rejects(exec.acquire('left',two), /deadlock/)
    right(); left(); (await waiter)()
    for (isolated of [false, true]) {
      const holder = program(`export async function run(_,ctx){const release=await ctx.lockNode('session'); if (!release) throw Error('cancelled'); await new Promise(r=>setTimeout(r,150));return [ctx.home]}`)
      const id = await exec.start({a:holder,b:holder},{home:'mixed'})
      const waiting = await waitFor(exec,id,s=>s.active.some(n=>n.status==='waiting_resource') && s.active.length===2)
      assert.equal(waiting.current.status,'running')
      const result = await waitFor(exec,id)
      assert.equal(result.status,'done',result.error)
      assert.equal(done(result,'a')[0].value,'mixed')
      assert.equal(exec.nodeLocks.size,0)
      const cancelled = await exec.start({a:holder,b:holder})
      await waitFor(exec,cancelled,s=>s.active.some(n=>n.status==='waiting_resource'))
      assert.ok(exec.cancel(cancelled))
      const final = await waitFor(exec,cancelled)
      assert.equal(final.status,'cancelled')
      assert.equal(final.active.length,0)
      assert.equal(exec.nodeLocks.size,0)
      assert.equal(exec.cancel(cancelled),false)
    }
    await exec.archiveQueue
    const restored = new Executor({rootDir: root}).state(first.id)
    assert.equal(restored.home,'mixed')
    assert.equal(restored.fingerprint,first.fingerprint)
    assert.ok(restored.archived)
    assert.deepEqual(restored.inputs,{})
    console.log('execution upgrade passed: both demo branches, loops, merge, variables, array literals, retries, same-owner waiters, deadlock, process locks, cancellation, full reply and archive')
  } finally {
    exec.cancelAll()
    await exec.archiveQueue
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('nc-upgrade-')) {
      fs.rmSync(root, {recursive:true,force:true,maxRetries:5,retryDelay:50})
    }
  }
}
main().catch(error => { console.error(error); process.exitCode=1 })
