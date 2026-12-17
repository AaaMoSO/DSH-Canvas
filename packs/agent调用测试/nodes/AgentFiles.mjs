/**
 * 文件存放区：把多行路径整理成对话 API 要的 `files`。
 * 空行与以 # 开头的行忽略；输出就是 string[]。
 */
export async function run(inputs, ctx) {
  const raw = typeof inputs.files === 'string' ? inputs.files : ''
  const files = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && line.startsWith('#') !== true)
  if (files.length === 0) {
    ctx.log('没有文件：这一栏留空也可以投递')
  } else {
    ctx.log('文件 ' + files.length + ' 个')
  }
  return [files]
}
