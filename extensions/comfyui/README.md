# ComfyUI 兼容拓展

## 设置（settings.json）

```json
{
  "comfyuiUrl": "http://127.0.0.1:8188",
  "timeoutMs": 30000,
  "autostart": true,
  "comfyuiRoot": "<ComfyUI 目录，含 main.py>",
  "pythonExe": "<python.exe>",
  "comfyuiArgs": ["--listen", "127.0.0.1", "--port", "8188"],
  "startupTimeoutMs": 180000
}
```

- 切换到 ComfyUI 后端时，拓展会先 `POST /service/start`（已在跑则跳过），再同步节点形状；
- 切回「本地」时调用 `POST /service/stop`，只结束**本插件启动的**进程；
  外部或重启前的实例只断开连接，旧版 `stopExternal` 设置不再生效；
- 启动日志写在拓展目录的 `comfyui-server.log`。

## 路由

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/nodes` | object_info → 节点形状（60 秒缓存） |
| POST | `/run` | 提交 prompt，返回 promptId |
| GET | `/run/<id>` | 查询执行状态与产物 |
| POST | `/interrupt` | 传入 `promptId`，按 ID 删除排队任务或中断执行中的本次任务 |
| POST | `/service/start` `/service/stop` | 启停 ComfyUI |
| GET | `/service/status` | 是否由本插件启动、是否可达 |
| POST | `/convert` | ComfyUI Python 节点包 → pack.json |
| POST | `/workflow/write` | 原子写回 `user/default/workflows/`，新建传 `expectedRevision: null`，更新传读取时的版本 |
| GET | `/workflow/read` | 按名称读取工作流文本与版本号 |
| GET | `/workflow/list` | 列出 ComfyUI 里已有的工作流名 |

## 兼容和冲突处理

- 支持旧版数组连线与新版对象连线。画布保存原始 ID、端口、额外属性与控件信息，不能恢复的连线或端口会阻止导入或回写。
- 相同 Host 内的写操作串行执行。磁盘内容与预期版本不一致时返回 409，保留现有文件。创建和重命名目标需要文件系统支持硬链接。
- 仅取消当前 Host 提交且能在原服务队列中确认归属的任务。运行中取消需要服务端支持按 `prompt_id` 中断。Host 重启后仍能查询任务，但无法凭旧 ID 证明其归属。
