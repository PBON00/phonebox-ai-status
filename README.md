# PhoneBox AI Status

一个 [PhoneBox](https://github.com/ersinkoc/PhoneBox) 插件，把国内 AI 编程套装的状态搬到手机副屏面板上，一眼看清额度、流量和 Agent 在干什么。当前版本 **v1.0**。

A [PhoneBox](https://github.com/ersinkoc/PhoneBox) plugin that shows your AI coding setup at a glance on the phone panel: OpenCode Go quota, two proxy subscription traffic rings, and live DeepSeek Harness (DSH) status with a tap-to-expand event stream.

## 界面分区

面板左右 1:1 分栏，全屏横屏使用效果最佳，也可缩小成条形组件。

### 左列

- **OpenCode Go 额度三行**：5 小时 / 周 / 月三档百分比大字、进度条、重置倒计时，附一个自用令牌的已用金额小字。额度接近上限时变色提醒。
- **机场双圆环**：苹果电量小组件式双圆环，左、右各一条代理订阅，圆心大数字显示剩余 GB，环下显示已用/总量与到期日。剩余低于 15% 变橙、低于 5% 变红；数据取不到时明确标记失败，不显示假数。

### 右列

- **主电脑 DSH 状态整块**：整块底色随状态变——思考紫、执行工具蓝、等授权橙色呼吸、完成绿、出错红、空闲灰。状态大字、当前具体步骤（工具描述或思考摘要）、已运行秒数、步数。
- **点击展开流水**：点状态块展开最近 20 条事件流水——思考内容、插话回复、调用了什么工具，按时间列出可滚动；再点收起。等授权时额外推送手机通知。

## 数据来源

- **额度**：OpenCode 官方 usage 接口（`GET https://opencode.ai/zen/go/v1/usage`），返回 rolling / weekly / monthly 百分比与重置时间，与官网控制台同源。接口未公开文档化，可能变更；失败时面板明确报错，不编造数字。
- **机场流量**：订阅链接响应头 `subscription-userinfo`（已用/总量/到期）。探针在本地读取订阅地址，每 10 分钟请求一次只取响应头，不下载节点、不切换线路。订阅地址含令牌，只在本地内存中使用，不打印、不写日志、不进推送内容。
- **DSH 状态**：DSH 插件订阅通知型事件（session/event、approval/asked 等），事件驱动推送加 30 秒心跳。只推工具名与描述摘要，不推命令原文与密钥；**只能看、不能批**，绝不触碰审批流程，授权仍在 DSH 里完成。

## 三个部件

| 目录 | 部件 | 说明 |
|---|---|---|
| `plugin/` | PhoneBox 面板插件 `pbon-ai-status` | 需 PhoneBox ≥ 0.11.5（插件系统） |
| `dsh-plugin/` | DSH 状态桥 `@pbon/dsh-pc-status` | 极简、零第三方依赖、只读状态 |
| `probe/` | Python 探针 `quota_probe.py` | 仅标准库，读额度与机场流量并推送到 PhoneBox |

## 安装

### 1. PhoneBox 面板插件

把 `plugin/` 文件夹打成 zip（顶层文件夹名须为 `pbon-ai-status`），在电脑端 PhoneBox「设置 › 通用 › 插件」里安装并启用，再把组件拖到手机主面板，拉到全屏或合适尺寸。

### 2. DSH 状态插件

在 DSH 桌面版插件管理器里填 `dsh-plugin/` 文件夹的本地路径安装，启用后重启 DSH。默认推送到本机 PhoneBox `http://127.0.0.1:8765`，无需改配置；配置项见 `dsh-plugin/cordis.patch.yml`。

### 3. 探针（额度与机场）

探针跑在一台常开机器上（如 NAS），Python 3 即可：

```bash
cp probe/config.example.json probe/config.json
# 编辑 config.json：填 New API 数据库路径、PhoneBox 局域网地址与 webhook 密钥
python3 probe/quota_probe.py --config probe/config.json --dry-run   # 先看数据对不对
python3 probe/quota_probe.py --config probe/config.json             # 常驻运行
```

PhoneBox 需开启局域网连接（HTTPS 8766）并生成 webhook 密钥。探针每 60 秒推额度、每 10 分钟推机场流量。

## 配置说明

`probe/config.json` 主要字段（示例见 `probe/config.example.json`）：

- `db_path`：本地 New API 网关的 sqlite 数据库路径，探针从中读 OpenCode 渠道 Key 调用官方 usage 接口。Key 只随 Authorization 头发送给官方接口，不打印、不落盘到推送内容。
- `phonebox_url`：PhoneBox 局域网地址，如 `https://<host>:8766`。
- `webhook_key`：PhoneBox 的 webhook 密钥。**只存本地配置文件，不要提交到任何仓库。**
- `airports_enabled` / `airports_interval_s`：机场流量开关与间隔（默认 600 秒，避免频繁拉订阅触发风控）。
- `airports_openclash_container`：若订阅地址存在 OpenClash 容器配置里，填容器名，探针经 `docker exec` 只读 UCI 订阅段；也可以用 `airports_subscriptions` 手动填订阅地址（同样只存本地）。

所有密钥、令牌、订阅地址都只存在你自己的机器上，本仓库不含任何真实凭据。

## 版本

- **v1.0**（2026-12-17）：首版定版。左列额度三行加机场双圆环，右列 DSH 状态整块变色、具体步骤、秒数步数、点击展开流水，等授权通知。

## 致谢

- [PhoneBox](https://github.com/ersinkoc/PhoneBox) by ersinkoc——插件宿主，面板与推送 API 都来自它。
- DeepSeek Harness（DSH）——状态事件来源。

## License

MIT
