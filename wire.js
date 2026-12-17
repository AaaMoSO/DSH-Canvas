// One slot per direction. Await each send/receive before issuing another of
// the same kind: a blocked writer or reader cannot grow an unbounded queue.
// Values are passed by reference within one JS environment.
function direction() {
  let slot, writer, reader
  let transfers = 0
  let yielding = false

  function admit() {
    if (!writer || slot || yielding) return
    // Promise continuations alone never let timers or worker messages run.
    if (++transfers === 256) {
      transfers = 0
      yielding = true
      const schedule = typeof setImmediate === 'function' ? setImmediate : setTimeout
      schedule(() => {
        yielding = false
        admit()
      })
      return
    }
    const { value, resolve } = writer
    writer = undefined
    if (reader) {
      reader.resolve(value)
      reader = undefined
    } else {
      slot = { value }
    }
    resolve()
  }

  return {
    send(value) {
      return new Promise((resolve, reject) => {
        if (writer) return reject(new Error('A send is already pending'))
        writer = { value, resolve, reject }
        admit()
      })
    },
    receive() {
      return new Promise((resolve, reject) => {
        if (reader) return reject(new Error('A receive is already pending'))
        if (!slot) {
          reader = { resolve, reject }
          return
        }
        resolve(slot.value)
        slot = undefined
        admit()
      })
    },
    cancel(error) {
      writer?.reject(error)
      reader?.reject(error)
      slot = writer = reader = undefined
    },
  }
}

/** Create a full-duplex channel. Closing either end cancels both directions. */
export function connect() {
  const a = direction(), b = direction()
  let closed
  function close() {
    if (closed) return
    closed = new Error('Wire closed')
    a.cancel(closed)
    b.cancel(closed)
  }
  function endpoint(outgoing, incoming) {
    return {
      send: value => closed ? Promise.reject(closed) : outgoing.send(value),
      receive: () => closed ? Promise.reject(closed) : incoming.receive(),
      close,
    }
  }
  return [endpoint(a, b), endpoint(b, a)]
}
