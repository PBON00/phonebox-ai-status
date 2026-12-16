# @pbon/dsh-pc-status

极简状态桥插件：只能“看”，不能“批”。它订阅 DeepSeek Harness（DSH）的通知型事件，把当前状态推送到 PhoneBox，并在“等你授权”时发一次通知。**绝不订阅、绝不触碰任何 approval/request waterfall，不修改任何审批结果。**

## 能力

- 订阅：`session/event`、`agent/status`、`approval/asked`、`approval/decided`、`ask/question`、`agent/error`（均为通知型）。
- 状态机：`idle` / `thinking` / `running` / `waiting` / `done` / `error`
  - `turn/start`、`step/start`、`assistant/chunk`（节流）→ `thinking`
  - `tool/call` → `running`（label 按工具名映射：`bash`/`shell`→正在执行命令，`edit`/`write`→正在改文件，`read`→正在读文件，其余 `正在用 <工具名>`）
  - `approval/asked`、`ask/question` → `waiting`（label 等你授权）
  - `approval/decided`、`tool/result` → 回到 `thinking`
  - `turn/end` → `done`（60 秒后自动回 `idle`）
  - `agent/error` 或带错误的 `turn/end` → `error`
- 推送：事件驱动立即推 + 每 30 秒心跳推。
  - `POST {phoneboxUrl}/api/push/{pushKey}?ttl=180`
  - JSON：`{v:1,state,label,tool,since:毫秒,at:毫秒,session:短标识,cwd:目录名}`
  - 推送失败静默；同一错误只告警一次，不刷屏。
- 等授权通知：进入 `waiting` 时额外发一次
  - `POST {phoneboxUrl}/api/notify`
  - `{title:"DSH 等你授权",text:label,level:"warn",vibrate:true}`
  - 同一次 `waiting` 只发一次。
- 脱敏：只推工具名与状态文案；不推命令原文、参数、完整路径。`cwd` 只取目录名；`session` 只取 id 前 8 位。
- 零第三方依赖：仅用 Node 内置 `http`/`https`，兼容 Node 24（最低声明 >=18）。

## 目录结构

- `package.json`：`dsh.bundle` 指向 `cordis.patch.yml`；`type: module`（ESM）。
- `index.js`：导出 `name`、`inject`、`apply(ctx, config)`。
- `cordis.patch.yml`：bundle 清单与示例配置。
- `README.md`：本文件。

## 安装

### 方式 A：CLI profile 通过目录安装

```bash
# 在插件目录的父目录执行；<profile> 换成你的 DSH profile 名
dsh plugin --profile <profile> add ./dsh-pc-status
```

安装后需确认 profile 的插件配置中出现了 `@pbon/dsh-pc-status`，并按需改 `cordis.patch.yml` 里的 `config`（或 profile 对应插件配置）。

卸载：

```bash
dsh plugin --profile <profile> remove @pbon/dsh-pc-status
```

> 注意：`dsh plugin add/remove` 的具体子命令名与行为随 DSH 版本可能变化，若本机命令不同，请以 `dsh plugin --help` 为准。

### 方式 B：桌面版 profile（插件管理器）

桌面版 profile 只能通过插件管理器的界面安装本地目录：

1. 打开 DSH 桌面版的 **插件管理器**。
2. 选择从本地目录添加，指向本插件目录（含 `package.json` 的那一层）。
3. 在管理器里启用 `@pbon/dsh-pc-status`，并按需编辑其配置。

> **未验证**：桌面版插件管理器对本地目录 bundle 的加载方式、对 `dsh.bundle`/`cordis.patch.yml` 的解析，以及是否允许可视化编辑 `config`，本插件作者未在桌面版真机验证。如管理器要求额外字段，请以实际提示为准。

卸载：在插件管理器中停用并移除 `@pbon/dsh-pc-status`；随后重启 DSH。

## 配置项

配置在 `cordis.patch.yml` 的 `plugins[].config`（或 profile 中该插件的 config）里，或用环境变量覆盖日志探针：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `phoneboxUrl` | `http://127.0.0.1:8765` | PhoneBox 基地址，可含 http/https。 |
| `pushKey` | `pbon-ai-status.dsh-pc` | 推送键，最终请求路径 `/api/push/<pushKey>?ttl=180`。 |
| `pushTtl` | `180` | 推送 TTL（秒）。 |
| `heartbeatMs` | `30000` | 心跳间隔（毫秒）。 |
| `chunkThrottleMs` | `500` | `assistant/chunk` 期间的状态推送节流（毫秒）。 |
| `doneToIdleMs` | `60000` | `done` 后自动回 `idle` 的延迟（毫秒）。 |
| `logEvents` | `false` | 事件日志探针开关，见下。 |

## 日志探针模式（真机核实事件形状用）

当 `logEvents: true` **或** 环境变量 `PBON_DSH_LOG=1` 时，插件会把收到的**事件名与载荷键名**（只写键名，绝不写值）追加写入插件目录下的 `dsh-events.log`：

```text
2025-01-01T00:00:00.000Z event=session/event type=tool/call keys=[type,sessionId,tool,args,...]
```

开启方式（任选其一）：

- 在配置里把 `logEvents` 设为 `true`。
- 启动 DSH 前设置环境变量：`export PBON_DSH_LOG=1`（Windows PowerShell：`$env:PBON_DSH_LOG="1"`）。

该日志仅用于核对 0.2.1-rc.3 的事件类型与载荷键名；不记录任何载荷值、命令、参数或路径。核实完成后请关闭。

## 卸载

- CLI profile：`dsh plugin --profile <profile> remove @pbon/dsh-pc-status`，然后重启 DSH。
- 桌面版：在插件管理器中移除 `@pbon/dsh-pc-status`，然后重启 DSH。
- 手工清理：删除安装目录中的本插件目录；`dsh-events.log` 如存在可一并删除。

## 安全边界

- 只注册通知型监听（`ctx.on(...)`），不注册任何拦截/决策型 hook。
- 不对 `approval/request` 等瀑布流做 subscribe/handle/返回；是否授权始终由 DSH 与用户决定。
- `ctx.on` 的监听在插件卸载时由 DSH（或 `ctx.effect`/`onDispose`）清理；若宿主未提供清理接口，插件内部定时器会在卸载回调中自行 `clearInterval`/`clearTimeout`。

## 兼容性与未验证项

- 事件名与载荷字段形状基于多方实证，但 DSH 0.2.1-rc.3 的细节未完全核实；因此本插件对所有读取均做多候选字段的防御式处理。字段缺失时状态机保持当前状态，不抛错。
- `dsh.bundle` 与 `cordis.patch.yml` 的具体 schema 可能随 DSH 版本变化；若加载器报字段不符，请对照该版本自带示例调整键名。
- 桌面版 profile 的安装/配置路径未验证，见“安装 · 方式 B”。
