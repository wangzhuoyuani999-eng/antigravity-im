# Antigravity IM

为 **Google Antigravity** 打造的飞书（Feishu / Lark）IM 桥接插件（MVP）。通过飞书官方 WebSocket 长连接收发消息，将私聊与群聊 `@机器人` 直接映射为本地 Antigravity 会话，支持多轮追问、执行进度卡片更新以及控制面板管理。

## 架构概览

```text
飞书客户端 (私聊 / 群聊 @机器人)
   │  WebSocket 长连接 (无需公网 IP)
   ▼
Sidecar: sidecars/feishu-bridge/main.mjs
   ├── 控制台 Web UI (Aux Pane: 配置 App ID/Secret、白名单、绑定列表、日志)
   ├── 创建会话: ConversationService/CreateConversation (fallback: agentapi new-conversation)
   ├── 多轮续写: agentapi send-message --as-user <conversationId> <text>
   └── 接收完成与进度:
         ├── 主通道: hooks.json (PostToolUse / Stop) -> hooks/on-event.mjs -> 127.0.0.1/hook
         └── 兜底轮询: ConversationService/GetConversation + transcript_full.jsonl
```

## 飞书开放平台配置（MVP 前置）

1. 前往 [飞书开放平台](https://open.feishu.cn/app) 创建「企业自建应用」。
2. 在 **应用能力 → 机器人** 中开启机器人能力。
3. 在 **权限管理** 中开通以下租户权限：
   - `im:message`（获取与发送单聊、群组消息）
   - `im:message:send_as_bot`（以应用身份发消息）
   - `im:message.p2p_msg:readonly`（接收单聊消息）
   - `im:message.group_at_msg:readonly`（接收群聊中 `@机器人` 的消息）
   - 如需在群聊中不 `@机器人` 也响应，可额外申请 `im:message.group_msg` 并在控制台取消勾选「群聊仅在 @机器人 时响应」。
4. 在 **事件与回调 → 事件配置** 中：
   - 订阅方式选择 **使用长连接接收事件（WebSocket）**
   - 添加事件：`im.message.receive_v1`（接收消息 v2.0）
5. 发布应用版本并等待企业管理员审批通过（或使用测试企业/自建测试版本）。

## 安装与启动

### 1. 安装依赖

```sh
npm install
```

### 2. 安装到 Antigravity 插件目录

将本仓库链接到 `~/.gemini/config/plugins/antigravity-im`（Windows 下自动使用 Junction，macOS/Linux 使用软链接）：

```sh
npm run install:plugin
```

> 如需卸载链接：`npm run uninstall:plugin`

安装后在 Antigravity 中启用 **Antigravity IM** 插件并打开其 Aux Pane 面板，填入飞书 `App ID` 与 `App Secret`，点击 **测试凭证** 或 **保存并重连** 即可。

### 3. 独立调试模式（脱离宿主运行 UI 与长连接）

```sh
npm run dev
# 默认监听 http://127.0.0.1:3849
```

## 支持的斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/help` | 显示命令帮助 |
| `/new [标题]` | 开启并绑定全新的 Antigravity 会话 |
| `/status` | 查看飞书连接、Language Server 状态与当前绑定会话 |
| `/sessions` | 列出最近 Antigravity 会话（按序号） |
| `/session <序号或ID>` | 切换当前飞书聊天绑定的会话 |
| `/model [模型名]` | 查看或切换当前聊天的模型（如 `flash`、`pro`、`flash_lite`） |
| `/reset` | 解除当前聊天与会话的绑定 |

## 运行测试

```sh
npm test
```

## 当前 MVP 限制与说明

- 消息类型目前支持 **文本 (`text`)** 与 **富文本 (`post`)**，图片/文件上传与语音暂未接入。
- 回复通过工具调用阶段刷新（`PostToolUse`）+ 结束更新（`Stop`）呈现，非逐 Token 流式输出。
- 后台会话受 Antigravity 本地权限策略约束，建议在已配置好权限的工作区中使用；如需交互审批，请回到桌面端处理。
- 配置文件与会话绑定保存在 `$ANTIGRAVITY_APP_DATA_DIR/antigravity-im/`（默认 `~/.gemini/antigravity/antigravity-im/`），密钥仅保存在本地 `0600` 权限文件中。
