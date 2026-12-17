/** 回复全文由执行器在 AgentReply 的视图输入中保留。 */
export async function run(inputs, ctx) {
  const text = typeof inputs.text === 'string' ? inputs.text : ''
  ctx.log(text ? '回复呈现区收到 ' + text.length + ' 字' : '（没有收到正文）')
  return []
}
