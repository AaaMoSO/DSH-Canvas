import test from 'node:test'
import assert from 'node:assert/strict'
import { connect } from '../wire.js'
import { startNetwork } from '../wire-runtime.js'

test('both ends can send before either reads, including undefined', async () => {
  const [a, b] = connect()
  const payload = { sample: true }
  await Promise.all([a.send(undefined), b.send(payload)])
  assert.equal(await b.receive(), undefined)
  assert.equal(await a.receive(), payload)
  const read = b.receive()
  await a.send(null)
  assert.equal(await read, null)
  a.close()
})

test('one full direction applies bounded backpressure independently', async () => {
  const [a, b] = connect()
  await a.send(1)
  let admitted = false
  const next = a.send(2).then(() => { admitted = true })
  await assert.rejects(a.send(3), /pending/)
  await b.send('reverse')
  assert.equal(await a.receive(), 'reverse')
  assert.equal(admitted, false)
  assert.equal(await b.receive(), 1)
  await next
  assert.equal(await b.receive(), 2)
  b.close()
})

test('close cancels readers and blocked writers and prevents future I/O', async () => {
  const [a, b] = connect()
  await a.send(1)
  const write = a.send(2)
  const read = a.receive()
  await assert.rejects(a.receive(), /pending/)
  b.close()
  a.close()
  for (const op of [read, write, a.send(3), b.receive(), b.send(4), a.receive()]) {
    await assert.rejects(op, /closed/)
  }
})

const pair = {
  instances: [{ id: 'a', type: 'first' }, { id: 'b', type: 'second' }],
  connections: [[['a', 'link'], ['b', 'link']]],
}

test('fanout gives separate wires, with explicit sends and reports by instance', async () => {
  const network = {
    instances: [
      { id: 'a', type: 'source', settings: { prefix: 'msg' } },
      { id: 'b', type: 'sink' }, { id: 'c', type: 'sink' },
    ],
    connections: [
      [['a', '__proto__'], ['b', 'in']],
      [['c', 'in'], ['a', '__proto__']],
    ],
  }
  const results = new Map()
  let saved
  const programs = new Map([
    ['source', async ({ ports, settings }) => {
      assert.equal(Object.getPrototypeOf(ports), null)
      assert.equal(ports.unconnected, undefined)
      assert.equal(ports.__proto__.length, 2)
      saved = ports.__proto__[0]
      await Promise.all(ports.__proto__.map((p, i) => p.send(settings.prefix + i)))
    }],
    ['sink', async ({ ports, report }) => {
      await new Promise(resolve => setImmediate(resolve))
      report(await ports.in[0].receive())
    }],
  ])
  const done = await startNetwork(network, programs, { report: (id, value) => results.set(id, value) })
  assert.equal(done, undefined)
  assert.deepEqual(results, new Map([['b', 'msg0'], ['c', 'msg1']]))
  await assert.rejects(saved.send('after'), /closed/)
})

test('program failure aborts peers, cancels blocked I/O and preserves the original error', async () => {
  const failure = new Error('program failed')
  let peerSignal, read
  const programs = new Map([
    ['first', async ({ ports, signal }) => {
      peerSignal = signal
      read = ports.link[0].receive()
      await read
    }],
    ['second', async () => { throw failure }],
  ])
  await assert.rejects(startNetwork(pair, programs), error => error === failure)
  assert.equal(peerSignal.reason, failure)
  await assert.rejects(read, /closed/)
})

test('abort before startup and during a program ignoring its signal', async () => {
  const controller = new AbortController()
  const { signal } = controller
  let starts = 0
  const stalled = async () => {
    starts++
    await new Promise(() => {})
  }
  const programs = new Map([['first', stalled], ['second', stalled]])
  const running = startNetwork(pair, programs, { signal })
  controller.abort()
  await assert.rejects(running, error => error === signal.reason)
  assert.equal(starts, 2)
  await assert.rejects(startNetwork(pair, programs, { signal }), error => error === signal.reason)
  assert.equal(starts, 2)
})

test('a long feedback loop yields to a stop timer', { timeout: 5000 }, async () => {
  const controller = new AbortController()
  const stop = new Error('stop')
  let rounds = 0
  let timer
  const programs = new Map([
    ['first', async ({ ports: { link: [port] } }) => {
      for (;;) {
        await port.send(rounds)
        assert.equal(await port.receive(), rounds)
        if (++rounds === 10000) timer = setTimeout(() => controller.abort(stop), 0)
        if (rounds === 100000) throw new Error('timer starved')
      }
    }],
    ['second', async ({ ports: { link: [port] } }) => {
      for (;;) await port.send(await port.receive())
    }],
  ])
  try {
    await assert.rejects(startNetwork(pair, programs, { signal: controller.signal }), error => error === stop)
    assert.ok(rounds >= 10000 && rounds < 100000)
  } finally {
    clearTimeout(timer)
  }
})
