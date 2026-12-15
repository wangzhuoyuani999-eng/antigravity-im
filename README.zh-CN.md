<div align="center">

<img src="assets/logo.svg" alt="Antigravity IM Logo" width="84" />

# Antigravity IM

为 **Google Antigravity** 打造的 IM 桥接插件 —— 已支持 **飞书 / Lark**、**QQ 机器人**、**钉钉**、**微信**、**企业微信**、**Slack**、**Telegram**、**Discord** 与 **WhatsApp** 长连接 / 长轮询及扫码授权收发消息。

[![License: MIT](https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-10b981?style=flat-square)](package.json)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square)](#安装与快速开始)
[![Channels](https://img.shields.io/badge/channels-9%20IM%20Platforms-0ea5e9?style=flat-square)](#飞书--lark-开放平台配置)

[English](README.md) | 简体中文

[核心特性](#核心特性) · [架构概览](#架构概览) · [飞书配置](#飞书--lark-开放平台配置) · [安装与启动](#安装与快速开始) · [斜杠命令](#斜杠命令) · [配置与存储](#配置与数据存储)

</div>

---

## 核心特性

- **多平台官方长连接 / 长轮询（无需公网 IP）**：原生支持 **飞书 / Lark**（`@larksuiteoapi/node-sdk`）、**QQ 机器人**（`@tencent-connect/qqbot-nodejs`）、**钉钉**（`dingtalk-stream`）、**微信**（腾讯 iLink `getupdates` 长轮询）、**企业微信**（`@wecom/aibot-node-sdk` 智能机器人 WebSocket）、**Slack**（Socket Mode WebSocket）、**Telegram**（Bot API `getUpdates` 长轮询）、**Discord**（Gateway v10 WebSocket）与 **WhatsApp**（`@whiskeysockets/baileys` 已关联设备），无需公网域名、内网穿透或 Webhook 回调地址。
- **扫码一键连接**：支持直接在控制面板使用手机飞书/Lark、手机 QQ（`@tencent-connect/qqbot-connector`）、手机钉钉、手机微信（`ilinkai.weixin.qq.com`）、手机企业微信（`work.weixin.qq.com`）或手机 WhatsApp（已关联的设备）扫码授权，自动保存凭证并上线。
- **支持飞书国内版与 Lark 国际版**：可在控制面板中一键切换 `feishu`（飞书）与 `lark`（Lark）平台区域。
- **私聊与群聊智能路由**：支持单聊直接对话与群聊 `@机器人` 触发（默认仅在 `@机器人` 时响应，也可关闭限制响应全群消息）。
- **可选话题（Thread）隔离**：开启飞书 Thread 模式后，按话题 `root_id` 自动隔离并绑定独立的 Antigravity 会话。
- **Open ID 白名单访问控制**：支持配置 `allowOpenIds` 白名单限制访问成员；留空则允许所有可触达机器人的用户使用。
- **实时进度卡片与 Markdown 分片**：结合 Antigravity `PostToolUse` / `Stop` 生命周期 Hook（以及 Language Server + Transcript 轮询兜底），通过飞书 Schema 2.0 互动卡片实时展示工具调用进度与最终回复，并自动对超长 Markdown 进行代码块闭合分片。
- **按聊天串行排队**：同一聊天/话题内的连续追问会自动排队依次执行，保证多轮上下文顺序不乱。
- **内置 Aux Pane 控制面板**：直接在 Antigravity 侧边栏中完成凭证填写、连通性测试、运行环境查看、会话绑定管理与事件日志排查。

---

## 架构概览

```text
飞书 / Lark / QQ / DingTalk 客户端                 ──┐
微信与企业微信客户端 (iLink / AI Bot WS)           ──┼─► 官方 WS / Stream / Gateway / 长轮询 (无需公网 IP)
Slack / Telegram / Discord / WhatsApp 客户端       ──┘
                                                   ▼
Sidecar: sidecars/feishu-bridge/main.mjs
   ├── 控制台 Web UI (9 大平台标签页、扫码绑定、实时模型列表、会话绑定、日志)
   ├── 模型目录: LanguageServerService/GetCascadeModelConfigData
   ├── 创建会话: ConversationService/CreateConversation (回退: agentapi new-conversation)
   ├── 多轮续写: agentapi send-message --as-user <conversationId> <text>
   └── 完成与进度通知:
         ├── 主通道: hooks.json (PostToolUse / Stop) -> hooks/on-event.mjs -> 127.0.0.1/hook
         └── 兜底轮询: ConversationService/GetConversation + transcript_full.jsonl
```

---

## 环境要求

- 本地已安装 **Google Antigravity**
- **Node.js `>= 22.0.0`**
- 拥有任意已支持平台（**飞书 / Lark**、**QQ**、**钉钉**、**微信**、**企业微信**、**Slack**、**Telegram**、**Discord** 或 **WhatsApp**）的账号

---

## 飞书 / Lark 开放平台配置

你可以在 Antigravity IM 控制面板中使用 **扫码一键连接（推荐）**，也可以手动前往飞书 / Lark 开放平台创建企业自建应用。

### 方式一：扫码一键连接（推荐）

1. 在 Antigravity 中打开 **Antigravity IM** 控制面板。
2. 在 **「扫码一键连接（推荐）」** 卡片中点击 **「扫码创建并连接机器人」**（可选勾选「仅允许扫码本人访问」自动加入白名单）。
3. 使用 **飞书 / Lark** 手机端扫码并确认授权。
4. 插件会自动完成个人机器人创建、凭证本地加密保存（`0600` 权限）、启用机器人并建立 WebSocket 长连接，无需手动复制 `App ID` 和 `App Secret`。

### 方式二：手动配置 App ID 与 App Secret

1. 前往 [飞书开放平台](https://open.feishu.cn/app)（或 [Lark 开放平台](https://open.larksuite.com/app)）创建 **「企业自建应用」**。
2. 在 **应用能力 → 机器人** 中开启 **机器人** 能力。
3. 在 **权限管理** 中开通以下租户权限：
   - `im:message`（获取与发送单聊、群组消息）
   - `im:message:send_as_bot`（以应用身份发消息）
   - `im:message.p2p_msg:readonly`（接收单聊消息）
   - `im:message.group_at_msg:readonly`（接收群聊中 `@机器人` 的消息）
   - *（可选）* `im:message.group_msg` — 仅当你在控制面板取消勾选「群聊仅在 @机器人 时响应」时需要申请
4. 在 **事件与回调 → 事件配置** 中：
   - 订阅方式选择 **使用长连接接收事件（WebSocket）**。
   - 添加事件：`im.message.receive_v1`（接收消息 v2.0）。
5. 发布应用版本并等待企业管理员审批通过（或使用测试企业 / 自建测试版本）。

---

## QQ 机器人配置

在 **Antigravity IM** 控制面板切换到 **「QQ 机器人」** 标签页：

- **方式一：扫码一键连接（推荐）**：点击 **「扫码连接 QQ 机器人」**（可选勾选「仅允许扫码本人访问」自动加入白名单），使用手机 QQ 扫码确认授权后，插件会自动保存 `App ID` 与 `App Secret`（`0600` 权限）、启用 QQ 通道并建立 WebSocket 长连接。
- **方式二：手动配置 App ID 与 App Secret**：填入 QQ 开放平台机器人的 `App ID` 与 `App Secret`（如机器人已开通原生 Markdown 权限可按需勾选），点击 **测试凭证** 或 **保存并重连**。

支持 QQ 单聊（`C2C`）与群聊 `@机器人` 消息，同样支持全部斜杠命令（`/help`、`/new`、`/status`、`/sessions`、`/session`、`/model`、`/reset`）。

---

## 钉钉机器人配置

在 **Antigravity IM** 控制面板切换到 **「钉钉机器人」** 标签页：

- **方式一：扫码一键连接（推荐）**：点击 **「扫码创建并连接钉钉机器人」**，使用手机钉钉扫码并确认授权后，插件会自动保存 `Client ID` 与 `Client Secret`（`0600` 权限）、启用钉钉通道并建立 Stream 长连接。
- **方式二：手动配置 Client ID 与 Client Secret**：填入钉钉开放平台自建应用的 `Client ID (AppKey)` 与 `Client Secret (AppSecret)`（需开启机器人能力并选择 Stream 模式），点击 **测试凭证** 或 **保存并重连**。

支持钉钉单聊与群聊 `@机器人` 消息，通过 `sessionWebhook` 以 Markdown 格式自动分片回复。

---

## 微信机器人配置

在 **Antigravity IM** 控制面板切换到 **「微信机器人」** 标签页：

- **扫码一键连接（推荐）**：点击 **「扫码连接微信机器人」**（可选勾选「仅允许扫码本人访问」自动将自己的用户 ID 加入白名单），使用手机微信扫描二维码并在手机端点击确认授权，插件会自动保存 `botToken`、`botId`、`userId` 与区域 `baseUrl`（`0600` 权限）、启用微信通道并开启腾讯 iLink `getupdates` 长轮询。
- **斜杠命令与多轮对话**：支持微信单聊对话、`context_token` 上下文关联、自动文本分片回复以及全部斜杠命令（`/help`、`/new`、`/status`、`/sessions`、`/session`、`/model`、`/reset`）。

---

## 企业微信智能机器人配置

在 **Antigravity IM** 控制面板切换到 **「企业微信」** 标签页：

- **方式一：扫码一键连接（推荐）**：点击 **「扫码创建并连接企业微信机器人」**，使用手机企业微信扫描二维码并确认授权后，插件会自动保存 `Bot ID` 与 `Secret`（`0600` 权限）、启用企业微信通道并通过 `@wecom/aibot-node-sdk` 建立 WebSocket 长连接。
- **方式二：手动配置 Bot ID 与 Secret**：填入企业微信智能机器人的 `Bot ID` 与 `Secret`（长连接模式），点击 **测试凭证** 或 **保存并重连**。

支持企业微信单聊（`single`）与群聊 `@机器人` 消息，在任务执行期间通过 `replyStreamNonBlocking` 实时刷新工具进度，并在完成后自动以 Markdown 分片回复。

---

## Slack 与 Telegram 接入配置

### Slack（Socket Mode）

在 **Antigravity IM** 控制面板切换到 **「Slack」** 标签页：

1. 在 Slack API 后台创建应用并开启 **Socket Mode**，生成带 `connections:write` 权限的 **App-Level Token**（`xapp-...`）。
2. 为 Bot 添加所需 Scope（`chat:write`、`im:history`、`im:read`、`app_mentions:read`，以及频道场景下的 `channels:history` / `groups:history`），安装到工作区获取 **Bot User OAuth Token**（`xoxb-...`）。
3. 在 Event Subscriptions 中订阅 `message.im` 与 `app_mention` 事件（可选 `message.channels` / `message.groups`）。
4. 在 **Slack** 标签页填入两个 Token，按需开启按讨论串（Thread）隔离会话，点击 **测试凭证** 或 **保存并重连**。执行期间支持通过 `chat.update` 实时刷新工具进度。

### Telegram（Bot API 长轮询）

在 **Antigravity IM** 控制面板切换到 **「Telegram」** 标签页：

1. 通过 `@BotFather` 创建机器人并获取 **Bot Token**。
2. 在 **Telegram** 标签页填入 **Bot Token**（如在国内环境可同时填写自建反代 `API Base URL`），点击 **测试凭证** 或 **保存并重连**。
3. 支持私聊、群组 `@机器人` / 回复机器人消息 / `/cmd@bot` 触发、`message_thread_id` 话题隔离，以及通过 `editMessageText` 实时刷新工具进度。

---

## Discord 与 WhatsApp 接入配置

### Discord（Gateway v10 WebSocket）

在 **Antigravity IM** 控制面板切换到 **「Discord」** 标签页：

1. 在 Discord Developer Portal 创建应用与机器人并获取 **Bot Token**。
2. 在 **Bot → Privileged Gateway Intents** 中开启 **MESSAGE CONTENT INTENT**。
3. 在 **Discord** 标签页填入 **Bot Token**，点击 **测试凭证** 或 **保存并重连**。支持私聊、频道 `@机器人` 触发、用户白名单，以及在任务执行期间实时编辑消息展示工具调用进度。

### WhatsApp（Baileys 已关联设备）

在 **Antigravity IM** 控制面板切换到 **「WhatsApp」** 标签页：

1. 点击 **「生成 WhatsApp 绑定二维码」**，使用手机端 **WhatsApp → 已关联的设备** 扫描页面展示的二维码。
2. 关联成功后认证状态会自动保存在 `$ANTIGRAVITY_IM_DATA_DIR/whatsapp-auth/` 目录中。
3. 建议保持默认勾选 **「仅本人 / 白名单可用」**，仅响应你在「给自己发消息（Message Yourself）」对话或 `allowNumbers` 白名单手机号发来的指令，避免误回复其他联系人或群聊。

---

## 安装与快速开始

### 方式一：通过 npm / npx 一键安装（推荐）

无需手动克隆仓库，直接通过 `npx` 安装到 Antigravity 插件目录（`~/.gemini/config/plugins/antigravity-im`）：

```sh
npx antigravity-im install
```

或者全局安装 CLI 工具后执行：

```sh
npm install -g antigravity-im
antigravity-im install

# 其他常用 CLI 命令：
antigravity-im uninstall --force
antigravity-im dev
antigravity-im fix-win-wrappers --junction C:\workspace\app\antigravity
```

### 方式二：源码克隆安装（开发调试）

#### 1. 克隆仓库并安装依赖

```sh
git clone https://github.com/wangzhuoyuani999-eng/antigravity-im.git
cd antigravity-im
npm install
```

#### 2. 安装到 Antigravity 插件目录

将本仓库链接到 `~/.gemini/config/plugins/antigravity-im`（Windows 下自动创建目录 Junction，macOS / Linux 下创建软链接）：

```sh
npm run install:plugin
```

其他安装命令选项：

```sh
# 使用文件复制模式代替符号链接
node scripts/install-plugin.mjs --copy

# 强制覆盖已存在的非链接目录
node scripts/install-plugin.mjs --force

# 卸载插件链接
npm run uninstall:plugin
```

### 3. 配置凭证并启动连接

1. 打开 **Antigravity**，在 Customizations 中确认已启用 **Antigravity IM**，并打开 **Antigravity IM** 侧边控制面板。
2. 切换到任一通道标签页（**飞书 / Lark**、**QQ 机器人**、**钉钉机器人**、**微信机器人**、**企业微信**、**Slack**、**Telegram**、**Discord** 或 **WhatsApp**），扫码授权绑定或手动填写应用凭证。
3. 若为手动配置，点击 **测试凭证** 或 **保存并重连** 即可上线。

### 4. 独立调试模式（脱离宿主运行）

可在不启动 Antigravity 宿主的情况下单独运行控制面板与 WebSocket 桥接进程：

```sh
npm run dev
# 默认监听 http://127.0.0.1:3849（可通过 PORT 环境变量修改）
```

---

## 斜杠命令

在任意已连接的通道（**飞书 / Lark**、**QQ**、**钉钉**、**微信**、**企业微信**、**Slack**、**Telegram**、**Discord** 或 **WhatsApp** 的单聊或群聊 `@机器人`）中直接发送以下命令：

| 命令 | 说明 |
| --- | --- |
| `/help` | 显示可用命令帮助及当前模型 |
| `/new [标题]` | 开启并绑定全新的 Antigravity 会话 |
| `/status` | 查看当前通道连接状态、Language Server 状态与绑定会话 |
| `/sessions` | 列出最近的 Antigravity 会话（按序号编号） |
| `/session <序号或ID>` | 切换当前聊天绑定的 Antigravity 会话 |
| `/model [序号\|模型ID\|default]` | 列出可用 Antigravity 模型或切换当前聊天模型 |
| `/reset` | 解除当前聊天与 Antigravity 会话的绑定 |

---

## 配置与数据存储

插件的所有本地配置、会话绑定和运行时密钥均保存在 `$ANTIGRAVITY_APP_DATA_DIR/antigravity-im/` 目录下（默认 `~/.gemini/antigravity/antigravity-im/`）：

- `config.json`（`0600` 权限）— `feishu`、`qq`、`dingtalk`、`wechat`、`wecom`、`slack`、`telegram`、`discord` 与 `whatsapp` 配置段（凭证、白名单、`defaultModel`、`defaultProjectId`、`turnTimeoutMs` 等）。
- `bindings.json`（`0600` 权限）— 聊天键（`feishu:...`、`qq:...`、`dingtalk:...`、`wechat:...`、`wecom:...`、`slack:...`、`telegram:...`、`discord:...`、`whatsapp:...`）与 Antigravity `conversationId` 的持久化映射。
- `whatsapp-auth/` — Baileys 多文件关联设备认证目录（WhatsApp 扫码关联后自动生成）。
- `runtime.json`（`0600` 权限）— 本地 Hook 接收服务的随机端口与 Bearer 鉴权令牌，供 `hooks/on-event.mjs` 转发事件使用。

### 支持的环境变量

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `ANTIGRAVITY_IM_DATA_DIR` | 自定义插件数据存储目录 | `~/.gemini/antigravity/antigravity-im` |
| `ANTIGRAVITY_APP_DATA_DIR` | 自定义 Antigravity 数据根目录 | `~/.gemini/antigravity` |
| `ANTIGRAVITY_GEMINI_DIR` | 覆盖 `install-plugin.mjs` 使用的 `.gemini` 目录 | `~/.gemini` |
| `PORT` | 独立调试模式 HTTP 服务端口 | `3849` |

---

## 项目结构与测试

```text
antigravity-im/
├── plugin.json                        # Antigravity 插件清单
├── hooks.json                         # PostToolUse / Stop 生命周期 Hook 配置
├── assets/logo.svg                    # 插件图标
├── bin/cli.mjs                        # npm CLI 入口（install / uninstall / dev / fix-win-wrappers）
├── hooks/on-event.mjs                 # Hook 事件转发脚本
├── scripts/
│   ├── install-plugin.mjs             # 跨平台插件安装 / 卸载脚本
│   └── fix-win-wrappers.mjs           # Windows 中文路径包装脚本与快捷方式修复工具
├── sidecars/feishu-bridge/
│   ├── sidecar.json                   # Aux Pane Sidecar 配置
│   ├── main.mjs                       # Sidecar 入口与 HTTP/API 服务
│   ├── index.html, app.js, styles.css # 多通道控制台前端界面
│   └── lib/
│       ├── agy-client.mjs             # ConversationService、模型目录与 agentapi 客户端
│       ├── commands.mjs               # 斜杠命令处理器
│       ├── config.mjs                 # 多通道配置读写与密钥脱敏
│       ├── feishu-channel.mjs         # 飞书 SDK 客户端与长连接封装
│       ├── feishu-format.mjs          # 消息解析、Markdown 分片与 Card 2.0 构建
│       ├── feishu-qr.mjs              # 飞书 / Lark 扫码一键注册管理器
│       ├── qq-channel.mjs             # QQ 机器人 SDK 客户端与 WebSocket 封装
│       ├── qq-qr.mjs                  # QQ 机器人扫码连接管理器
│       ├── dingtalk-channel.mjs       # 钉钉 Stream 客户端与 sessionWebhook 回复封装
│       ├── dingtalk-qr.mjs            # 钉钉扫码一键注册管理器
│       ├── wechat-channel.mjs         # 微信 iLink 长轮询客户端与 sendmessage 回复封装
│       ├── wechat-qr.mjs              # 微信 iLink 扫码连接管理器
│       ├── wecom-channel.mjs          # 企业微信 AI Bot WSClient 封装与流式回复处理器
│       ├── wecom-qr.mjs               # 企业微信扫码一键注册管理器
│       ├── slack-channel.mjs          # Slack Socket Mode WebSocket 与 Web API 封装
│       ├── telegram-channel.mjs       # Telegram Bot API 长轮询与 editMessageText 封装
│       ├── discord-channel.mjs        # Discord Gateway v10 WebSocket 与 REST 回复封装
│       ├── whatsapp-channel.mjs       # WhatsApp Baileys 已关联设备长连接与扫码管理器
│       ├── hook-server.mjs            # 本地鉴权 Hook 接收服务
│       ├── router.mjs                 # 多通道消息队列、任务生命周期与回复路由
│       ├── store.mjs                  # 会话绑定持久化存储
│       └── transcript.mjs             # Transcript JSONL 助手回复提取器
└── test/                              # 单元测试与端到端集成测试
```

运行测试套件：

```sh
npm test
```

---

## 当前限制与后续规划

- **消息类型**：当前支持 **文本 (`text`)** 与 **富文本 (`post`)** 消息；图片、文件、语音等附件暂未接入。
- **进度展示**：通过 `PostToolUse` 与 `Stop` 事件更新卡片进度，并非逐 Token 流式输出。
- **权限审批**：后台会话遵循本地 Antigravity 权限策略；如触发需要人工确认的交互审批，需回到桌面端处理。
- **多平台覆盖**：目前已支持 **飞书 / Lark**、**QQ 机器人**、**钉钉**、**微信**、**企业微信**、**Slack**、**Telegram**、**Discord** 与 **WhatsApp** 共九大平台。

---

## Windows 故障排查（中文/非 ASCII 用户名路径）

如果你的 Windows 用户目录包含中文或非 ASCII 字符（例如 `C:\Users\王卓圆`），Antigravity 所有依赖 Node Sidecar 的插件可能会报错：

```text
sidecar process failed: exit status 1
'ECTRON_RUN_AS_NODE' is not recognized as an internal or external command
```

这是因为 Antigravity 生成 `%APPDATA%\Antigravity\bin\agy-node.cmd` 与 `%USERPROFILE%\.gemini\antigravity\bin\agentapi.bat` 时使用了 UTF-8 编码 + LF（`\n`）换行符并写入了包含中文用户名的绝对路径，导致 Windows `cmd.exe`（如 CP936）按字节行解析错位。

运行仓库自带的修复脚本，将两个包装脚本重写为纯 ASCII（`%LOCALAPPDATA%`）+ CRLF 格式：

```sh
npm run fix:win-wrappers
```

如需彻底防止 Antigravity 每次启动或自动更新后重新覆盖生成带中文路径的脚本，可一键创建纯 ASCII 目录 Junction 并更新桌面与开始菜单快捷方式：

```sh
npm run fix:win-wrappers -- --junction C:\workspace\app\antigravity
```

完成后从更新后的快捷方式重启 Antigravity 即可恢复所有插件。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
