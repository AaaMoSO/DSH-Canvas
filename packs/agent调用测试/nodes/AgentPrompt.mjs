/** 提示词存放区：控件里的文本原样输出。 */
export async function run(inputs, ctx) {
  const prompt = typeof inputs.prompt === 'string' ? inputs.prompt : ''
  ctx.log(prompt === '' ? '提示词是空的' : '提示词 ' + prompt.length + ' 字')
  return [prompt]
}
