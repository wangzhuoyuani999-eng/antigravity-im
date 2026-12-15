import * as qqSdk from '@tencent-connect/qqbot-nodejs';
import { TokenManager as ProtocolTokenManager } from '@tencent-connect/qqbot-nodejs/protocol';

const DEFAULT_SDK = { ...qqSdk, TokenManager: ProtocolTokenManager };
const MAX_DEDUPE_IDS = 1000;

function createSdkLogger(logger = console) {
  return {
    info: (msg, meta) => logger?.info?.(`[qq] ${msg}`, meta || ''),
    warn: (msg, meta) => logger?.warn?.(`[qq] ${msg}`, meta || ''),
    error: (msg, meta) => logger?.error?.(`[qq] ${msg}`, meta || ''),
    debug: () => {},
  };
}

function sanitizeInboundText(rawText) {
  return String(rawText || '')
    .replace(/<@![^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function createQqChannel({ sdk = DEFAULT_SDK, logger = console } = {}) {
  let bot = null;
  let abortController = null;
  let activeRunPromise = null;
  const seenMessageIds = new Set();

  let status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    appId: '',
    botName: '',
    connectedAt: '',
    lastError: '',
  };

  function recordMessageId(messageId) {
    if (!messageId) return false;
    if (seenMessageIds.has(messageId)) return true;
    seenMessageIds.add(messageId);
    if (seenMessageIds.size > MAX_DEDUPE_IDS) {
      const oldest = seenMessageIds.values().next().value;
      seenMessageIds.delete(oldest);
    }
    return false;
  }

  async function testConnection(config) {
    const qq = config?.qq || config || {};
    if (!qq.appId || !qq.appSecret) {
      throw new Error('请先填写 QQ App ID 和 App Secret');
    }
    const tm = new sdk.TokenManager({ logger: createSdkLogger(logger) });
    await tm.getAccessToken(qq.appId, qq.appSecret);
    return {
      ok: true,
      appId: qq.appId,
    };
  }

  async function stop() {
    if (abortController) {
      try {
        abortController.abort();
      } catch {
        // Ignore abort errors
      }
      abortController = null;
    }
    if (bot) {
      try {
        bot.stop?.();
      } catch (err) {
        logger?.error?.('[qq] stop error:', err);
      }
      bot = null;
    }
    activeRunPromise = null;
    status = {
      ...status,
      state: 'stopped',
    };
  }

  async function start(config, onMessage) {
    await stop();
    const qq = config?.qq || {};
    if (!qq.enabled) {
      status = {
        state: 'stopped',
        appId: '',
        botName: '',
        connectedAt: '',
        lastError: '',
      };
      return getStatus();
    }

    if (!qq.appId || !qq.appSecret) {
      status = {
        state: 'error',
        appId: qq.appId || '',
        botName: '',
        connectedAt: '',
        lastError: '已启用 QQ 通道，但缺少 App ID 或 App Secret',
      };
      return getStatus();
    }

    status = {
      state: 'connecting',
      appId: qq.appId,
      botName: '',
      connectedAt: '',
      lastError: '',
    };

    try {
      const tm = new sdk.TokenManager({ logger: createSdkLogger(logger) });
      await tm.getAccessToken(qq.appId, qq.appSecret);
    } catch (err) {
      status = {
        state: 'error',
        appId: qq.appId,
        botName: '',
        connectedAt: '',
        lastError: `QQ 凭证校验失败: ${err instanceof Error ? err.message : String(err)}`,
      };
      return getStatus();
    }

    const nextBot = new sdk.QQBot({
      appId: qq.appId,
      appSecret: qq.appSecret,
      markdownSupport: Boolean(qq.markdownSupport),
      logger: createSdkLogger(logger),
    });

    if (typeof sdk.messageFilter === 'function') {
      nextBot.use(sdk.messageFilter({ skipSelfEcho: true, dedup: { windowMs: 10000 } }));
    }
    if (typeof sdk.contentSanitizer === 'function') {
      nextBot.use(sdk.contentSanitizer({ stripBotMention: true }));
    }

    let readyResolved = false;
    let resolveReady;
    const readyPromise = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const finishReady = () => {
      if (!readyResolved) {
        readyResolved = true;
        resolveReady();
      }
    };

    nextBot.on('ready', (data) => {
      const botUser = data?.user || {};
      status = {
        ...status,
        state: 'connected',
        appId: qq.appId,
        botName: String(botUser.username || `QQ Bot (${qq.appId})`).trim(),
        connectedAt: new Date().toISOString(),
        lastError: '',
      };
      finishReady();
    });

    nextBot.on('resumed', () => {
      status = {
        ...status,
        state: 'connected',
        connectedAt: status.connectedAt || new Date().toISOString(),
        lastError: '',
      };
    });

    nextBot.on('error', (err) => {
      const message = err instanceof Error ? err.message : String(err || 'QQ WebSocket error');
      status = {
        ...status,
        state: 'error',
        lastError: message,
      };
      finishReady();
    });

    nextBot.on('message', async (_ctx, msg) => {
      if (!msg || msg.senderIsBot) return;
      const messageId = String(msg.messageId || '').trim();
      if (recordMessageId(messageId)) return;

      const chatType = msg.kind === 'group' ? 'group' : 'c2c';
      const chatId =
        chatType === 'group'
          ? String(msg.groupOpenid || msg.replyTarget?.targetId || '').trim()
          : String(msg.senderId || msg.replyTarget?.targetId || '').trim();
      const text = sanitizeInboundText(msg.content || '');

      const evt = {
        channel: 'qq',
        messageId,
        chatType,
        chatId,
        senderOpenId: String(msg.senderId || '').trim(),
        senderName: String(msg.senderName || '').trim(),
        text,
        replyTarget: msg.replyTarget || {
          scope: chatType,
          targetId: chatId,
          msgId: messageId,
        },
      };

      Promise.resolve(onMessage?.(evt)).catch((err) => {
        logger?.error?.('[qq] message handler failed:', err);
      });
    });

    const controller = new AbortController();
    bot = nextBot;
    abortController = controller;

    activeRunPromise = Promise.resolve()
      .then(() => nextBot.start(controller.signal))
      .catch((err) => {
        if (controller.signal.aborted) return;
        status = {
          ...status,
          state: 'error',
          lastError: err instanceof Error ? err.message : String(err),
        };
        finishReady();
      });

    const timer = setTimeout(() => {
      if (!readyResolved && status.state === 'connecting') {
        status = {
          ...status,
          state: 'error',
          lastError: '连接 QQ WebSocket 网关超时',
        };
        finishReady();
      }
    }, 12000);
    timer.unref?.();

    await readyPromise;
    clearTimeout(timer);
    return getStatus();
  }

  async function replyText(replyTarget, text) {
    if (!bot) {
      throw new Error('QQ bot is not connected');
    }
    return bot.sendText(replyTarget, String(text || ''));
  }

  function getStatus() {
    return { ...status };
  }

  return {
    start,
    stop,
    testConnection,
    replyText,
    getStatus,
    _getRunPromise: () => activeRunPromise,
  };
}
