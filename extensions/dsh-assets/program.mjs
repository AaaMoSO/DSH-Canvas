import { run as readAssets } from './nodes/DSHAssetsImport.mjs'
import { run as saveAssets } from './nodes/DSHAssetsOutput.mjs'

const channels = ['图像', '文本', '文件']

async function DSHAssetsImport(ctx) {
  const { settings, report, ports } = ctx
  if (!channels.some(name => ports[name]?.length)) throw Error('请至少连接一个资产输出端点')
  const warnings = []
  const values = await readAssets(settings, { ...ctx, log: message => {
    if (!message.startsWith('导入 ')) warnings.push(message)
  } })
  const config = JSON.parse(settings.settings)
  await Promise.all(channels.flatMap((name, index) => (ports[name] ?? []).map(line => line.send(values[index]))))
  report({ libraryId: config.libraryId, count: values[2].length, warning: warnings[0] })
}

async function DSHAssetsOutput(ctx) {
  const { ports, settings } = ctx
  // Only the configuration comes from the document. All content must arrive on a wire.
  const inputs = { settings: settings?.settings }
  await Promise.all(channels.map(async name => {
    if (!ports[name]?.length) return
    const values = await Promise.all(ports[name].map(line => line.receive()))
    if (name === '文本') {
      if (values.some(value => typeof value !== 'string')) throw Error('文本端口需要字符串')
      inputs[name] = values.filter(Boolean).join('\n\n')
    } else if (name === '图像') {
      if (values.some(value => !Array.isArray(value?.images_b64))) throw Error('图像端口需要 images_b64 图像批次')
      inputs[name] = { images_b64: values.flatMap(value => value.images_b64) }
    } else {
      if (values.some(value => !Array.isArray(value))) throw Error('文件端口需要原件路径列表')
      inputs[name] = values.flat()
    }
  }))
  await saveAssets(inputs, ctx)
}

export const programs = { DSHAssetsImport, DSHAssetsOutput }
