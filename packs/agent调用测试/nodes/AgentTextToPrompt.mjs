export function run({ text }) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('文本转提示词需要非空正文')
  return [text]
}
