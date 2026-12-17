# Canvas 1.8 拓展创作指南

在画布右上角点击拼图，再点齿轮进入设置。「拓展管理」提供新建、导入和重新加载。输入名称并点击「新建拓展」会生成一个回声节点和一个画布右键命令。选择左侧的拓展名称可以查看源码目录、配置参数、启用、停用或导出。每个拓展设置页都有「移除拓展」按钮，停用期间也可以移除。确认后，Canvas 会注销拓展并保留源码、设置和工作流。可在「拓展管理」的「已移除的内置拓展」中恢复内置项。自行安装的拓展可重新链接原目录或导入分享包。编辑并保存源码后，回到「拓展管理」点击「重新加载」。

选择「添加拓展」可以导入分享文件、拖入目录，或者粘贴本机目录的绝对路径进行链接。链接适合持续开发。导出前请检查源码中的私有信息。分享文件只适合分发代码和支持的资源，大模型、运行环境和凭据请分开配置。拓展可以在当前页面和本机运行代码，Worker 不提供权限沙箱，请仅安装可信拓展。

## 一个拓展可以自由组合功能

纯节点工具可以直接在目录里放 `pack.json` 和 `program.mjs`。发布时建议提供 `extension.json` 并固定 `id`。只有设计台功能的拓展可以完全省略节点包。下例同时提供两个包和设计台功能。

```text
my-tools/
  extension.json
  client.mjs
  packs/
    math/
      pack.json
      program.mjs
    image/
      pack.json
      program.mjs
      view.mjs
```

```json
{
  "id": "my-tools",
  "name": "我的工具",
  "version": "1.0.0",
  "client": "./client.mjs",
  "packs": ["packs/math", "packs/image"]
}
```

`packs` 里的路径相对拓展根目录。根目录自身也可提供一个包。节点定义由 Host 从声明读取，所以运行网络无需先打开设计台。下面是一个把收到的数字加倍并从原通道发回的节点。

```json
{
  "id": "math",
  "name": "数值工具",
  "sources": ["自制", "数学"],
  "nodes": [{"type":"Double", "title":"加倍", "ports":[{"name":"消息"}]}]
}
```

```js
export const programs = {
  async Double({ ports, report }) {
    await Promise.all((ports.消息 ?? []).map(async line => {
      const n = await line.receive()
      if (typeof n !== 'number') throw new Error('需要数字')
      report(n * 2)
      await line.send(n * 2)
    }))
  }
}
```

上例的身份是 `my-tools/math/Double`。发布后请保持拓展 ID、包 ID 和节点的 `type` 稳定。显示名称、来源和目录可独立调整。`sources` 可省略，也可用 `source` 填一个来源。节点库支持按来源搜索。来源不参与运行和连线判断。现有 1.7 `wire-packs` 继续使用原类型名。

## 设计台接口 · API 2

```js
export function activate(ctx) {
  ctx.commands.register({
    label: '水平排列',
    run() {
      const { nodes } = ctx.documents.snapshot()
      let x = 40
      const positions = Object.create(null)
      for (const node of nodes) {
        positions[node.id] = { x, y: 80 }
        x += (node.w || 240) + 32
      }
      ctx.canvas.move(positions)
    }
  })
}
```

`client.mjs` 使用浏览器可直接执行的 JavaScript。入口为 `activate(ctx)`，也支持 `setup(ctx)`。在入口返回前完成注册。停用、重新加载和关闭设计台时，Canvas 会撤销注册，调用 `ctx.onDispose(fn)` 登记的回调以及入口返回的清理函数。定时器、网络连接和自行添加的事件监听器由作者在清理回调里释放。

| 接口 | 作用 |
| --- | --- |
| `ctx.id`、`ctx.name`、`ctx.apiVersion`、`ctx.React` | 拓展身份、接口版本及设计台的 React 实例 |
| `ctx.commands.register({label, run})` | 在画布空白处右键菜单加入命令，点击时收到 helpers |
| `ctx.menus.register({label, when, run})` | 全局追加节点右键项。可选 `when(node)`，执行 `run(node, helpers)`；用于与特定拓展包无关的通用操作 |
| `ctx.nodes.register({type, pack?, skin?, menu?})` | 声明本拓展拥有的单个节点类型的外观和追加右键项；默认包为 `main` |
| `ctx.toolbar.register({id, title, label, run})` | 工具栏按钮，`run(helpers)` |
| `ctx.panels.register({id, title, render})` | 拼图菜单中的面板，`render({React, helpers, close, notify})` |
| `ctx.views.register({type, render})` | 为指定完整类型注册视图。包自己的 React 卡片也可以通过 `view.mjs` 声明 |
| `ctx.registerExtensionHover({render})` | 自定义拓展悬浮信息 |
| `ctx.registerWorkflowFormat({parse})` | 解析其他 JSON 格式。`parse(value, helpers)` 返回 `canvas-wire` 文档，不匹配时返回 `null`。原生文档直接交由 Canvas 校验 |
| `ctx.documents.snapshot()`、`ctx.documents.name()` | 读取当前设计图副本和工作流名 |
| `ctx.canvas.selection()`、`ctx.canvas.move(positions)` | 读取选择键，按节点 ID 更新坐标并支持撤销 |
| `ctx.events.on('change', fn)` | 激活或设计图改变时接收快照。修改图之前请检查是否会产生循环 |
| `ctx.settings.read()` | 异步读取拓展设置，字段由清单中的 `settings` 声明 |
| `ctx.storage.get/set/remove` | 按拓展 ID 隔离的浏览器 JSON 存储 |
| `ctx.notify(message)` | 在设计台展示提示 |

现有 `registerNodeView`、`registerNodeMenu`、`registerToolbarAction`、`registerPanel` 仍可使用。原先的源和执行后端注册入口已退出。需要外部服务时，可在节点程序中自行通信，或由拓展提供 `host.mjs` 和专用路由。全局的 Wire 连接无需感知外部环境。

### 节点包外观与右键菜单

节点底色由节点所属拓展决定。通用设计台不再提供节点配色选项。`ctx.nodes.register()` 按拓展、节点包和包内类型精确归属，不会因为工作流伪造的 `origin` 或另一个拓展的同名节点而串用。

```js
export function activate(ctx) {
  ctx.nodes.register({
    type: 'DSHAgentCall',        // pack.json 中的本地 type
    pack: 'main',                // 可省略
    skin({ params, running }) {  // 可返回对象，也可返回 null/undefined 使用主题
      return params.mode === 'warning'
        ? { body: 'color-mix(in srgb, #e99a32 18%, var(--dsw-alias-bg-layer-1))' }
        : null
    },
    menu({ params, running, t }) {
      return [{
        label: t('卡片操作', 'Card actions'),
        items: [{
          label: t('重置此卡片', 'Reset this card'),
          run({ params, update, notify }) {
            update({ prompt: '' })
            notify(t('已重置', 'Reset'))
          },
        }],
      }]
    },
  })
}
```

`skin(context)` 可以返回 `body`、`header`、`border`、`text`、`muted`、`input`、`soft` 这些 CSS 颜色。值会先由浏览器 `CSS.supports('color', value)` 验证；不合法的项会忽略。它影响普通节点容器及通过 `wire-views.mjs` 的自定义 Wire 卡片。`null` 表示使用 DSH 主题默认值。端口圆点仍由端口类型决定，不受节点皮肤覆盖。

`menu(context)` 返回可选数组，`context` 提供节点当前参数副本、节点 ID、类型、标题、连接端口、运行状态和 `t(中文, 英文)`。每项包含非空 `label`，并可以有 `glyph`、`danger`、`disabled`、`checked` 或嵌套的 `items`。菜单树最多 6 层。选择动作条目后，`run(context)` 收到节点上下文和：

- `update(patch)`：更新节点声明的字段和 widget 参数，写入撤销历史。其它工作流字段不能通过它修改。
- `call(action, payload?)`：调用**当前仍在运行的此节点实例**的 `onAction()` 处理器。没有对应运行实例时会提示先运行连接图；程序没有注册处理器时显示宿主错误。
- `notify(message)`：在设计台显示提示。

包菜单紧跟原生节点操作，旧 `ctx.menus.register()` 项仍继续追加。`run` 所需的运行时操作建议通过 `call()`/`onAction()` 实现。缺少运行处理器时，点击会报错且不会替拓展直接启动后台程序。传入的菜单描述按普通文本显示；缺包或拓展停用时对应选项自然消失。此功能不更改旧工作流格式。

## 工作流与缺失节点

工作流只保存实例、参数、连线和布局。停用或移除一个拓展后，缺失节点在画布上保留，可以保存和导出。重新启用相同身份、端点兼容的包即可再次使用。运行前会检查依赖，避免因名称相同而误用别人的实现。
