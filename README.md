<div align="center">

<img src="assets/logo.svg" alt="Antigravity IM Logo" width="84" />

# Antigravity IM

Connect IM platforms to local **Google Antigravity** conversations — supporting **Feishu / Lark**, **QQ Bot**, **DingTalk**, **WeChat**, **WeCom**, **Slack**, **Telegram**, **Discord**, and **WhatsApp** via long connections/polling and QR-code onboarding.

[![License: MIT](https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-10b981?style=flat-square)](package.json)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square)](#installation--quick-start)
[![Channels](https://img.shields.io/badge/channels-9%20IM%20Platforms-0ea5e9?style=flat-square)](#feishu--lark-open-platform-setup)

English | [简体中文](README.zh-CN.md)

[Features](#features) · [Architecture](#architecture) · [Feishu / Lark Setup](#feishu--lark-open-platform-setup) · [Installation](#installation--quick-start) · [Slash Commands](#slash-commands) · [Configuration](#configuration--data-storage)

</div>

---

## Features

- **Multi-Channel Persistent Connections (No Public IP Needed)**: Connects directly to **Feishu / Lark** (`@larksuiteoapi/node-sdk`), **QQ Bot** (`@tencent-connect/qqbot-nodejs`), **DingTalk** (`dingtalk-stream`), **WeChat** (Tencent iLink `getupdates` long-polling), **WeCom** (`@wecom/aibot-node-sdk` AI Bot WebSocket), **Slack** (Socket Mode WebSocket), **Telegram** (Bot API `getUpdates` long-polling), **Discord** (Gateway v10 WebSocket), and **WhatsApp** (`@whiskeysockets/baileys` Linked Devices) — no public webhook URL, reverse proxy, or tunneling required.
- **QR-Code One-Click Onboarding**: Scan a QR code in the control panel with mobile Feishu/Lark, mobile QQ (`@tencent-connect/qqbot-connector`), mobile DingTalk, mobile WeChat (`ilinkai.weixin.qq.com`), mobile WeCom (`work.weixin.qq.com`), or mobile WhatsApp (Linked Devices) to connect automatically.
- **Feishu (CN) & Lark (Global)**: Switch seamlessly between `feishu` (China) and `lark` (International) domains from the sidecar panel.
- **Private Chats & Group Routing**: Supports 1:1 direct messages (`p2p`) and group chats (`@bot` mention required by default, with an option to respond to all group messages).
- **Optional Thread Isolation**: Enable Feishu Thread (`root_id`) mode to bind each discussion thread to its own Antigravity conversation.
- **Open ID Allowlist**: Restrict bot access to specific `allowOpenIds`, or leave empty to allow everyone in your workspace.
- **Live Progress & Rich Cards**: Uses Antigravity `PostToolUse` and `Stop` lifecycle hooks (with Language Server & transcript polling fallback) to update Feishu Schema 2.0 interactive cards with active tool calls, status headers, and chunked Markdown replies (preserving fenced code blocks).
- **Per-Chat Serialized Queue**: Queues concurrent follow-up prompts within the same chat/thread cleanly so multi-turn conversations stay in order.
- **Built-in Aux Pane Control Panel**: Configure credentials, test connections, inspect runtime status, manage active chat-to-conversation bindings, and view recent event logs directly inside Antigravity.

---

## Architecture

```text
Feishu / Lark / QQ / DingTalk Clients             ──┐
WeChat & WeCom Clients (iLink / AI Bot WS)        ──┼─► Official WS / Stream / Gateway / Long-Poll (no public IP)
Slack, Telegram, Discord & WhatsApp Clients       ──┘
                                                    ▼
Sidecar: sidecars/feishu-bridge/main.mjs
   ├── Aux Pane Web UI (9 channel tabs, QR onboarding, live Antigravity model catalog, bindings, logs)
   ├── Model Catalog: LanguageServerService/GetCascadeModelConfigData
   ├── New Conversation: ConversationService/CreateConversation (fallback: agentapi new-conversation)
   ├── Multi-Turn Follow-up: agentapi send-message --as-user <conversationId> <text>
   └── Completion & Progress:
         ├── Primary: hooks.json (PostToolUse / Stop) -> hooks/on-event.mjs -> 127.0.0.1/hook
         └── Fallback Polling: ConversationService/GetConversation + transcript_full.jsonl
```

---

## Prerequisites

- **Google Antigravity** installed locally
- **Node.js `>= 22.0.0`**
- An account on any supported IM platform (**Feishu / Lark**, **QQ**, **DingTalk**, **WeChat**, **WeCom**, **Slack**, **Telegram**, **Discord**, or **WhatsApp**)

---

## Feishu / Lark Open Platform Setup

You can connect using **QR-Code One-Click Setup (Recommended)** directly inside the Antigravity IM panel, or manually create an app on the Feishu/Lark Open Platform.

### Option A: QR-Code One-Click Setup (Recommended)

1. Open the **Antigravity IM** panel inside Antigravity.
2. In the **QR-Code One-Click Connect** card, click **Create & Connect Bot via QR Code** (`扫码创建并连接机器人`).
3. Scan the generated QR code with the **Feishu / Lark** mobile app and confirm authorization.
4. The plugin automatically registers your personal bot, saves `App ID` & `App Secret` locally (`0600`), enables the bot, and connects via WebSocket.

### Option B: Manual App ID & App Secret Setup

1. Go to the [Feishu Open Platform](https://open.feishu.cn/app) (or [Lark Open Platform](https://open.larksuite.com/app)) and create an **Enterprise Custom App**.
2. Under **Add Features → Bot**, enable the **Bot** capability.
3. Under **Permissions & Scopes**, enable the following tenant permissions:
   - `im:message` — Obtain & send private and group messages
   - `im:message:send_as_bot` — Send messages as the app
   - `im:message.p2p_msg:readonly` — Receive private chat messages sent to the bot
   - `im:message.group_at_msg:readonly` — Receive group chat messages mentioning `@bot`
   - *(Optional)* `im:message.group_msg` — Required only if you uncheck **"Require @mention in group chats"** in the control panel
4. Under **Events & Callbacks → Event Configuration**:
   - Choose **Receive events through persistent connection (WebSocket)** as the subscription mode.
   - Add the event: `im.message.receive_v1` (Message Received v2.0).
5. Publish a version of the app and wait for admin approval (or use a test enterprise / self-review build).

---

## QQ Bot Setup

Switch to the **QQ 机器人** tab inside the **Antigravity IM** panel:

- **Option A — QR-Code Connect (Recommended)**: Click **Connect QQ Bot via QR Code** (`扫码连接 QQ 机器人`), scan with mobile QQ, and authorize. The plugin saves `App ID` & `App Secret` locally (`0600`), enables the QQ channel, and connects to the QQ Open Platform WebSocket gateway automatically.
- **Option B — Manual App ID & App Secret**: Enter your bot's **App ID** and **App Secret** from the QQ Open Platform, optionally enable native Markdown if your bot has the permission, and click **Test Credentials** or **Save & Reconnect**.

Both private chats (`C2C`) and group `@bot` messages are supported, along with all slash commands (`/help`, `/new`, `/status`, `/sessions`, `/session`, `/model`, `/reset`).

---

## DingTalk Bot Setup

Switch to the **钉钉机器人** tab inside the **Antigravity IM** panel:

- **Option A — QR-Code Connect (Recommended)**: Click **Create & Connect DingTalk Bot via QR Code** (`扫码创建并连接钉钉机器人`), scan with mobile DingTalk, and authorize. The plugin saves `Client ID` & `Client Secret` locally (`0600`), enables the DingTalk channel, and connects to the DingTalk Stream gateway automatically.
- **Option B — Manual Client ID & Client Secret**: Enter your enterprise app's **Client ID (AppKey)** and **Client Secret (AppSecret)** (with Robot capability and Stream mode enabled in the DingTalk Open Platform), then click **Test Credentials** or **Save & Reconnect**.

Replies are delivered as Markdown via the incoming `sessionWebhook`, supporting both 1:1 chats (`p2p`) and group `@bot` mentions.

---

## WeChat Bot Setup

Switch to the **微信机器人** tab inside the **Antigravity IM** panel:

- **QR-Code Connect (Recommended)**: Click **Connect WeChat Bot via QR Code** (`扫码连接微信机器人`), scan with mobile WeChat, and tap confirm on your phone. The plugin saves your `botToken`, `botId`, `userId`, and regional `baseUrl` locally (`0600`), enables the WeChat channel, and starts Tencent iLink `getupdates` long-polling automatically.
- **Optional Self-Only Allowlist**: Check **Only allow the scanning user** (`仅允许扫码本人访问`) before generating the QR code to automatically restrict access to your own `ilink_user_id`.
- **Slash Commands & Replies**: Supports 1:1 WeChat direct messages, `context_token` correlation, chunked replies, and all slash commands (`/help`, `/new`, `/status`, `/sessions`, `/session`, `/model`, `/reset`).

---

## WeCom (Enterprise WeChat) AI Bot Setup

Switch to the **企业微信** tab inside the **Antigravity IM** panel:

- **Option A — QR-Code Connect (Recommended)**: Click **Create & Connect WeCom Bot via QR Code** (`扫码创建并连接企业微信机器人`), scan with mobile WeCom, and confirm. The plugin saves `botId` & `secret` locally (`0600`), enables the WeCom channel, and connects to `wss://openws.work.weixin.qq.com` via `@wecom/aibot-node-sdk`.
- **Option B — Manual Bot ID & Secret**: Enter your WeCom AI Bot **Bot ID** and **Secret** (long-connection mode), then click **Test Credentials** or **Save & Reconnect**.

Supports both 1:1 chats (`single`) and group `@bot` messages, with live streaming tool progress (`replyStreamNonBlocking` on `PostToolUse`) and chunked Markdown replies on `Stop`.

---

## Slack & Telegram Setup

### Slack (Socket Mode)

Switch to the **Slack** tab inside the **Antigravity IM** panel:

1. Create a Slack App and enable **Socket Mode** to generate an **App-Level Token** (`xapp-...`) with `connections:write`.
2. Add a Bot User and grant OAuth scopes (`chat:write`, `im:history`, `im:read`, `app_mentions:read`, plus `channels:history` / `groups:history` if using channels), then install the app to get your **Bot User OAuth Token** (`xoxb-...`).
3. Subscribe to Socket Mode events: `message.im`, `app_mention` (and optionally `message.channels` / `message.groups`).
4. Enter both tokens in the **Slack** tab, optionally toggle **Thread isolation**, and click **Test Credentials** or **Save & Reconnect**. Supports live progress editing via `chat.update`.

### Telegram (Bot API Long-Polling)

Switch to the **Telegram** tab inside the **Antigravity IM** panel:

1. Create a bot via `@BotFather` and copy the **Bot Token**.
2. Enter the **Bot Token** (and optional custom `API Base URL` proxy) in the **Telegram** tab and click **Test Credentials** or **Save & Reconnect**.
3. Supports 1:1 DMs, group `@bot` / reply-to-bot / `/cmd@bot` triggers, topic (`message_thread_id`) isolation, and live progress editing via `editMessageText`.

---

## Discord & WhatsApp Setup

### Discord (Gateway v10 WebSocket)

Switch to the **Discord** tab inside the **Antigravity IM** panel:

1. Create an application & bot in the Discord Developer Portal and copy the **Bot Token**.
2. Enable **MESSAGE CONTENT INTENT** under **Bot → Privileged Gateway Intents**.
3. Enter the **Bot Token** in the **Discord** tab and click **Test Credentials** or **Save & Reconnect**. Supports 1:1 DMs, guild channel `@bot` mentions, allowlists, and live progress editing via message PATCH (`editMessage`).

### WhatsApp (Baileys Linked Devices)

Switch to the **WhatsApp** tab inside the **Antigravity IM** panel:

1. Click **Generate WhatsApp QR Code** (`生成 WhatsApp 绑定二维码`) and scan it with **WhatsApp → Linked Devices** on your phone.
2. Auth state is stored locally under `$ANTIGRAVITY_IM_DATA_DIR/whatsapp-auth/`.
3. Keep **Self / allowlist only** (`仅本人 / 白名单可用`) checked (default) so only messages you send in your self-chat ("Message Yourself") or from numbers in `allowNumbers` trigger Antigravity — preventing unwanted replies to other contacts or groups.

---

## Installation & Quick Start

### Option 1: Install via npm / npx (Recommended)

Install directly into Antigravity's plugin directory (`~/.gemini/config/plugins/antigravity-im`) without cloning the repo:

```sh
npx antigravity-im install
```

Or install the CLI globally:

```sh
npm install -g antigravity-im
antigravity-im install

# Other CLI commands:
antigravity-im uninstall --force
antigravity-im dev
antigravity-im fix-win-wrappers --junction C:\workspace\app\antigravity
```

### Option 2: Install from Source (Development)

#### 1. Clone and install dependencies

```sh
git clone https://github.com/wangzhuoyuani999-eng/antigravity-im.git
cd antigravity-im
npm install
```

#### 2. Install into Antigravity's plugin directory

Link this repository to `~/.gemini/config/plugins/antigravity-im` (automatically uses a directory Junction on Windows and a symlink on macOS/Linux):

```sh
npm run install:plugin
```

Additional installer options:

```sh
# Copy files instead of symlinking
node scripts/install-plugin.mjs --copy

# Overwrite an existing non-symlink directory
node scripts/install-plugin.mjs --force

# Uninstall the plugin link
npm run uninstall:plugin
```

### 3. Configure and connect

1. Open **Antigravity**, ensure **Antigravity IM** is enabled in Customizations, and open the **Antigravity IM** side panel.
2. Switch to any of the 9 channel tabs (**Feishu / Lark**, **QQ**, **DingTalk**, **WeChat**, **WeCom**, **Slack**, **Telegram**, **Discord**, or **WhatsApp**) and scan the QR code or enter your bot credentials manually.
3. Click **Test Credentials** (`测试凭证`) or **Save & Reconnect** (`保存并重连`) if configuring manually.

### 4. Standalone development mode

Run the bridge UI and WebSocket client independently outside Antigravity for local debugging:

```sh
npm run dev
# Listens on http://127.0.0.1:3849 by default (override with PORT)
```

---

## Slash Commands

Send these commands directly in any connected channel (DM or `@bot` group chat across **Feishu / Lark**, **QQ**, **DingTalk**, **WeChat**, **WeCom**, **Slack**, **Telegram**, **Discord**, or **WhatsApp**):

| Command | Description |
| --- | --- |
| `/help` | Show available slash commands and current model |
| `/new [title]` | Create and bind a brand-new Antigravity conversation |
| `/status` | Check channel connection status, Language Server connection, and current binding |
| `/sessions` | List recent Antigravity conversations (numbered) |
| `/session <index\|id>` | Switch the current chat to an existing Antigravity conversation |
| `/model [index\|id\|default]` | List live Antigravity models or switch the model for the current chat |
| `/reset` | Unbind the current chat from its Antigravity conversation |

---

## Configuration & Data Storage

All local configuration, chat bindings, and runtime hook tokens are stored locally under `$ANTIGRAVITY_APP_DATA_DIR/antigravity-im/` (defaults to `~/.gemini/antigravity/antigravity-im/`):

- `config.json` (`0600`) — `feishu`, `qq`, `dingtalk`, `wechat`, `wecom`, `slack`, `telegram`, `discord`, and `whatsapp` settings (tokens/secrets, allowlists, `defaultModel`, `defaultProjectId`, `turnTimeoutMs`).
- `bindings.json` (`0600`) — Persistent mapping between chat keys (`feishu:...`, `qq:...`, `dingtalk:...`, `wechat:...`, `wecom:...`, `slack:...`, `telegram:...`, `discord:...`, `whatsapp:...`) and Antigravity `conversationId`.
- `whatsapp-auth/` — Baileys multi-file Linked Devices credentials directory (created after WhatsApp QR login).
- `runtime.json` (`0600`) — Ephemeral localhost hook server port and Bearer token used by `hooks/on-event.mjs`.

### Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `ANTIGRAVITY_IM_DATA_DIR` | Override plugin data directory | `~/.gemini/antigravity/antigravity-im` |
| `ANTIGRAVITY_APP_DATA_DIR` | Override Antigravity app data root | `~/.gemini/antigravity` |
| `ANTIGRAVITY_GEMINI_DIR` | Override `.gemini` root used by `install-plugin.mjs` | `~/.gemini` |
| `PORT` | Port for standalone dev HTTP server | `3849` |

---

## Project Structure & Testing

```text
antigravity-im/
├── plugin.json                        # Antigravity plugin manifest
├── hooks.json                         # PostToolUse / Stop lifecycle hook registration
├── assets/logo.svg                    # Plugin icon
├── bin/cli.mjs                        # npm CLI entrypoint (install / uninstall / dev / fix-win-wrappers)
├── hooks/on-event.mjs                 # Hook forwarder to local sidecar hook server
├── scripts/
│   ├── install-plugin.mjs             # Cross-platform plugin linker / installer
│   └── fix-win-wrappers.mjs           # Windows non-ASCII wrapper & shortcut repair script
├── sidecars/feishu-bridge/
│   ├── sidecar.json                   # Aux Pane sidecar configuration
│   ├── main.mjs                       # Sidecar entry & HTTP/API server
│   ├── index.html, app.js, styles.css # Multi-channel control panel UI
│   └── lib/
│       ├── agy-client.mjs             # ConversationService, GetCascadeModelConfigData & agentapi client
│       ├── commands.mjs               # Slash command handler
│       ├── config.mjs                 # Multi-channel config persistence & secret masking
│       ├── feishu-channel.mjs         # Feishu/Lark SDK client & WSClient wrapper
│       ├── feishu-format.mjs          # Message parser, Markdown chunker & Card 2.0 builder
│       ├── feishu-qr.mjs              # Feishu/Lark QR-code device onboarding manager
│       ├── qq-channel.mjs             # QQ Bot SDK client & WebSocket gateway wrapper
│       ├── qq-qr.mjs                  # QQ Bot QR-code onboarding manager
│       ├── dingtalk-channel.mjs       # DingTalk Stream client & sessionWebhook reply wrapper
│       ├── dingtalk-qr.mjs            # DingTalk QR-code onboarding manager
│       ├── wechat-channel.mjs         # WeChat iLink long-polling client & sendmessage wrapper
│       ├── wechat-qr.mjs              # WeChat iLink QR-code onboarding manager
│       ├── wecom-channel.mjs          # WeCom AI Bot WSClient wrapper & replyStream helper
│       ├── wecom-qr.mjs               # WeCom AI Bot QR-code onboarding manager
│       ├── slack-channel.mjs          # Slack Socket Mode WebSocket & Web API wrapper
│       ├── telegram-channel.mjs       # Telegram Bot API long-polling & editMessageText wrapper
│       ├── discord-channel.mjs        # Discord Gateway v10 WebSocket & REST message wrapper
│       ├── whatsapp-channel.mjs       # WhatsApp Baileys Linked Devices socket & QR manager
│       ├── hook-server.mjs            # Local authenticated hook receiver
│       ├── router.mjs                 # Multi-channel message queue, turn lifecycle & reply router
│       ├── store.mjs                  # Chat-to-conversation binding store
│       └── transcript.mjs             # Transcript JSONL reply extractor
└── test/                              # Unit & end-to-end integration tests
```

Run the test suite:

```sh
npm test
```

---

## Current Limitations & Roadmap

- **Message types**: Currently supports **text** (`text`) and **rich text** (`post`) messages; image, file, and audio attachments are not yet supported.
- **Progress delivery**: Updates are pushed on `PostToolUse` and `Stop` events rather than token-by-token streaming.
- **Permission prompts**: Background turns follow your local Antigravity permission policies; interactive approval prompts must be handled in the Antigravity desktop UI.
- **Supported IM channels**: **Feishu / Lark**, **QQ Bot**, **DingTalk**, **WeChat**, **WeCom**, **Slack**, **Telegram**, **Discord**, and **WhatsApp** are all supported.

---

## Windows Troubleshooting (Non-ASCII Username Path)

If your Windows user directory contains non-ASCII characters (for example `C:\Users\王卓圆`) and Antigravity plugins fail with:

```text
sidecar process failed: exit status 1
'ECTRON_RUN_AS_NODE' is not recognized as an internal or external command
```

Antigravity writes `%APPDATA%\Antigravity\bin\agy-node.cmd` and `%USERPROFILE%\.gemini\antigravity\bin\agentapi.bat` as UTF-8 with LF (`\n`) line endings containing the raw `C:\Users\<name>\...` path, which `cmd.exe` mis-parses under non-UTF-8 code pages (such as CP936).

Run the included repair script to rewrite both wrappers using pure ASCII (`%LOCALAPPDATA%`) + CRLF:

```sh
npm run fix:win-wrappers
```

To also prevent Antigravity from regenerating broken wrappers on restart or after updates, create an ASCII directory junction and update your Desktop / Start Menu shortcuts in one step:

```sh
npm run fix:win-wrappers -- --junction C:\workspace\app\antigravity
```

Then restart Antigravity from the updated shortcut.

---

## License

This project is licensed under the [MIT License](LICENSE).
