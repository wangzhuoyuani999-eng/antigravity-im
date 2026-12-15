export function extractWecomMessageText(body) {
  if (!body || typeof body !== 'object') return '';
  let text = '';
  if (body.msgtype === 'text' && typeof body.text?.content === 'string') {
    text = body.text.content.trim();
  } else if (body.msgtype === 'voice' && typeof body.voice?.content === 'string') {
    text = body.voice.content.trim();
  } else if (body.msgtype === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
    text = body.mixed.msg_item
      .filter((item) => item?.msgtype === 'text' && typeof item.text?.content === 'string')
      .map((item) => item.text.content)
      .join('\n')
      .trim();
  }
  if (body.chattype === 'group') {
    text = text.replace(/^\s*@\S+(?:\s+|$)/u, '').trim();
  }
  return text;
}

export function createWecomChannel({
  sdk = null,
  logger = console,
  connectTimeoutMs = 20000,
} = {}) {
  const status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    botId: '',
    botName: '',
    lastError: '',
    connectedAt: null,
  };

  let activeClient = null;
  let sdkModulePromise = null;
  const seenMessageIds = new Set();

  function rememberMessageId(msgId) {
    if (!msgId) return true;
    if (seenMessageIds.has(msgId)) return false;
    seenMessageIds.add(msgId);
    if (seenMessageIds.size > 1000) {
      const oldest = seenMessageIds.values().next().value;
      if (oldest !== undefined) seenMessageIds.delete(oldest);
    }
    return true;
  }

  async function loadSdk() {
    if (sdk) return sdk;
    if (!sdkModulePromise) {
      sdkModulePromise = import('@wecom/aibot-node-sdk');
    }
    return sdkModulePromise;
  }

  function makeSdkLogger(quiet = false) {
    return {
      debug() {},
      info() {},
      warn: (...args) => {
        if (!quiet) logger?.warn?.('[wecom-sdk]', ...args);
      },
      error: (...args) => {
        if (!quiet) logger?.error?.('[wecom-sdk]', ...args);
      },
    };
  }

  function isFatalWecomError(err, mod) {
    if (!err) return false;
    if (mod?.WSAuthFailureError && err instanceof mod.WSAuthFailureError) return true;
    if (mod?.WSReconnectExhaustedError && err instanceof mod.WSReconnectExhaustedError) return true;
    return err.code === 'WS_AUTH_FAILURE_EXHAUSTED' || err.code === 'WS_RECONNECT_EXHAUSTED';
  }

  async function testConnection(config) {
    const wc = config?.wecom || {};
    const botId = String(wc.botId || '').trim();
    const secret = String(wc.secret || '').trim();
    if (!botId || !secret) {
      throw new Error('请填写企业微信 Bot ID 和 Secret');
    }

    const mod = await loadSdk();
    const WSClient = mod?.WSClient;
    if (typeof WSClient !== 'function') {
      throw new Error('无法加载 @wecom/aibot-node-sdk WSClient');
    }

    const client = new WSClient({
      botId,
      secret,
      maxReconnectAttempts: 0,
      maxAuthFailureAttempts: 1,
      logger: makeSdkLogger(true),
    });

    try {
      await new Promise((resolveAuth, rejectAuth) => {
        const timer = setTimeout(() => {
          rejectAuth(new Error('企业微信 WebSocket 鉴权超时'));
        }, Math.min(connectTimeoutMs, 15000));
        timer.unref?.();

        client.on('authenticated', () => {
          clearTimeout(timer);
          resolveAuth();
        });
        client.on('error', (err) => {
          clearTimeout(timer);
          rejectAuth(err instanceof Error ? err : new Error(String(err || '鉴权失败')));
        });
        client.connect();
      });
      return { ok: true, botId, botName: botId };
    } finally {
      try {
        client.disconnect();
      } catch {
        // Ignore disconnect error
      }
    }
  }

  async function stop() {
    const prevClient = activeClient;
    activeClient = null;
    if (prevClient) {
      try {
        prevClient.disconnect();
      } catch {
        // Ignore disconnect error
      }
    }
    status.state = 'stopped';
    status.lastError = '';
    status.connectedAt = null;
    return getStatus();
  }

  async function start(config, onMessage) {
    await stop();

    const wc = config?.wecom || {};
    const botId = String(wc.botId || '').trim();
    const secret = String(wc.secret || '').trim();
    status.botId = botId;
    status.botName = botId;

    if (!wc.enabled) {
      status.state = 'stopped';
      status.lastError = '';
      return getStatus();
    }

    if (!botId || !secret) {
      status.state = 'error';
      status.lastError = '请先扫码绑定或填写企业微信 Bot ID 和 Secret';
      return getStatus();
    }

    status.state = 'connecting';
    status.lastError = '';

    try {
      const mod = await loadSdk();
      const WSClient = mod?.WSClient;
      if (typeof WSClient !== 'function') {
        throw new Error('无法加载 @wecom/aibot-node-sdk WSClient');
      }

      const client = new WSClient({
        botId,
        secret,
        maxReconnectAttempts: 10,
        maxAuthFailureAttempts: 5,
        logger: makeSdkLogger(false),
      });
      activeClient = client;

      let authenticated = false;
      let resolveInit;
      let rejectInit;
      const initPromise = new Promise((res, rej) => {
        resolveInit = res;
        rejectInit = rej;
      });

      const timer = setTimeout(() => {
        if (!authenticated && activeClient === client) {
          rejectInit(new Error('企业微信 WebSocket 连接超时'));
        }
      }, connectTimeoutMs);
      timer.unref?.();

      client.on('authenticated', () => {
        if (activeClient !== client) return;
        authenticated = true;
        clearTimeout(timer);
        status.state = 'connected';
        status.lastError = '';
        status.connectedAt = new Date().toISOString();
        resolveInit();
      });

      client.on('disconnected', () => {
        if (activeClient !== client) return;
        status.state = 'reconnecting';
      });

      client.on('reconnecting', () => {
        if (activeClient !== client) return;
        status.state = 'reconnecting';
      });

      client.on('error', (err) => {
        if (activeClient !== client) return;
        const msg = err instanceof Error ? err.message : String(err || '连接异常');
        status.lastError = msg;
        if (isFatalWecomError(err, mod)) {
          status.state = 'error';
          if (!authenticated) {
            clearTimeout(timer);
            rejectInit(err instanceof Error ? err : new Error(msg));
          }
        }
      });

      client.on('message', (frame) => {
        if (activeClient !== client) return;
        try {
          const body = frame?.body;
          if (!body || typeof body !== 'object') return;
          const msgId = String(body.msgid || '').trim();
          if (msgId && !rememberMessageId(msgId)) return;

          const senderId = String(body?.from?.userid || '').trim();
          const chatType = body?.chattype === 'group' ? 'group' : 'p2p';
          const chatId =
            chatType === 'group' ? String(body?.chatid || '').trim() : senderId;
          const text = extractWecomMessageText(body);
          if (!text || !chatId) return;

          Promise.resolve(
            onMessage?.({
              channel: 'wecom',
              messageId: msgId || `${chatId}:${Date.now()}`,
              chatType,
              chatId,
              targetChatId: chatId,
              senderId,
              text,
              frame,
              raw: frame,
            })
          ).catch((err) => {
            logger?.error?.('[wecom] failed to handle inbound message:', err);
          });
        } catch (err) {
          logger?.error?.('[wecom] message frame parse error:', err);
        }
      });

      client.connect();
      await initPromise;
      return getStatus();
    } catch (err) {
      if (activeClient) {
        try {
          activeClient.disconnect();
        } catch {
          // Ignore cleanup error
        }
        activeClient = null;
      }
      status.state = 'error';
      status.lastError = err instanceof Error ? err.message : String(err);
      logger?.error?.('[wecom] failed to start channel:', err);
      return getStatus();
    }
  }

  async function replyStream(frame, streamId, content, finish = false) {
    if (!activeClient || activeClient.isConnected === false) {
      throw new Error('企业微信 WebSocket 尚未连接');
    }
    return activeClient.replyStream(frame, streamId, String(content || ''), Boolean(finish));
  }

  async function replyStreamNonBlocking(frame, streamId, content, finish = false) {
    if (!activeClient || activeClient.isConnected === false) {
      throw new Error('企业微信 WebSocket 尚未连接');
    }
    return activeClient.replyStreamNonBlocking(
      frame,
      streamId,
      String(content || ''),
      Boolean(finish)
    );
  }

  async function sendMarkdown(targetChatId, content) {
    if (!activeClient || activeClient.isConnected === false) {
      throw new Error('企业微信 WebSocket 尚未连接');
    }
    const cleanTarget = String(targetChatId || '').trim();
    const cleanContent = String(content || '').trim();
    if (!cleanTarget || !cleanContent) {
      throw new Error('targetChatId and content are required');
    }
    return activeClient.sendMessage(cleanTarget, {
      msgtype: 'markdown',
      markdown: { content: cleanContent },
    });
  }

  function getStatus() {
    return { ...status };
  }

  return {
    start,
    stop,
    testConnection,
    replyStream,
    replyStreamNonBlocking,
    sendMarkdown,
    getStatus,
  };
}
