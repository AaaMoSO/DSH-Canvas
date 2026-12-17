/**
 * 阈值比较：输入一个数字，大于节点里的「参考值」就原样往下传，否则输出空。
 *
 * 严格大于：等于参考值时也算不通过。输入为空、空串或非数字同样输出空；参考值缺失或不是
 * 数字时按 0 处理，这样节点总能给出一个确定的判断。
 */

/** 一个能参与比较的值；空、空串、非数字都算没有输入。 */
function numberOrNull(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && value.trim() === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export async function run(inputs, ctx) {
  const value = numberOrNull(inputs.value)
  if (value === null) {
    ctx.log('没有输入，输出为空')
    return [null]
  }
  const rawReference = Number(inputs.reference)
  const reference = Number.isFinite(rawReference) ? rawReference : 0
  if (value > reference) {
    ctx.log('输入 ' + value + ' 大于参考值 ' + reference + '，向下传递')
    return [value]
  }
  ctx.log('输入 ' + value + ' 不大于参考值 ' + reference + '，输出为空')
  return [null]
}
