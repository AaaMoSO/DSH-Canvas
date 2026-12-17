/** 模式选择区：只认 queue 与 steer，其它值一律按 queue 处理。 */
export async function run(inputs, ctx) {
  const mode = inputs.mode === 'steer' ? 'steer' : 'queue'
  ctx.log('模式：' + mode)
  return [mode]
}
