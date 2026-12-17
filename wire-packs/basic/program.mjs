import { setTimeout as delay } from 'node:timers/promises'

function connected(ports, name) {
  if (!ports[name]?.length) throw new Error(`请连接「${name}」端点`)
  return ports[name]
}
const period = settings => Math.max(10, Math.min(60000, Number(settings.间隔毫秒) || 250))

export const programs = {
  async WireAsk({ ports, settings, report }) {
    await Promise.all(connected(ports, '通道').map(async port => {
      await port.send(settings.内容 ?? '你好，Canvas')
      report('等待回复…')
      report(await port.receive())
    }))
  },
  async WireReply({ ports, settings, report }) {
    await Promise.all(connected(ports, '通道').map(async port => {
      report('等待消息…')
      const message = await port.receive()
      report(message)
      await port.send((settings.前缀 ?? '收到：') + message)
    }))
  },
  async WirePulse({ ports, settings, signal, report }) {
    const peers = connected(ports, '计数')
    for (let i = 1; ; i++) {
      await Promise.all(peers.map(port => port.send(i)))
      report(i)
      await delay(period(settings), undefined, { signal })
    }
  },
  async WireWatch({ ports, report }) {
    report('等待数据…')
    await Promise.all(connected(ports, '数据').map(async port => {
      while (true) report(await port.receive())
    }))
  },
  async WireRelay({ ports, settings, report, signal }) {
    const sources = connected(ports, '接收')
    const targets = connected(ports, '转发')
    const forward = data => Promise.all(targets.map(port => port.send(data)))
    if (settings.初始消息) await forward(settings.初始消息)
    else report('等待消息，填写初始消息可启动反馈循环')
    let count = 0
    await Promise.all(sources.map(async source => {
      while (true) {
        const data = await source.receive()
        report(`#${++count} · ${data}`)
        await delay(period(settings), undefined, { signal })
        await forward(data)
      }
    }))
  },
}
