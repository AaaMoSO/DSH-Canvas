export function run({ text, metadata, path = '' }) {
  if ((text === undefined) === (metadata === undefined)) throw new Error('请只连接 JSON 正文或元数据中的一项')
  let value = metadata
  if (text !== undefined) {
    if (typeof text !== 'string') throw new Error('请提供 JSON 字符串')
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text.trim())
    try {
      value = JSON.parse(fenced ? fenced[1] : text)
    } catch {
      throw new Error('无法解析 JSON 正文')
    }
  }
  const key = String(path).trim()
  if (key) {
    for (const part of key.split('.')) {
      if (!part || !value || typeof value !== 'object' || !Object.hasOwn(value, part)) {
        throw new Error('找不到字段 ' + key)
      }
      value = value[part]
    }
  }
  return [typeof value === 'string' ? value : JSON.stringify(value)]
}
