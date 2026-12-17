/**
 * 初始值：把控件里保存的数字原样输出，供「数字加一」的 value1 之类的入口接收。
 *
 * 值存在节点自己的控件 `value` 里，跟着工作流保存；程序只负责把它变成输出。
 */
export async function run(inputs, ctx) {
  const raw = Number(inputs.value)
  const value = Number.isFinite(raw) ? raw : 0
  ctx.log('初始值：' + value)
  return [value]
}
