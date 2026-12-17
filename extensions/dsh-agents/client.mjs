// Only the conversation card owns these tints. Keep the host's light/dark contrast.
const tones = [
  ['', '跟随主题', 'Theme'],
  ['ocean', '海蓝', 'Ocean', '#3988ed'],
  ['mint', '薄荷', 'Mint', '#19ac86'],
  ['amber', '琥珀', 'Amber', '#ed972a'],
  ['iris', '鸢紫', 'Iris', '#9766df'],
]

function settings(params) {
  try {
    const value = JSON.parse(params.settings || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* leave invalid settings intact */ }
  return null
}

export function activate(ctx) {
  ctx.nodes?.register({
    type: 'DSHAgentCall',
    skin({ params }) {
      const tone = settings(params)?.cardTone
      const color = tones.find(([id]) => id === tone)?.[3]
      if (!color) return null
      const tint = (percent, layer) => `color-mix(in srgb, ${color} ${percent}%, var(--dsw-alias-bg-${layer}))`
      return { body:tint(24,'layer-1'), input:tint(10,'base'), soft:tint(15,'layer-2') }
    },
    menu({ params, t }) {
      const config = settings(params)
      const selected = tones.find(([id]) => id === config?.cardTone)?.[0] ?? ''
      return [{
        label:t('卡片底色','Card background'), disabled:!config,
        items:tones.map(([id, zh, en]) => ({
          label:t(zh,en), checked:selected === id,
          run({ params, update }) {
            const next = settings(params)
            if (!next) throw Error(t('无法读取节点参数','Invalid node settings'))
            if (id) next.cardTone = id
            else delete next.cardTone
            update({ settings:Object.keys(next).length ? JSON.stringify(next) : '' })
          },
        })),
      }]
    },
  })
}
