import { randomUUID } from 'node:crypto';
import { handleCommand } from './commands.mjs';
import { buildStatusCard, chunkMarkdown, extractMessageText } from './feishu-format.mjs';
import { makeChatKey } from './store.mjs';
import {
  extractLatestAssistantReply,
  readLatestStepIndex,
  resolveTranscriptPaths,
} from './transcript.mjs';
import { normalizeWhatsappNumber } from './whatsapp-channel.mjs';

function makeTitleFromPrompt(text, prefix = 'Feishu') {
  const singleLine = String(text || '').replace(/\s+/g, ' ').trim();
  if (!singleLine) return `${prefix} Chat`;
  const snippet = singleLine.length > 36 ? `${singleLine.slice(0, 36)}...` : singleLine;
  return `${prefix}: ${snippet}`;
}

function cardToPlainText(card) {
  if (!card || typeof card !== 'object') return '';
  const title = String(card?.header?.title?.content || '').trim();
  const body = (Array.isArray(card?.body?.elements) ? card.body.elements : [])
    .map((el) => String(el?.content || '').replace(/<\/?font[^>]*>/g, '').trim())
    .filter(Boolean)
    .join('\n\n');
  return [title ? `【${title}】` : '', body].filter(Boolean).join('\n');
}

export function createRouter({
  getConfig,
  store,
  agyClient,
  feishuChannel,
  qqChannel = null,
  dingtalkChannel = null,
  wechatChannel = null,
  wecomChannel = null,
  slackChannel = null,
  telegramChannel = null,
  discordChannel = null,
  whatsappChannel = null,
  getModelCatalog = async () => ({ models: [], defaultModelId: '' }),
  appDataDir = '',
  pollIntervalMs = 2500,
  progressThrottleMs = 1500,
  replyRetryCount = 5,
  replyRetryDelayMs = 300,
  logger = console,
}) {
  const chatQueues = new Map();
  const inFlightCounts = new Map();
  const activeTurns = new Map(); // conversationId -> turn state
  const sessionCache = new Map(); // chatKey -> string[]
  const modelCache = new Map(); // chatKey -> string[]
  const logs = [];

  function addLog(level, message, extra = {}) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      message,
      ...extra,
    };
    logs.push(entry);
    if (logs.length > 100) logs.shift();
    if (level === 'error') {
      logger?.error?.(`[router] ${message}`, extra);
    }
  }

  function formatProgressBody(turn) {
    const recentTools = turn.tools.slice(-6);
    if (recentTools.length === 0) {
      return '正在处理请求，请稍候...';
    }
    return [
      '正在执行任务...',
      '',
      '最近工具调用:',
      ...recentTools.map((t) => `- \`${t}\``),
    ].join('\n');
  }

  async function sendWecomFinalOrFallback(frame, streamId, targetChatId, content) {
    if (!wecomChannel) return;
    if (frame && streamId) {
      try {
        await wecomChannel.replyStream(frame, streamId, content, true);
        return;
      } catch {
        // Fall back to proactive markdown message if stream reply expired
      }
    }
    await wecomChannel.sendMarkdown(targetChatId, content);
  }

  async function updateOrPostSlack(chatId, placeholderTs, threadTs, text) {
    if (!slackChannel) return;
    if (placeholderTs) {
      try {
        await slackChannel.updateMessage(chatId, placeholderTs, text);
        return;
      } catch {
        // Fall back to posting a new message
      }
    }
    await slackChannel.postMessage(chatId, text, { threadTs });
  }

  async function editOrSendTelegram(chatId, placeholderMessageId, text, { replyToMessageId = '', messageThreadId = '' } = {}) {
    if (!telegramChannel) return;
    if (placeholderMessageId) {
      try {
        await telegramChannel.editMessage(chatId, placeholderMessageId, text);
        return;
      } catch {
        // Fall back to sending a new message
      }
    }
    await telegramChannel.sendMessage(chatId, text, { replyToMessageId, messageThreadId });
  }

  async function editOrSendDiscord(chatId, placeholderMessageId, content, { replyToMessageId = '' } = {}) {
    if (!discordChannel) return;
    if (placeholderMessageId) {
      try {
        await discordChannel.editMessage(chatId, placeholderMessageId, content);
        return;
      } catch {
        // Fall back to sending a new message
      }
    }
    await discordChannel.sendMessage(chatId, content, { replyToMessageId });
  }

  async function finalizeTurn(turn, hookTranscriptPath = '') {
    if (turn.settled) return;
    turn.settled = true;
    clearInterval(turn.pollTimer);
    clearTimeout(turn.timeoutTimer);
    activeTurns.delete(turn.conversationId);

    try {
      const paths = resolveTranscriptPaths(turn.conversationId, hookTranscriptPath, appDataDir);
      const reply = await extractLatestAssistantReply(paths, {
        afterStepIndex: turn.baselineStepIndex,
        retryCount: replyRetryCount,
        retryDelayMs: replyRetryDelayMs,
      });

      const currentBinding = store.get(turn.chatKey);
      store.update(turn.chatKey, {
        messageCount: (currentBinding?.messageCount || 0) + 1,
      });

      if (!reply?.content) {
        if (turn.platform === 'qq') {
          await qqChannel?.replyText?.(
            turn.replyTarget,
            '任务已结束，但未能从本地 transcript 中读取到助手文本回复。'
          );
        } else if (turn.platform === 'dingtalk') {
          await dingtalkChannel?.replyMarkdown?.(turn.sessionWebhook, {
            title: 'Antigravity 已完成',
            text: '任务已结束，但未能从本地 transcript 中读取到助手文本回复。',
          });
        } else if (turn.platform === 'wechat') {
          await wechatChannel?.replyText?.(
            turn.toUserId,
            '任务已结束，但未能从本地 transcript 中读取到助手文本回复。',
            turn.contextToken
          );
        } else if (turn.platform === 'wecom') {
          await sendWecomFinalOrFallback(
            turn.frame,
            turn.streamId,
            turn.targetChatId,
            '任务已结束，但未能从本地 transcript 中读取到助手文本回复。'
          );
        } else if (turn.platform === 'slack') {
          await updateOrPostSlack(
            turn.chatId,
            turn.placeholderTs,
            turn.threadTs,
            '任务已结束，但未能从本地 transcript 中读取到助手文本回复。'
          );
        } else if (turn.platform === 'telegram') {
          await editOrSendTelegram(
            turn.chatId,
            turn.placeholderMessageId,
            '任务已结束，但未能从本地 transcript 中读取到助手文本回复。',
            { messageThreadId: turn.threadId }
          );
        } else if (turn.platform === 'discord') {
          await editOrSendDiscord(
            turn.chatId,
            turn.placeholderMessageId,
            '任务已结束，但未能从本地 transcript 中读取到助手文本回复。'
          );
        } else if (turn.platform === 'whatsapp') {
          await whatsappChannel?.sendText?.(
            turn.chatId,
            '任务已结束，但未能从本地 transcript 中读取到助手文本回复。'
          );
        } else {
          await feishuChannel.patchCard(
            turn.cardMessageId,
            buildStatusCard({
              title: 'Antigravity 已完成',
              status: 'info',
              body: '任务已结束，但未能从本地 transcript 中读取到助手文本回复。',
              footer: `会话: ${turn.conversationId}`,
            })
          );
        }
        addLog('warn', 'Turn finished with empty transcript reply', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'qq') {
        const chunks = chunkMarkdown(reply.content, 1500);
        for (let i = 0; i < chunks.length; i++) {
          const textChunk =
            chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n${chunks[i]}` : chunks[i];
          try {
            await qqChannel.replyText(turn.replyTarget, textChunk);
          } catch (err) {
            if (i > 0 && turn.replyTarget?.scope && turn.replyTarget?.targetId) {
              await qqChannel.replyText(
                { scope: turn.replyTarget.scope, targetId: turn.replyTarget.targetId },
                textChunk
              );
            } else {
              throw err;
            }
          }
        }
        addLog('info', 'Delivered reply to QQ', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'dingtalk') {
        const chunks = chunkMarkdown(reply.content, 4000);
        for (let i = 0; i < chunks.length; i++) {
          const title =
            chunks.length > 1 ? `Antigravity 回复 (${i + 1}/${chunks.length})` : 'Antigravity 回复';
          await dingtalkChannel.replyMarkdown(turn.sessionWebhook, {
            title,
            text: chunks[i],
          });
        }
        addLog('info', 'Delivered reply to DingTalk', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'wechat') {
        const chunks = chunkMarkdown(reply.content, 1600);
        for (let i = 0; i < chunks.length; i++) {
          const textChunk =
            chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n${chunks[i]}` : chunks[i];
          await wechatChannel.replyText(turn.toUserId, textChunk, turn.contextToken);
        }
        addLog('info', 'Delivered reply to WeChat', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'wecom') {
        const chunks = chunkMarkdown(reply.content, 6000);
        await sendWecomFinalOrFallback(turn.frame, turn.streamId, turn.targetChatId, chunks[0]);
        for (let i = 1; i < chunks.length; i++) {
          await wecomChannel.sendMarkdown(turn.targetChatId, chunks[i]);
        }
        addLog('info', 'Delivered reply to WeCom', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'slack') {
        const chunks = chunkMarkdown(reply.content, 3500);
        await updateOrPostSlack(turn.chatId, turn.placeholderTs, turn.threadTs, chunks[0]);
        for (let i = 1; i < chunks.length; i++) {
          await slackChannel.postMessage(turn.chatId, chunks[i], { threadTs: turn.threadTs });
        }
        addLog('info', 'Delivered reply to Slack', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'telegram') {
        const chunks = chunkMarkdown(reply.content, 3800);
        await editOrSendTelegram(turn.chatId, turn.placeholderMessageId, chunks[0], {
          messageThreadId: turn.threadId,
        });
        for (let i = 1; i < chunks.length; i++) {
          await telegramChannel.sendMessage(turn.chatId, chunks[i], {
            messageThreadId: turn.threadId,
          });
        }
        addLog('info', 'Delivered reply to Telegram', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'discord') {
        const chunks = chunkMarkdown(reply.content, 1900);
        await editOrSendDiscord(turn.chatId, turn.placeholderMessageId, chunks[0]);
        for (let i = 1; i < chunks.length; i++) {
          await discordChannel.sendMessage(turn.chatId, chunks[i]);
        }
        addLog('info', 'Delivered reply to Discord', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      if (turn.platform === 'whatsapp') {
        const chunks = chunkMarkdown(reply.content, 3500);
        for (let i = 0; i < chunks.length; i++) {
          const textChunk =
            chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n${chunks[i]}` : chunks[i];
          await whatsappChannel.sendText(turn.chatId, textChunk);
        }
        addLog('info', 'Delivered reply to WhatsApp', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
          chunks: chunks.length,
        });
        turn.resolve();
        return;
      }

      const chunks = chunkMarkdown(reply.content, 10000);
      const footer = [
        `会话: ${turn.conversationId.slice(0, 8)}`,
        reply.model ? `模型: ${reply.model}` : '',
        chunks.length > 1 ? `分片 1/${chunks.length}` : '',
      ]
        .filter(Boolean)
        .join(' · ');

      await feishuChannel.patchCard(
        turn.cardMessageId,
        buildStatusCard({
          title: 'Antigravity 回复',
          status: 'done',
          body: chunks[0],
          footer,
        })
      );

      for (let i = 1; i < chunks.length; i++) {
        await feishuChannel.sendCard(
          turn.chatId,
          buildStatusCard({
            title: `Antigravity 回复 (${i + 1}/${chunks.length})`,
            status: 'done',
            body: chunks[i],
          })
        );
      }

      addLog('info', 'Delivered reply to Feishu', {
        chatKey: turn.chatKey,
        conversationId: turn.conversationId,
        chunks: chunks.length,
      });
    } catch (err) {
      addLog('error', `Failed to finalize turn: ${err?.message || err}`, {
        chatKey: turn.chatKey,
        conversationId: turn.conversationId,
      });
      try {
        if (turn.platform === 'qq') {
          await qqChannel?.replyText?.(
            turn.replyTarget,
            `回复发送失败: ${err instanceof Error ? err.message : String(err)}`
          );
        } else if (turn.platform === 'dingtalk') {
          await dingtalkChannel?.replyMarkdown?.(turn.sessionWebhook, {
            title: '回复发送失败',
            text: err instanceof Error ? err.message : String(err),
          });
        } else if (turn.platform === 'wechat') {
          await wechatChannel?.replyText?.(
            turn.toUserId,
            `回复发送失败: ${err instanceof Error ? err.message : String(err)}`,
            turn.contextToken
          );
        } else if (turn.platform === 'wecom') {
          await sendWecomFinalOrFallback(
            turn.frame,
            turn.streamId,
            turn.targetChatId,
            `❌ **回复发送失败**\n\n${err instanceof Error ? err.message : String(err)}`
          );
        } else if (turn.platform === 'slack') {
          await updateOrPostSlack(
            turn.chatId,
            turn.placeholderTs,
            turn.threadTs,
            `回复发送失败: ${err instanceof Error ? err.message : String(err)}`
          );
        } else if (turn.platform === 'telegram') {
          await editOrSendTelegram(
            turn.chatId,
            turn.placeholderMessageId,
            `回复发送失败: ${err instanceof Error ? err.message : String(err)}`,
            { messageThreadId: turn.threadId }
          );
        } else if (turn.platform === 'discord') {
          await editOrSendDiscord(
            turn.chatId,
            turn.placeholderMessageId,
            `回复发送失败: ${err instanceof Error ? err.message : String(err)}`
          );
        } else if (turn.platform === 'whatsapp') {
          await whatsappChannel?.sendText?.(
            turn.chatId,
            `回复发送失败: ${err instanceof Error ? err.message : String(err)}`
          );
        } else {
          await feishuChannel.patchCard(
            turn.cardMessageId,
            buildStatusCard({
              title: '回复发送失败',
              status: 'error',
              body: err instanceof Error ? err.message : String(err),
            })
          );
        }
      } catch {
        // Ignore secondary patch errors
      }
    } finally {
      turn.resolve();
    }
  }

  async function failTurn(turn, errorMessage) {
    if (turn.settled) return;
    turn.settled = true;
    clearInterval(turn.pollTimer);
    clearTimeout(turn.timeoutTimer);
    activeTurns.delete(turn.conversationId);

    try {
      if (turn.platform === 'qq') {
        await qqChannel?.replyText?.(turn.replyTarget, `❌ Antigravity 处理失败: ${errorMessage}`);
      } else if (turn.platform === 'dingtalk') {
        await dingtalkChannel?.replyMarkdown?.(turn.sessionWebhook, {
          title: 'Antigravity 处理失败',
          text: `❌ **Antigravity 处理失败**\n\n${errorMessage}`,
        });
      } else if (turn.platform === 'wechat') {
        await wechatChannel?.replyText?.(
          turn.toUserId,
          `❌ Antigravity 处理失败: ${errorMessage}`,
          turn.contextToken
        );
      } else if (turn.platform === 'wecom') {
        await sendWecomFinalOrFallback(
          turn.frame,
          turn.streamId,
          turn.targetChatId,
          `❌ **Antigravity 处理失败**\n\n${errorMessage}`
        );
      } else if (turn.platform === 'slack') {
        await updateOrPostSlack(
          turn.chatId,
          turn.placeholderTs,
          turn.threadTs,
          `❌ Antigravity 处理失败: ${errorMessage}`
        );
      } else if (turn.platform === 'telegram') {
        await editOrSendTelegram(
          turn.chatId,
          turn.placeholderMessageId,
          `❌ Antigravity 处理失败: ${errorMessage}`,
          { messageThreadId: turn.threadId }
        );
      } else if (turn.platform === 'discord') {
        await editOrSendDiscord(
          turn.chatId,
          turn.placeholderMessageId,
          `❌ Antigravity 处理失败: ${errorMessage}`
        );
      } else if (turn.platform === 'whatsapp') {
        await whatsappChannel?.sendText?.(
          turn.chatId,
          `❌ Antigravity 处理失败: ${errorMessage}`
        );
      } else {
        await feishuChannel.patchCard(
          turn.cardMessageId,
          buildStatusCard({
            title: 'Antigravity 处理失败',
            status: 'error',
            body: errorMessage,
            footer: turn.conversationId ? `会话: ${turn.conversationId}` : '',
          })
        );
      }
    } catch {
      // Ignore patch failure
    }
    turn.resolve();
  }

  async function executeTurn({ chatKey, evt, text }) {
    const config = getConfig();
    const feishuCfg = config?.feishu || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !feishuCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || feishuCfg.defaultModel || catalogDefault || 'flash';

    let cardMessageId = '';
    try {
      const placeholder = await feishuChannel.replyCard(
        evt.messageId,
        buildStatusCard({
          title: 'Antigravity 思考中...',
          status: 'running',
          body: '正在提交任务到本地 Antigravity...',
        })
      );
      cardMessageId = placeholder?.messageId || '';
    } catch (err) {
      addLog('error', `Failed to send placeholder card: ${err?.message || err}`, { chatKey });
      return;
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text),
          model,
          projectId: feishuCfg.defaultProjectId || '',
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      await feishuChannel.patchCard(
        cardMessageId,
        buildStatusCard({
          title: '发送给 Antigravity 失败',
          status: 'error',
          body: err instanceof Error ? err.message : String(err),
        })
      );
      return;
    }

    addLog('info', 'Dispatched prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'feishu',
        chatKey,
        chatId: evt.chatId,
        conversationId,
        cardMessageId,
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(feishuCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function onHookEvent(eventPayload) {
    const event = String(eventPayload?.event || eventPayload?.payload?.hookEventName || '');
    const payload = eventPayload?.payload || eventPayload || {};
    const conversationId = String(payload?.conversationId || '').trim();
    if (!conversationId) return;

    const turn = activeTurns.get(conversationId);
    if (!turn || turn.settled) return;

    if (event === 'PostToolUse') {
      const toolName = String(payload?.toolCall?.name || '').trim();
      if (toolName) {
        turn.tools.push(toolName);
      }
      if (
        turn.platform === 'qq' ||
        turn.platform === 'dingtalk' ||
        turn.platform === 'wechat' ||
        turn.platform === 'whatsapp'
      ) {
        return;
      }
      const now = Date.now();
      if (turn.platform === 'discord') {
        if (turn.placeholderMessageId && now - turn.lastProgressAt >= progressThrottleMs) {
          turn.lastProgressAt = now;
          try {
            await discordChannel?.editMessage?.(
              turn.chatId,
              turn.placeholderMessageId,
              formatProgressBody(turn)
            );
          } catch {
            // Ignore Discord rate limit
          }
        }
        return;
      }
      if (turn.platform === 'wecom') {
        if (turn.streamId && turn.frame && now - turn.lastProgressAt >= progressThrottleMs) {
          turn.lastProgressAt = now;
          try {
            await wecomChannel?.replyStreamNonBlocking?.(
              turn.frame,
              turn.streamId,
              formatProgressBody(turn),
              false
            );
          } catch {
            // Ignore progress stream errors
          }
        }
        return;
      }
      if (turn.platform === 'slack') {
        if (turn.placeholderTs && now - turn.lastProgressAt >= progressThrottleMs) {
          turn.lastProgressAt = now;
          try {
            await slackChannel?.updateMessage?.(
              turn.chatId,
              turn.placeholderTs,
              formatProgressBody(turn)
            );
          } catch {
            // Ignore Slack rate limit
          }
        }
        return;
      }
      if (turn.platform === 'telegram') {
        if (turn.placeholderMessageId && now - turn.lastProgressAt >= progressThrottleMs) {
          turn.lastProgressAt = now;
          try {
            await telegramChannel?.editMessage?.(
              turn.chatId,
              turn.placeholderMessageId,
              formatProgressBody(turn)
            );
          } catch {
            // Ignore Telegram rate limit
          }
        }
        return;
      }
      if (now - turn.lastProgressAt >= progressThrottleMs) {
        turn.lastProgressAt = now;
        try {
          await feishuChannel.patchCard(
            turn.cardMessageId,
            buildStatusCard({
              title: 'Antigravity 执行中...',
              status: 'running',
              body: formatProgressBody(turn),
              footer: `会话: ${conversationId.slice(0, 8)}`,
            })
          );
        } catch {
          // Ignore progress card rate limits
        }
      }
      return;
    }

    if (event === 'Stop') {
      await finalizeTurn(turn, payload?.transcriptPath || '');
    }
  }

  async function handleIncomingMessage(evt) {
    if (!evt || evt.senderType === 'app') return;

    const config = getConfig();
    const feishuCfg = config?.feishu || {};
    const status = feishuChannel.getStatus();

    const { text, isMentioned, unsupportedType } = extractMessageText(evt, status.botOpenId);

    if (evt.chatType === 'group' && feishuCfg.groupRequireMention !== false && !isMentioned) {
      return;
    }

    const allowList = Array.isArray(feishuCfg.allowOpenIds) ? feishuCfg.allowOpenIds : [];
    if (allowList.length > 0 && !allowList.includes(evt.senderOpenId)) {
      addLog('warn', `Blocked unauthorized sender ${evt.senderOpenId}`, {
        chatId: evt.chatId,
      });
      await feishuChannel.replyCard(
        evt.messageId,
        buildStatusCard({
          title: '未授权访问',
          status: 'error',
          body: `你的 Open ID (\`${evt.senderOpenId || 'unknown'}\`) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`,
        })
      );
      return;
    }

    if (unsupportedType) {
      await feishuChannel.replyCard(
        evt.messageId,
        buildStatusCard({
          title: '暂不支持的消息类型',
          status: 'info',
          body: `MVP 版本暂仅支持文本与富文本消息（当前类型: \`${unsupportedType}\`）。`,
        })
      );
      return;
    }

    if (!text) return;

    const chatKey = makeChatKey({
      chatId: evt.chatId,
      rootId: evt.rootId || '',
      threadMode: Boolean(feishuCfg.threadMode),
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      feishuStatus: status,
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      if (cmdResult.card) {
        await feishuChannel.replyCard(evt.messageId, cmdResult.card);
      } else if (cmdResult.text) {
        await feishuChannel.replyText(evt.messageId, cmdResult.text);
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await feishuChannel.replyText(
          evt.messageId,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...'
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeQqTurn({ chatKey, evt, text }) {
    if (!qqChannel) return;
    const config = getConfig();
    const qqCfg = config?.qq || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !qqCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || qqCfg.defaultModel || catalogDefault || 'flash';

    try {
      await qqChannel.replyText(evt.replyTarget, '⏳ Antigravity 思考中...');
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'QQ'),
          model,
          projectId: qqCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'qq'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'QQ'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch QQ message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await qqChannel.replyText(
          evt.replyTarget,
          `发送给 Antigravity 失败: ${err instanceof Error ? err.message : String(err)}`
        );
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched QQ prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'qq',
        chatKey,
        chatId: evt.chatId,
        replyTarget: evt.replyTarget,
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(qqCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingQqMessage(evt) {
    if (!evt || !qqChannel) return;
    const config = getConfig();
    const qqCfg = config?.qq || {};
    const status = qqChannel.getStatus();

    const allowList = Array.isArray(qqCfg.allowOpenIds) ? qqCfg.allowOpenIds : [];
    if (allowList.length > 0 && !allowList.includes(evt.senderOpenId)) {
      addLog('warn', `Blocked unauthorized QQ sender ${evt.senderOpenId}`, {
        chatId: evt.chatId,
      });
      try {
        await qqChannel.replyText(
          evt.replyTarget,
          `未授权访问：你的 Open ID (${evt.senderOpenId || 'unknown'}) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`
        );
      } catch {
        // Ignore unauthorized reply error
      }
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const chatKey = makeChatKey({
      channel: 'qq',
      chatId: `${evt.chatType || 'c2c'}:${evt.chatId}`,
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'qq',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await qqChannel.replyText(evt.replyTarget, replyBody);
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await qqChannel.replyText(
          evt.replyTarget,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...'
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeQqTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeDingtalkTurn({ chatKey, evt, text }) {
    if (!dingtalkChannel) return;
    const config = getConfig();
    const dtCfg = config?.dingtalk || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !dtCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || dtCfg.defaultModel || catalogDefault || 'flash';

    try {
      await dingtalkChannel.replyText(evt.sessionWebhook, '⏳ Antigravity 思考中...');
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'DingTalk'),
          model,
          projectId: dtCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'dingtalk'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'DingTalk'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch DingTalk message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await dingtalkChannel.replyMarkdown(evt.sessionWebhook, {
          title: '发送给 Antigravity 失败',
          text: err instanceof Error ? err.message : String(err),
        });
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched DingTalk prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'dingtalk',
        chatKey,
        chatId: evt.chatId,
        sessionWebhook: evt.sessionWebhook,
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(dtCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingDingtalkMessage(evt) {
    if (!evt || !dingtalkChannel) return;
    const config = getConfig();
    const dtCfg = config?.dingtalk || {};
    const status = dingtalkChannel.getStatus();

    const allowList = Array.isArray(dtCfg.allowUserIds) ? dtCfg.allowUserIds : [];
    if (allowList.length > 0 && !allowList.includes(evt.senderId)) {
      addLog('warn', `Blocked unauthorized DingTalk sender ${evt.senderId}`, {
        chatId: evt.chatId,
      });
      try {
        await dingtalkChannel.replyText(
          evt.sessionWebhook,
          `未授权访问：你的用户 ID (${evt.senderId || 'unknown'}) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`
        );
      } catch {
        // Ignore unauthorized reply error
      }
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const chatKey = makeChatKey({
      channel: 'dingtalk',
      chatId: `${evt.chatType || 'p2p'}:${evt.chatId}`,
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'dingtalk',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const title = String(cmdResult.card?.header?.title?.content || 'Antigravity IM');
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await dingtalkChannel.replyMarkdown(evt.sessionWebhook, {
          title,
          text: replyBody,
        });
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await dingtalkChannel.replyText(
          evt.sessionWebhook,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...'
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeDingtalkTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeWechatTurn({ chatKey, evt, text }) {
    if (!wechatChannel) return;
    const config = getConfig();
    const wxCfg = config?.wechat || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !wxCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || wxCfg.defaultModel || catalogDefault || 'flash';

    try {
      await wechatChannel.replyText(evt.senderId, '⏳ Antigravity 思考中...', evt.contextToken);
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'WeChat'),
          model,
          projectId: wxCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'wechat'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'WeChat'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch WeChat message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await wechatChannel.replyText(
          evt.senderId,
          `发送给 Antigravity 失败: ${err instanceof Error ? err.message : String(err)}`,
          evt.contextToken
        );
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched WeChat prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'wechat',
        chatKey,
        chatId: evt.chatId,
        toUserId: evt.senderId,
        contextToken: evt.contextToken || '',
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(wxCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingWechatMessage(evt) {
    if (!evt || !wechatChannel) return;
    const config = getConfig();
    const wxCfg = config?.wechat || {};
    const status = wechatChannel.getStatus();

    const allowList = Array.isArray(wxCfg.allowUserIds) ? wxCfg.allowUserIds : [];
    if (allowList.length > 0 && !allowList.includes(evt.senderId)) {
      addLog('warn', `Blocked unauthorized WeChat sender ${evt.senderId}`, {
        chatId: evt.chatId,
      });
      try {
        await wechatChannel.replyText(
          evt.senderId,
          `未授权访问：你的用户 ID (${evt.senderId || 'unknown'}) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`,
          evt.contextToken
        );
      } catch {
        // Ignore unauthorized reply error
      }
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const chatKey = makeChatKey({
      channel: 'wechat',
      chatId: evt.chatId,
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'wechat',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await wechatChannel.replyText(evt.senderId, replyBody, evt.contextToken);
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await wechatChannel.replyText(
          evt.senderId,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...',
          evt.contextToken
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeWechatTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeWecomTurn({ chatKey, evt, text }) {
    if (!wecomChannel) return;
    const config = getConfig();
    const wcCfg = config?.wecom || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !wcCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || wcCfg.defaultModel || catalogDefault || 'flash';
    const streamId = `agwc-${randomUUID()}`;

    try {
      await wecomChannel.replyStream(evt.frame, streamId, '⏳ Antigravity 思考中...', false);
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'WeCom'),
          model,
          projectId: wcCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'wecom'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'WeCom'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch WeCom message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await sendWecomFinalOrFallback(
          evt.frame,
          streamId,
          evt.targetChatId,
          `❌ **发送给 Antigravity 失败**\n\n${err instanceof Error ? err.message : String(err)}`
        );
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched WeCom prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'wecom',
        chatKey,
        chatId: evt.chatId,
        targetChatId: evt.targetChatId,
        frame: evt.frame,
        streamId,
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(wcCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingWecomMessage(evt) {
    if (!evt || !wecomChannel) return;
    const config = getConfig();
    const wcCfg = config?.wecom || {};
    const status = wecomChannel.getStatus();

    const allowList = Array.isArray(wcCfg.allowUserIds) ? wcCfg.allowUserIds : [];
    if (allowList.length > 0 && !allowList.includes(evt.senderId)) {
      addLog('warn', `Blocked unauthorized WeCom sender ${evt.senderId}`, {
        chatId: evt.chatId,
      });
      try {
        await sendWecomFinalOrFallback(
          evt.frame,
          `agwc-unauth-${randomUUID()}`,
          evt.targetChatId,
          `未授权访问：你的用户 ID (\`${evt.senderId || 'unknown'}\`) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`
        );
      } catch {
        // Ignore unauthorized reply error
      }
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const chatKey = makeChatKey({
      channel: 'wecom',
      chatId: `${evt.chatType || 'p2p'}:${evt.chatId}`,
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'wecom',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await sendWecomFinalOrFallback(
          evt.frame,
          `agwc-cmd-${randomUUID()}`,
          evt.targetChatId,
          replyBody
        );
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await wecomChannel.sendMarkdown(
          evt.targetChatId,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...'
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeWecomTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeSlackTurn({ chatKey, evt, text, replyThreadTs }) {
    if (!slackChannel) return;
    const config = getConfig();
    const slCfg = config?.slack || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !slCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || slCfg.defaultModel || catalogDefault || 'flash';

    let placeholderTs = '';
    try {
      const placeholder = await slackChannel.postMessage(
        evt.chatId,
        '⏳ Antigravity 思考中...',
        { threadTs: replyThreadTs }
      );
      placeholderTs = placeholder?.ts || '';
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'Slack'),
          model,
          projectId: slCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'slack'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'Slack'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch Slack message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await updateOrPostSlack(
          evt.chatId,
          placeholderTs,
          replyThreadTs,
          `发送给 Antigravity 失败: ${err instanceof Error ? err.message : String(err)}`
        );
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched Slack prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'slack',
        chatKey,
        chatId: evt.chatId,
        threadTs: replyThreadTs,
        placeholderTs,
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(slCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingSlackMessage(evt) {
    if (!evt || !slackChannel) return;
    const config = getConfig();
    const slCfg = config?.slack || {};
    const status = slackChannel.getStatus();

    if (evt.chatType === 'group' && slCfg.groupRequireMention !== false && !evt.isMentioned) {
      return;
    }

    const allowList = Array.isArray(slCfg.allowUserIds) ? slCfg.allowUserIds : [];
    if (allowList.length > 0 && !allowList.includes(evt.senderId)) {
      addLog('warn', `Blocked unauthorized Slack sender ${evt.senderId}`, {
        chatId: evt.chatId,
      });
      try {
        await slackChannel.postMessage(
          evt.chatId,
          `未授权访问：你的用户 ID (${evt.senderId || 'unknown'}) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`,
          { threadTs: evt.threadTs }
        );
      } catch {
        // Ignore unauthorized reply error
      }
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const threadMode = slCfg.threadMode !== false;
    const replyThreadTs = threadMode ? evt.threadTs : (evt.raw?.thread_ts || '');
    const chatKey = makeChatKey({
      channel: 'slack',
      chatId: evt.chatId,
      rootId: evt.threadTs || '',
      threadMode,
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'slack',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await slackChannel.postMessage(evt.chatId, replyBody, { threadTs: replyThreadTs });
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await slackChannel.postMessage(
          evt.chatId,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...',
          { threadTs: replyThreadTs }
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeSlackTurn({ chatKey, evt, text, replyThreadTs }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeTelegramTurn({ chatKey, evt, text }) {
    if (!telegramChannel) return;
    const config = getConfig();
    const tgCfg = config?.telegram || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !tgCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || tgCfg.defaultModel || catalogDefault || 'flash';

    let placeholderMessageId = '';
    try {
      const placeholder = await telegramChannel.sendMessage(
        evt.chatId,
        '⏳ Antigravity 思考中...',
        {
          replyToMessageId: evt.messageId,
          messageThreadId: evt.threadId,
        }
      );
      placeholderMessageId = placeholder?.messageId || '';
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'Telegram'),
          model,
          projectId: tgCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'telegram'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'Telegram'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch Telegram message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await editOrSendTelegram(
          evt.chatId,
          placeholderMessageId,
          `发送给 Antigravity 失败: ${err instanceof Error ? err.message : String(err)}`,
          { replyToMessageId: evt.messageId, messageThreadId: evt.threadId }
        );
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched Telegram prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'telegram',
        chatKey,
        chatId: evt.chatId,
        threadId: evt.threadId || '',
        placeholderMessageId,
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(tgCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingTelegramMessage(evt) {
    if (!evt || !telegramChannel) return;
    const config = getConfig();
    const tgCfg = config?.telegram || {};
    const status = telegramChannel.getStatus();

    if (evt.chatType === 'group' && tgCfg.groupRequireMention !== false && !evt.isMentioned) {
      return;
    }

    const allowList = Array.isArray(tgCfg.allowUserIds) ? tgCfg.allowUserIds : [];
    const senderUsername = String(evt.senderUsername || '').trim();
    const isAllowed =
      allowList.length === 0 ||
      allowList.includes(evt.senderId) ||
      (senderUsername && allowList.some((item) => item.replace(/^@/, '') === senderUsername));
    if (!isAllowed) {
      addLog('warn', `Blocked unauthorized Telegram sender ${evt.senderId}`, {
        chatId: evt.chatId,
      });
      try {
        await telegramChannel.sendMessage(
          evt.chatId,
          `未授权访问：你的用户 ID (${evt.senderId || 'unknown'}) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`,
          { replyToMessageId: evt.messageId, messageThreadId: evt.threadId }
        );
      } catch {
        // Ignore unauthorized reply error
      }
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const chatKey = makeChatKey({
      channel: 'telegram',
      chatId: evt.chatId,
      rootId: evt.threadId || '',
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'telegram',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await telegramChannel.sendMessage(evt.chatId, replyBody, {
          replyToMessageId: evt.messageId,
          messageThreadId: evt.threadId,
        });
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await telegramChannel.sendMessage(
          evt.chatId,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...',
          { replyToMessageId: evt.messageId, messageThreadId: evt.threadId }
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeTelegramTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeDiscordTurn({ chatKey, evt, text }) {
    if (!discordChannel) return;
    const config = getConfig();
    const dcCfg = config?.discord || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !dcCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || dcCfg.defaultModel || catalogDefault || 'flash';

    let placeholderMessageId = '';
    try {
      const placeholder = await discordChannel.sendMessage(
        evt.chatId,
        '⏳ Antigravity 思考中...',
        { replyToMessageId: evt.messageId }
      );
      placeholderMessageId = placeholder?.messageId || '';
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'Discord'),
          model,
          projectId: dcCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'discord'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'Discord'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch Discord message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await editOrSendDiscord(
          evt.chatId,
          placeholderMessageId,
          `发送给 Antigravity 失败: ${err instanceof Error ? err.message : String(err)}`,
          { replyToMessageId: evt.messageId }
        );
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched Discord prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'discord',
        chatKey,
        chatId: evt.chatId,
        placeholderMessageId,
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(dcCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingDiscordMessage(evt) {
    if (!evt || !discordChannel) return;
    const config = getConfig();
    const dcCfg = config?.discord || {};
    const status = discordChannel.getStatus();

    if (evt.chatType === 'group' && dcCfg.groupRequireMention !== false && !evt.isMentioned) {
      return;
    }

    const allowList = Array.isArray(dcCfg.allowUserIds) ? dcCfg.allowUserIds : [];
    const senderUsername = String(evt.senderUsername || '').trim();
    const isAllowed =
      allowList.length === 0 ||
      allowList.includes(evt.senderId) ||
      (senderUsername && allowList.includes(senderUsername));
    if (!isAllowed) {
      addLog('warn', `Blocked unauthorized Discord sender ${evt.senderId}`, {
        chatId: evt.chatId,
      });
      try {
        await discordChannel.sendMessage(
          evt.chatId,
          `未授权访问：你的用户 ID (${evt.senderId || 'unknown'}) 不在允许列表中，请在 Antigravity IM 设置面板中添加。`,
          { replyToMessageId: evt.messageId }
        );
      } catch {
        // Ignore unauthorized reply error
      }
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const chatKey = makeChatKey({
      channel: 'discord',
      chatId: `${evt.chatType || 'p2p'}:${evt.chatId}`,
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'discord',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await discordChannel.sendMessage(evt.chatId, replyBody, {
          replyToMessageId: evt.messageId,
        });
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await discordChannel.sendMessage(
          evt.chatId,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...',
          { replyToMessageId: evt.messageId }
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeDiscordTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  async function executeWhatsappTurn({ chatKey, evt, text }) {
    if (!whatsappChannel) return;
    const config = getConfig();
    const waCfg = config?.whatsapp || {};
    const binding = store.get(chatKey);
    const catalogDefault =
      !binding?.model && !waCfg.defaultModel
        ? (await getModelCatalog().catch(() => null))?.defaultModelId || ''
        : '';
    const model = binding?.model || waCfg.defaultModel || catalogDefault || 'flash';

    try {
      await whatsappChannel.sendText(evt.chatId, '⏳ Antigravity 思考中...');
    } catch {
      // Best-effort ack
    }

    let conversationId = binding?.conversationId || '';
    let baselineStepIndex = -1;

    try {
      if (conversationId) {
        const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
        baselineStepIndex = readLatestStepIndex(paths);
        await agyClient.sendUserMessage({
          conversationId,
          content: text,
          model,
        });
      } else {
        const created = await agyClient.createConversation({
          prompt: text,
          title: makeTitleFromPrompt(text, 'WhatsApp'),
          model,
          projectId: waCfg.defaultProjectId || '',
          tags: ['antigravity-im', 'whatsapp'],
        });
        conversationId = created.conversationId;
        store.set(chatKey, {
          conversationId,
          title: makeTitleFromPrompt(text, 'WhatsApp'),
          model,
          messageCount: 0,
        });
      }
    } catch (err) {
      addLog('error', `Failed to dispatch WhatsApp message to Antigravity: ${err?.message || err}`, {
        chatKey,
        conversationId,
      });
      try {
        await whatsappChannel.sendText(
          evt.chatId,
          `发送给 Antigravity 失败: ${err instanceof Error ? err.message : String(err)}`
        );
      } catch {
        // Ignore error reply failure
      }
      return;
    }

    addLog('info', 'Dispatched WhatsApp prompt to Antigravity', { chatKey, conversationId });

    await new Promise((resolve) => {
      const turn = {
        platform: 'whatsapp',
        chatKey,
        chatId: evt.chatId,
        conversationId,
        cardMessageId: '',
        baselineStepIndex,
        tools: [],
        lastProgressAt: 0,
        settled: false,
        resolve,
        pollTimer: null,
        timeoutTimer: null,
      };

      activeTurns.set(conversationId, turn);

      const timeoutMs = Number(waCfg.turnTimeoutMs) || 600000;
      turn.timeoutTimer = setTimeout(() => {
        void failTurn(turn, `等待 Antigravity 回复超时（>${Math.round(timeoutMs / 1000)}s）。`);
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.pollTimer = setInterval(async () => {
        if (turn.settled) return;
        try {
          if (agyClient.isLsAvailable()) {
            const conv = await agyClient.getConversation(conversationId);
            if (conv?.state?.runState === 'RUN_STATE_IDLE') {
              const paths = resolveTranscriptPaths(conversationId, '', appDataDir);
              const reply = await extractLatestAssistantReply(paths, {
                afterStepIndex: turn.baselineStepIndex,
                retryCount: 1,
                retryDelayMs: 0,
              });
              if (reply?.content) {
                void finalizeTurn(turn, '');
              }
            }
          }
        } catch {
          // Poller is best-effort fallback
        }
      }, pollIntervalMs);
      turn.pollTimer.unref?.();
    });
  }

  async function handleIncomingWhatsappMessage(evt) {
    if (!evt || !whatsappChannel) return;
    const config = getConfig();
    const waCfg = config?.whatsapp || {};
    const status = whatsappChannel.getStatus();

    const normalizedAllow = (Array.isArray(waCfg.allowNumbers) ? waCfg.allowNumbers : [])
      .map((item) => normalizeWhatsappNumber(item))
      .filter(Boolean);
    const senderNum = normalizeWhatsappNumber(evt.senderId);
    const selfOnly = waCfg.selfOnly !== false;

    if (selfOnly) {
      const allowedInSelfMode =
        evt.isSelfChat || (normalizedAllow.length > 0 && normalizedAllow.includes(senderNum));
      if (!allowedInSelfMode) {
        return;
      }
    } else if (normalizedAllow.length > 0 && !evt.isSelfChat && !normalizedAllow.includes(senderNum)) {
      return;
    }

    const text = String(evt.text || '').trim();
    if (!text) return;

    const chatKey = makeChatKey({
      channel: 'whatsapp',
      chatId: evt.chatId,
    });

    const cmdResult = await handleCommand({
      text,
      chatKey,
      store,
      agyClient,
      config,
      channel: 'whatsapp',
      channelStatus: status,
      feishuStatus: feishuChannel.getStatus(),
      sessionCache,
      getModelCatalog,
      modelCache,
    });

    if (cmdResult.handled) {
      addLog('info', `Executed command in ${chatKey}`, { command: text.split(/\s+/)[0] });
      const replyBody = cmdResult.text || cardToPlainText(cmdResult.card);
      if (replyBody) {
        await whatsappChannel.sendText(evt.chatId, replyBody);
      }
      return;
    }

    const activeCount = inFlightCounts.get(chatKey) || 0;
    if (activeCount > 0) {
      try {
        await whatsappChannel.sendText(
          evt.chatId,
          '⏳ 当前会话上一条任务仍在处理中，已加入排队等待执行...'
        );
      } catch {
        // Best-effort queue notice
      }
    }

    inFlightCounts.set(chatKey, activeCount + 1);
    const prevQueue = chatQueues.get(chatKey) || Promise.resolve();
    const nextTask = prevQueue
      .catch(() => {})
      .then(() => executeWhatsappTurn({ chatKey, evt, text }))
      .finally(() => {
        const remaining = (inFlightCounts.get(chatKey) || 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(chatKey);
        } else {
          inFlightCounts.set(chatKey, remaining);
        }
      });

    chatQueues.set(chatKey, nextTask);
    await nextTask;
  }

  return {
    handleIncomingMessage,
    handleIncomingQqMessage,
    handleIncomingDingtalkMessage,
    handleIncomingWechatMessage,
    handleIncomingWecomMessage,
    handleIncomingSlackMessage,
    handleIncomingTelegramMessage,
    handleIncomingDiscordMessage,
    handleIncomingWhatsappMessage,
    onHookEvent,
    getLogs() {
      return [...logs];
    },
    getActiveTurnCount() {
      return activeTurns.size;
    },
  };
}
