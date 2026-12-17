# DSH Agents · Canvas Wire 对话调用

一个可选的 Canvas Wire 内置节点：`dsh-agents/main/DSHAgentCall`。在选定的 DSH 对话里发送**一次**请求，等待它结束，只把完整最终回复正文交给下游。

内置目录 `extensions/dsh-agents/` 会被统一拓展扫描自动发现；`extension.json` 不声明额外能力，也不需要修改 `extensions.json`。真正的一次调用需要 Canvas 宿主在 Worker 中提供 `ctx.askAgent({ prompt, files?, timeoutMs? })`，并绑定节点保存的 `settings.sessionId`。节点程序自身不直接发送任何 HTTP 请求。

## 卡片

- **对话**：下拉框读取同源只读接口 `GET /conversation-api/sessions`（`credentials: 'same-origin'`，由页面的同源 Cookie 完成认证）。点右上角刷新按钮可重新读取。
- **提示词**：左侧 `提示词` 端点或行内参数输入框。键入时只改本地草稿，失焦或回车才写入节点参数 `prompt` 并参与撤销。
- **文件（可选）**：左侧 `文件` 端点。接受文件路径数组（例如 DSH Assets 的「文件」口）或每行一条路径的文本；会按出现顺序去重。
- **回复**：右侧 `回复` 端点，发送最终回复正文。
- 卡片底部始终显示「一次运行 · 仅投递一次 · 不自动重试」；所选对话在目录里标记为运行中时，卡片会提示此时运行会直接报正忙。

在节点空白处右键可使用「卡片底色」子菜单。底色属于 DSH Agents 自己的节点菜单和设置；设计台不会替其它节点包增加全局配色选项。

选中的会话 ID 写入节点的 `settings` 参数（JSON 字符串）：`{"sessionId":"..."}`。切换对话会保留该 JSON 中已有的其他键；刷新目录或所选会话不在当前列表时不会静默改写已保存的 ID。卡片不会读取、保存或发送任何凭据，也不会调用 `/conversation-api` 的写接口或读取其他页面。

## 运行语义

1. 读取 `settings.sessionId`；缺失或设置无效时直接失败，不调用 Agent。
2. 提示词端口有非空文本时优先（多条以空行连接）；否则使用参数 `prompt`。提示词为空时允许只传文件；两者都没有则不调用。
3. `ctx.askAgent({ prompt, files? })` **仅调用一次**；不传 `sessionId`，由 Worker 绑定已保存的会话。
4. 只有 `accepted === true`、返回的 `sessionId` 与所选一致、`reason === 'done'` 且正文非空时，才把 `text` 原样发送到每条已连接的 `回复` 线，并向卡片报告一个很小的回执（`sessionId / requestId / chars / preview`，不含完整长文）。
5. `reason` 为 `timeout`、`input-required` 等其他值时抛错，不向下游传递不完整正文，也不自动重试。
6. `ctx.askAgent` 抛出会话正忙（例如 `session/busy`）时，提示「目标对话正忙，本次未投递……不要重试本次请求」；每次运行仍只有一次投递尝试。其他错误统一包装为「对话调用失败」，同样不自动重试。
7. 未连接 `回复` 端点时仍会完成一次调用并在卡片显示回执摘要；要拿到正文请连接该端点。

后续是否再次运行由用户决定；本次运行不会自动重试或重复投递。取消/超时只停止等待，请先在目标对话里确认状态。

## 离线测试

从 `node-canvas/` 目录运行：

```powershell
node --test extensions/dsh-agents/test/manifest.test.mjs extensions/dsh-agents/test/program.test.mjs extensions/dsh-agents/test/view.test.mjs
```

测试用假 `ctx.askAgent`、假 `fetch` 和最小 React 运行时驱动真实视图/程序，不需要实际 GUI、profile、DSH 服务或凭据。覆盖发现与类型、单次投递与不重试、busy 提示、不完整回复拦截、文件/提示词来源、同源只读 GET、`settings.sessionId` 保存和卡片状态。

## 文件

- `extension.json`：拓展清单（`dsh-agents`），带图标。
- `pack.json`：`main` 包及唯一的 `DSHAgentCall` 节点。
- `program.mjs`：Worker 程序（只通过 `ctx.askAgent`）。
- `view.mjs`：自包含的浏览器整卡视图（`UI.StudioCard`，无外部导入）。
- `test/`：离线测试。

打包分发提示：目录自动发现不需要注册；若通过 npm 包分发，请确认 Canvas 根 `package.json` 的 `files` 收录 `extensions/dsh-agents/pack.json`（当前只显式收录了 `dsh-assets/pack.json`）。
