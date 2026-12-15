import { handleCommand } from './commands.mjs';
import { buildStatusCard, chunkMarkdown, extractMessageText } from './feishu-format.mjs';
import { makeChatKey } from './store.mjs';
import {
  extractLatestAssistantReply,
  readLatestStepIndex,
  resolveTranscriptPaths,
} from './transcript.mjs';

function makeTitleFromPrompt(text) {
  const singleLine = String(text || '').replace(/\s+/g, ' ').trim();
  if (!singleLine) return 'Feishu Chat';
  const snippet = singleLine.length > 36 ? `${singleLine.slice(0, 36)}...` : singleLine;
  return `Feishu: ${snippet}`;
}

export function createRouter({
  getConfig,
  store,
  agyClient,
  feishuChannel,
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
        await feishuChannel.patchCard(
          turn.cardMessageId,
          buildStatusCard({
            title: 'Antigravity 已完成',
            status: 'info',
            body: '任务已结束，但未能从本地 transcript 中读取到助手文本回复。',
            footer: `会话: ${turn.conversationId}`,
          })
        );
        addLog('warn', 'Turn finished with empty transcript reply', {
          chatKey: turn.chatKey,
          conversationId: turn.conversationId,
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
        await feishuChannel.patchCard(
          turn.cardMessageId,
          buildStatusCard({
            title: '回复发送失败',
            status: 'error',
            body: err instanceof Error ? err.message : String(err),
          })
        );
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
      await feishuChannel.patchCard(
        turn.cardMessageId,
        buildStatusCard({
          title: 'Antigravity 处理失败',
          status: 'error',
          body: errorMessage,
          footer: turn.conversationId ? `会话: ${turn.conversationId}` : '',
        })
      );
    } catch {
      // Ignore patch failure
    }
    turn.resolve();
  }

  async function executeTurn({ chatKey, evt, text }) {
    const config = getConfig();
    const feishuCfg = config?.feishu || {};
    const binding = store.get(chatKey);
    const model = binding?.model || feishuCfg.defaultModel || 'flash';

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
      const now = Date.now();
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

  return {
    handleIncomingMessage,
    onHookEvent,
    getLogs() {
      return [...logs];
    },
    getActiveTurnCount() {
      return activeTurns.size;
    },
  };
}
