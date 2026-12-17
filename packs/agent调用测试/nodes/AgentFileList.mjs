export function run({ files = [], more = [], text = '' }) {
  if (typeof text !== 'string') throw new Error('路径文本应为字符串')
  const raw = text.trim()
  const extra = raw.startsWith('[') ? JSON.parse(raw) : raw.split(/\r?\n/).filter(line => line.trim())
  const unique = new Set()
  for (const paths of [files, more, extra]) {
    if (!Array.isArray(paths)) throw new Error('请提供文件路径数组')
    for (const file of paths) {
      if (typeof file !== 'string' || !file.trim() || /[\r\n\0]/.test(file)) throw new Error('文件列表包含无效路径')
      unique.add(file.trim())
    }
  }
  return [[...unique], [...unique].join('\n')]
}
