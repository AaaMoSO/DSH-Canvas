export function run({ template, text, context }) {
  if (typeof template !== 'string' || !template.trim()) throw new Error('提示词模板为空')
  const values = { text, context }
  const result = template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => {
    if (!Object.hasOwn(values, name) || typeof values[name] !== 'string') {
      throw new Error(`模板未提供文本输入 {{${name}}}`)
    }
    return values[name]
  })
  if (!result.trim()) throw new Error('生成的提示词为空')
  return [result, result]
}
