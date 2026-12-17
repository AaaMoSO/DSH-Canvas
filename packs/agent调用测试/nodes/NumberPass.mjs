/**
 * 数字透传：把输入原样输出。节点里的显示由拓展 agent-number 的视图完成——它读取这一轮运行
 * 中本节点收到的 `value`，所以等待、报错、修改都不需要在这个程序里做。
 */
export async function run(inputs, ctx) {
  const value = inputs.value
  ctx.log('透传：' + (typeof value === 'number' ? String(value) : JSON.stringify(value)))
  return [value]
}
