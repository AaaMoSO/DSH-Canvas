# DSH Canvas 1.8 · 双向连接与统一拓展

从侧栏打开 Canvas。节点库里可直接混用各个已启用的节点包，来源只用于识别和搜索。工作流库统一管理连接图。右上角拼图菜单中的齿轮打开设置。在「拓展管理」里新建或导入拓展，选择左侧的拓展名称可配置参数、启停或导出。

- [拓展创作与接口](EXTENSIONS.md) 介绍创建、链接、分享、停用及开发接口。
- [连接和节点视图](WIRE.md) 介绍节点程序、端点、React 卡片与工作流格式。

以下内容仅用于查阅旧版实现，当前设计台不加载旧版 Mixed 和 ComfyUI 映射入口。

## DSH Canvas 1.5.0 使用说明

在 DSH 左侧栏打开 **DSH Canvas**，选择本地、Mixed 或 ComfyUI 工作流库。新建或导入工作流后，先命名保存，再点击工具栏的 **运行**。首次运行也可以直接点击运行并输入新名称。工具栏显示当前库、工作流名与未保存状态。请先核对工作流和节点来源，外部文件可能含有可执行的 JavaScript 程序。

### 界面与扩展边界

工具栏的实心按钮用于运行，执行期间切换为停止。点击未保存状态可以保存工作流，发生保存冲突时可另存为。窄窗口的工具栏支持横向滚动。右键打开菜单后，可用方向键、Home 和 End 选择命令，Enter 执行，Esc 关闭并返回画布。

内核负责工具栏、菜单、库列表、弹窗、节点外框与面板容器。扩展通过既有 API 注册内容。自绘视图在各自的扩展目录中维护，直接引用 DSH 的公开主题变量，卸载时释放自己的样式。内核和扩展均可在没有安装 DSH Assets 的情况下加载，实际读写资产时需要可用的资产库服务。

### 先试一个无需模型的例子

1. 在本地工作流库导入 [控制流示例](packs/流程控制/示例工作流.json)，命名并运行。
2. 默认结果是 14。将比较数值节点的参考值改为 4 再运行，结果为 −6。想直接看到数值，把子流程输出连到“数字透传”。未命中的分支会标记为跳过。
3. [流程控制说明](packs/流程控制/README.md) 包含变量、有限循环、互斥合并和计算子流程的连线方法。主图仍需无环。计算循环最多 100 轮，循环体只允许指定的纯计算节点。
4. 运行中可暂停调度。已经启动的计算会继续，恢复后再调度后续节点。把需要人工确认的操作接在“人工审核”节点下游，工具栏会显示本次审核提示及通过、拒绝按钮。审核状态仅保存在当前宿主进程内。

### 保存与恢复

- 每个来源按工作流名称隔离历史和保存队列。首次保存不会覆盖同名文件，旧版本写入会报冲突。遇到冲突请先另存为，再比较两个版本。
- 本地和 Mixed 保存时保留每个名字最近 30 份历史。历史位于对应工作流目录下的 .history/工作流名/。将其中的 JSON 文件导入到空白草稿并另存为新名称即可验证旧版本。ComfyUI 使用独立的版本校验和原子写入，重要工作流请保留原件。
- 浏览器按来源和名称保留未保存草稿。恢复后自动保存暂停，请核对后手动保存或另存。浏览器存储有容量上限，看到保存错误请及时导出。ComfyUI 工作流只在手动保存时写回。
- 本地和 Mixed 默认导出 Canvas 原生 v4 格式，保留来源、程序和控件。ComfyUI 使用自己的文件格式，无法无损恢复连线时拒绝写回。
- 节点右键“从节点库刷新”可以按名称保留控件值并更新端口。仅对内容匹配的 1.4.3 旧程序，本次运行临时采用修正后的 AgentCall、SaveImage 或 sd.cpp 节点。工作流原件不被批量重写。要看到新增输出，请先另存副本，再刷新对应节点并检查连线。

### Agent 与图像

- 通过 Conversation API 选择目标会话，连接“提示词存放区”和可选文件。将正文接入“回复呈现区”，或经过“文本转提示词”及模板节点送给下一位 Agent。目标会话忙碌时，queue 等待空闲，同步 steer 报错。调用失败、附件缺失或回复不完整会停止相应任务。
- “Agent 有限迭代”顺序执行 1 到 8 轮。默认 1 轮，后续模板用 {{previous}} 引用上一轮结果，支持 {{prompt}} 和 {{round}}。命中结束标记、被取消或发生错误时不再投递后续轮次。已提交的对话仍可能继续执行，请在目标会话确认。迭代节点依赖本地 Agent 节点包。
- “Agent 文件批处理”把列表中的文件逐个投递到同一会话，默认上限为 1，可显式设置到 24。超过上限时整批不会发出。失败会停止后续投递，已完成的操作不会回滚。输出按顺序排列的 JSON 正文和请求元数据。
- 运行后点击“运行详情”检查节点耗时、失败原因和运行日志。载入包含未知固化程序的工作流时，点击运行后可先检查源码。确认仅针对当次待执行内容。请只运行可信程序，该检查不提供系统权限隔离。
- 图片保存节点提供图像、首张路径及全部文件路径列表。文件列表可连接 Agent。sd.cpp 使用本机配置，停止或重载不会按进程名批量结束其他实例。ComfyUI 仅关闭当前插件持有的服务实例。详见 [ComfyUI 扩展说明](extensions/comfyui/README.md)。
- 静音节点不会执行。若下游仍依赖静音节点，先断开或取消静音。旁路需要唯一匹配的上游输入。运行状态显示等待资源、运行、重试、跳过和错误等阶段。最近 60 次运行只归档摘要，重启后无法恢复仍在执行的任务或回看全文。

## Install

The plugin is linked into a DSH profile as a local package:

```json
// ~/.dsh/profiles/<profile>/package.json
{ "dependencies": { "@local/node-canvas": "link:D:/path/to/node-canvas" } }
```

Then enable the plugin row `include:node-canvas` in that profile.

## Configure

```bash
cp config.example.json config.json
```

| Key | Meaning |
|---|---|
| `sdCppRoot` | sd.cpp checkout; the sd.cpp node pack (installed under `packs/`) reads its `bin/sd-server.exe` and `models/` |
| `sdCppPort` | port the plugin starts `sd-server` on |
| `outputDir` | folder the previews read finished images from |
| `workspaceRoot` | scratch root for per-run directories (empty = `.workspace/` beside the plugin) |
| `sdServerArgs` | extra flags for `sd-server`, e.g. `["--vae-tiling"]` |

The ComfyUI extension has its own [settings](extensions/comfyui/settings.example.json) (service
path, python, URL). Copy it to `extensions/comfyui/settings.json` when you use that backend.

## Writing a node pack

`packs/` is yours. A pack is one directory in it:

```
packs/my-pack/
  pack.json           # what the nodes are
  nodes/AddText.mjs   # what they do, one file per type
```

`pack.json` — the shape mirrors ComfyUI's `/object_info`:

```json
{
  "name": "My pack",
  "nodes": [
    {
      "type": "AddText",
      "display_name": "Add text",
      "category": "text",
      "inputs": [
        { "name": "text", "type": "STRING", "widget": true, "default": "" }
      ],
      "outputs": [{ "name": "text", "type": "STRING" }]
    }
  ]
}
```

`nodes/AddText.mjs` — the returned array is the node's outputs, in order:

```js
export async function run(inputs, ctx) {
  return [{ text: String(inputs.text ?? '').toUpperCase() }]
}
```

- an input with `"widget": true` is drawn as a control instead of a socket: `"multiline": true`
  makes it a textarea, `"options": [...]` a dropdown, and `"folder"` (with the pack's
  `"modelsRoot"`) a file picker;
- a pack may set `"outputRoot"` and a node `"preview": { "type": "image", "prefixFrom": "…" }`
  to list and show the files that node writes;
- the library re-reads `packs/` every time its menu opens, so a pack you copy in works without a
  restart;
- `config.json` may also set `maxParallel` (default 1 for compatibility; 2–16 enables parallel
  independent branches): independent branches of a workflow run together, while a node marked
  `"concurrency": "exclusive"` still runs alone — across runs and within one;
- `config.json` may set `nodeTimeoutMs`: a node that runs longer fails its run with the node and
  the budget named; 0 or absent keeps it unlimited. With a timeout, node programs run in an isolated
  child process and are actually terminated, including a synchronous infinite loop.
- `nodeIsolation` is `auto` by default: process isolation is used when `nodeTimeoutMs` is positive
  and the in-process compatibility path is used otherwise. Set `process` to always isolate, or
  `in-process` to keep direct object references at the cost of cooperative cancellation. Isolated
  process inputs and outputs must be structured-cloneable. Every run's log starts with the mode it
  used (`isolation`, `parallel`), and the Host prints the consequence once at startup.
- `nodeStartupTimeoutMs` caps isolated module loading before `run()` starts; its default is 1000 ms
  when a node timeout exists and 5000 ms when isolation is forced without one.
- a node whose program is missing still draws, and only fails when it runs.

Extensions can contribute packs too — see [extensions/README.md](extensions/README.md).

## Layout

```
client.js      canvas UI (single bundle, no JSX)
index.js       host: packs, workflows, output files, extension routes
executor.js    generic executor: graph → programs, locks, per-run workspace
node-process.js isolated program host for hard timeout/cancellation
packs/         node packs you install (not tracked: the folder is yours)
extensions/    capability packages (a ComfyUI format adapter + backend, a hover card)
workflows/     saved workflows (v4: types, values, origins, pinned programs/schemas, home)
locale/        plugin name/description shown by the harness
```

## Reference frame

The panel has exactly one coordinate system: the page rect. The canvas is an infinite plane
(`view.x`, `view.y`, `zoom`) of which the shell shows one region; nothing else stores a position.

The rules that keep it that way:

- **No measured size in state.** Anything that needs the canvas area calls `shellSize()` and uses
  the rectangle the shell has at that moment. The resize observer reports only a boolean crossing
  (too small for the overview) and keeps the overview's box in sync imperatively.
- **Derived geometry lives in CSS.** The library menu publishes `--nc-menu-top`, `-w` and `-split`
  on the page; the band under it and both drag handles are `calc()` of those, so a window resize
  never reaches JavaScript. A drag writes the variable directly and re-renders only on release.
- **Chrome that must not move cancels the transform it rides.** During the fullscreen slide the
  page translates by `pageShift`; the overview cancels it with the same value and the same
  transition, so it stays put on screen without a second reference frame.

Known limitation: the canvas is fixed in the window, so moving the window (title bar, or dragging
its left/top edge) takes the canvas with it. Making the canvas stay put on screen instead needs the
window's real screen geometry, and the renderer only sees `screenX`/`screenY`, which the host does
not report reliably while an edge is being dragged. Two attempts are recorded in git: a fixed
window-space canvas with a `clip-path` (`window-canvas-attempt`) and a dual-corner compensation
driven by `screenX`. Both were reverted; the feature waits for the host to expose trustworthy
window bounds.
- **The fullscreen sheet is measured against the viewport** when the panel is flush with the
  window's right and bottom edges (`width: 100%`, `height: calc(100vh - top)`), so dragging a
  window edge follows immediately instead of waiting for a new measurement.
- **The brand button is a window-state switch.** Its lit state is the measured distance from the
  canvas slot's left edge to the window (`< 32px` means the canvas owns the window), never the
  sheet's own state. Pressing it runs two steps in order: grow the sheet to fullscreen and then put
  the host sidebar away, or bring the sidebar back and only then shrink the sheet into the room it
  actually leaves. The second step waits for the sidebar's animation to settle, so the distance the
  sheet travels is always the one that exists at that moment.

- **Large graphs render their visible neighborhood.** Above 160 nodes the DOM keeps one viewport of
  overscan around the current view; links crossing that region remain mounted. The minimap still
  reads the whole graph.

## License

No license file yet — add one before publishing if you intend others to reuse it.
