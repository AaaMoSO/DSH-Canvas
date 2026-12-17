/**
 * 数字加一：每次运行优先用 value1（常接初始值），没有 value1 时才用 value2；两者都没有就输出空。
 *
 * 收到有效输入后先等待 `sleep` 秒，再输出 `选中的值 + 1`。等待尊重运行取消：signal 中止时
 * 立刻结束等待，让这一轮尽快停下，而不是等满时间。
 */

/** 一个能参与计算的值；空、空串、非数字都算没有输入。 */
function numberOrNull(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && value.trim() === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export async function run(inputs, ctx) {
  const first = numberOrNull(inputs.value1)
  const second = numberOrNull(inputs.value2)
  const base = first !== null ? first : second
  if (base === null) {
    ctx.log('没有输入，输出为空')
    return [null]
  }
  ctx.log((first !== null ? '使用 value1 = ' : '使用 value2 = ') + base)
  const seconds = Number(inputs.sleep)
  const wait = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  if (wait > 0) {
    ctx.log('等待 ' + wait + ' 秒…')
    await new Promise((resolve, reject) => {
      const signal = ctx.signal
      if (signal !== null && signal !== undefined && signal.aborted === true) {
        reject(new Error('cancelled'))
        return
      }
      const timer = setTimeout(() => {
        if (signal !== null && signal !== undefined) signal.removeEventListener('abort', onAbort)
        resolve()
      }, wait * 1000)
      function onAbort() {
        clearTimeout(timer)
        reject(new Error('cancelled'))
      }
      if (signal !== null && signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  const next = base + 1
  ctx.log('输入 ' + base + ' → 输出 ' + next)
  return [next]
}
