# DSH Canvas 1.8 · 双向连接与节点视图

新建和分享拓展请参阅 [拓展创作指南](EXTENSIONS.md)。一个拓展可声明任意多个节点包，也可以仅提供设计台功能。下面的内置包继续使用 1.7 原有标识。

## 自制节点的整卡样式

新制作的节点优先采用 `frame: "custom"` 和 `UI.StudioCard`，与实时调色、色板预览和资产双节点共用标题、徽标、字号和主题色。标题使用 `props.title || props.definition.title`，左侧放 18px 线性图标，右侧放状态和必要的快捷操作。标题区自带拖动标记。

正文采用 `ws-body`，左右各 14px，行间距 6px。用 `ws-row` 放水平操作，`ws-field` 放 26px 高的表单行，`ws-button` 放操作按钮，`ws-foot` 放简短反馈。端点与现有控件对齐，避免为每个端点另起一行。只让 `ws-stage` 预览区随节点高度增长，表单行和底栏保持紧凑。检查最小尺寸、无连接、离线、空数据和长名称等状态。第三方拓展仍可自行设计界面。

## 节点界面

导入 `wire-examples/实时调色.json`，命名保存并运行。拖动 RGB 滑杆，右侧会刷新五种色阶。点击其中一格，调色器通过同一条线收到新颜色。停止后，两张卡仍可单独预览。拖动卡片标题可移动节点。

`wire-packs/studio/` 提供完整示例。通信通道、程序和界面相互独立。给 `pack.json` 中的一项节点定义选择视图即可。

| 定义 | 显示行为 |
| --- | --- |
| 省略 `view` | 保留经典参数和消息区域 |
| `"view":"standard"` | 用 2.0 标准表单显示字段 |
| `"view":true` | 使用同目录 `view.mjs` 导出的 `views[节点类型]` React 组件，保留原生标题 |
| `"view":true, "frame":"custom"` | 组件接管整张卡片，标题区用 `data-wire-drag` 标记可拖动区域 |

`view` 也可以指定 `views` 中的组件名。组件从属性中获得同一个 `React` 实例、2.0 的控件库、`UI.StudioCard`、`Port`、`definition`、`title`、`nodeId`、`selected`、`running`、`connected`、`result`、`status`、`error`、`params`、`skin`、`update`、`call`、`notify` 和 `t(中文,英文)`。`skin` 是节点所属拓展在 `ctx.nodes.register({ type, pack?, skin })` 声明的外观；没有声明时为 `null`。每个端点在已有控件行旁放一个 `Port`，其 `id` 为端点名，`side` 取 `left` 或 `right`。画布会测量该行位置并绘制可拖线的圆点。视图模块由设计台加载，使用可直接在浏览器运行的 JavaScript。仅安装可信节点包。

## 节点外观与包菜单

设计台不提供全局节点颜色。包所属的 `client.mjs` 可以针对自己的节点声明可选外观和右键菜单：

```js
ctx.nodes.register({
  type: 'MyNode',        // pack.json 中的本地 type
  pack: 'main',          // 可选；默认为 main
  skin({ params }) {
    return params.alert
      ? { body: 'color-mix(in srgb, #d44 20%, var(--dsw-alias-bg-layer-1))' }
      : null
  },
  menu({ params, t }) {
    return [{ label: t('设置', 'Settings'), items: [
      { label: t('启用警示色', 'Enable warning tint'), checked: !!params.alert,
        run: ({ params, update }) => update({ alert: !params.alert }) },
    ] }]
  },
})
```

`skin` 可返回 `body`、`header`、`border`、`text`、`muted`、`input` 和 `soft` 等 CSS 颜色字段；设计台验证 CSS 颜色后，将它们用于所属节点和视图。每个节点类型由拓展和节点包身份精确匹配。`menu` 在原生节点菜单后追加，可包含分隔线、禁用项、危险项、选中态和最多六层子菜单。条目的 `run(context)` 获得参数、连接和运行状态，可调用 `context.update(patch)` 修改该节点的 widget 参数、`context.call(action, payload)` 调用当前运行实例的 `onAction` 处理器，或用 `context.notify(message)` 显示结果。对话运行中才可以调用 `onAction`。已有 `ctx.menus.register()` 全局菜单继续保留。

```js
export const views = {
  MySink({ React, Port, result }) {
    const h = React.createElement
    return h('section', {style:{padding:12}},
      h(Port, {id:'消息', label:'消息'}),
      h('output', null, result?.value ?? '等待消息'))
  }
}
```

`update(patch)` 写入已声明的参数并参与撤销。`call(action,payload)` 将一次操作交给本次运行的当前实例，由程序用 `onAction(async (action,payload) => ...)` 注册处理函数。两者可独立使用。`report(object)` 向视图提供抽样后的结构化 `result`。运行中的界面操作最多并发 32 个，单次 JSON 参数和返回值各限 64 KiB，等待时限 10 秒。超时不代表程序已经撤销该操作。

`wire-kit.mjs` 已包含 2.0 的控件和样式，使用插件无需另装 2.0。开发时可在相邻的 `dsh-canvas` 源码与构建依赖可用时运行 `node build-wire-kit.mjs` 重新生成组件库。

## 基础示例

在本地工作流中新建一张图，打开节点库的「双向连接」。试用时每组单独建图。第一次运行先命名保存。

- 在「发送并等待回复」和「回复一次」之间连接两个「通道」。运行一次，双方显示各自收到的消息。
- 把「持续计数」接到「持续观察」，观察数字刷新。按停止结束。
- 把「转发与反馈」的「转发」连回自己的「接收」，填写初始消息，运行后可见计数增长。留空时它只等待。闭环需要自己提供第一条消息。

左右列只控制绘制，每条线双向可用。右键端口可断开连接。每次启动采用一个已保存的版本，运行中的编辑在下次启动生效。关闭面板不会自动停止后台网络。最新值是抽样显示，最多 1024 个字符。

## 自定义程序

在 `wire-packs/` 下建自己的文件夹，参考 `basic/`。本地安装的代码具有 Node 权限，请只放入可信程序。文档中不保存程序源码。Worker 提供独立的事件循环，不提供安全沙箱。

`pack.json` 声明端点和参数。`type` 在所有包中唯一，`name` 在所属节点内唯一。`side` 仅决定摆放。参数采用设计台已有控件，字段与端点分离。

```json
{"name":"示例","nodes":[{"type":"MySink","title":"收一条","ports":[{"name":"消息"}]}]}
```

`program.mjs` 导出对应的程序。打开节点库重新加载定义，运行时创建新 Worker 加载程序。

```js
export const programs = {
  async MySink({ ports, report }) {
    const line = ports.消息?.[0]
    if (!line) throw new Error('请连接消息端点')
    report(await line.receive())
  }
}
```

运行环境启动每个实例一次，提供 `ports`、`settings`、`signal` 和 `report(value)`。未连接的端点没有数组，已连接端点获得独立的连接数组。程序自行决定什么时间等待、发送、启动业务或结束。所有程序结束时网络关闭，任一程序抛错会停止整张网络。手动停止先发送取消信号，500 ms 后强制终止仍未结束的 Worker。

## 独立使用

`wire.js` 的 `connect()` 返回两个端点。每个方向一个缓冲槽。请逐次 `await send(data)`，缓冲区满时等待对侧取走，发送成功表示已交付到通道。用 `await receive()` 取出一份数据。每方向最多一个挂起的发送和接收。任一端 `close()` 会取消等待并丢弃未读数据。对象按引用传递，请避免交付后继续修改。

```js
import { connect } from './wire.js'
const [a, b] = connect()
await Promise.all([a.send('A'), b.send('B')])
console.log(await a.receive(), await b.receive())
a.close()
```

`wire-runtime.js` 可在设计台外使用。`startNetwork(network, programs, {report, signal})` 接受已验证的实例和连接、按类型索引的程序 Map 和可选的状态回调与取消信号。核心通道无需依赖此运行环境。

## 文件

本地库在 `wire-workflows/`。旧库和旧草稿保留在原位置，新入口不读取旧格式。`canvas-wire` 第 1 版可省略 `layout`，运行只消费实例和连接。下面是一份可导入的最小问答图。

```json
{
  "format":"canvas-wire", "version":1,
  "instances":[{"id":"a","type":"WireAsk"},{"id":"b","type":"WireReply"}],
  "connections":[[["a","通道"],["b","通道"]]]
}
```

运行 `npm test` 检查设计台和运行环境，`npm run test:wire` 只检查连接相关测试。旧执行器仅供历史源码测试使用。ComfyUI 和传统节点包未接入本地连接模型。
