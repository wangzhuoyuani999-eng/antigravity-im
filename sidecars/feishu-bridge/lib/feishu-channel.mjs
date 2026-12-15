import * as lark from '@larksuiteoapi/node-sdk';

const MAX_DEDUPE_IDS = 1000;

function resolveDomain(domain) {
  return String(domain || '').toLowerCase() === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
}

async function fetchBotInfo(client) {
  const res = await client.request({
    method: 'GET',
    url: '/open-apis/bot/v3/info',
  });
  if (res && typeof res.code === 'number' && res.code !== 0) {
    throw new Error(res.msg || `Feishu API error (${res.code})`);
  }
  const bot = res?.bot || res?.data?.bot || {};
  return {
    botName: String(bot.app_name || '').trim(),
    botOpenId: String(bot.open_id || '').trim(),
  };
}

export function createFeishuChannel({ sdk = lark, logger = console } = {}) {
  let client = null;
  let wsClient = null;
  const seenMessageIds = new Set();

  let status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    botName: '',
    botOpenId: '',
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
    const feishu = config?.feishu || config || {};
    if (!feishu.appId || !feishu.appSecret) {
      throw new Error('请先填写 App ID 和 App Secret');
    }
    const tempClient = new sdk.Client({
      appId: feishu.appId,
      appSecret: feishu.appSecret,
      domain: resolveDomain(feishu.domain),
      loggerLevel: sdk.LoggerLevel.warn,
    });
    const info = await fetchBotInfo(tempClient);
    return {
      ok: true,
      ...info,
    };
  }

  async function stop() {
    if (wsClient) {
      try {
        wsClient.close({ force: true });
      } catch (err) {
        logger?.error?.('[feishu] close error:', err);
      }
      wsClient = null;
    }
    client = null;
    status = {
      ...status,
      state: 'stopped',
    };
  }

  async function start(config, onMessage) {
    await stop();
    const feishu = config?.feishu || {};
    if (!feishu.enabled) {
      status = {
        state: 'stopped',
        botName: '',
        botOpenId: '',
        connectedAt: '',
        lastError: '',
      };
      return getStatus();
    }

    if (!feishu.appId || !feishu.appSecret) {
      status = {
        state: 'error',
        botName: '',
        botOpenId: '',
        connectedAt: '',
        lastError: '已启用飞书通道，但缺少 App ID 或 App Secret',
      };
      return getStatus();
    }

    status = {
      state: 'connecting',
      botName: '',
      botOpenId: '',
      connectedAt: '',
      lastError: '',
    };

    const domain = resolveDomain(feishu.domain);
    const nextClient = new sdk.Client({
      appId: feishu.appId,
      appSecret: feishu.appSecret,
      domain,
      loggerLevel: sdk.LoggerLevel.warn,
    });

    try {
      const info = await fetchBotInfo(nextClient);
      status.botName = info.botName;
      status.botOpenId = info.botOpenId;
    } catch (err) {
      status = {
        state: 'error',
        botName: '',
        botOpenId: '',
        connectedAt: '',
        lastError: `凭证校验失败: ${err instanceof Error ? err.message : String(err)}`,
      };
      return getStatus();
    }

    client = nextClient;

    const dispatcher = new sdk.EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        const message = data?.message || {};
        const sender = data?.sender || {};
        const messageId = String(message.message_id || '').trim();
        if (recordMessageId(messageId)) return;

        const evt = {
          messageId,
          chatId: String(message.chat_id || '').trim(),
          chatType: String(message.chat_type || '').trim(),
          rootId: String(message.root_id || '').trim(),
          parentId: String(message.parent_id || '').trim(),
          messageType: String(message.message_type || '').trim(),
          content: String(message.content || ''),
          mentions: Array.isArray(message.mentions) ? message.mentions : [],
          senderOpenId: String(sender?.sender_id?.open_id || '').trim(),
          senderType: String(sender?.sender_type || '').trim(),
        };

        Promise.resolve(onMessage?.(evt)).catch((err) => {
          logger?.error?.('[feishu] message handler failed:', err);
        });
      },
    });

    wsClient = new sdk.WSClient({
      appId: feishu.appId,
      appSecret: feishu.appSecret,
      domain,
      loggerLevel: sdk.LoggerLevel.warn,
      onReady: () => {
        status = {
          ...status,
          state: 'connected',
          connectedAt: new Date().toISOString(),
          lastError: '',
        };
      },
      onReconnecting: () => {
        status = {
          ...status,
          state: 'reconnecting',
        };
      },
      onReconnected: () => {
        status = {
          ...status,
          state: 'connected',
          connectedAt: new Date().toISOString(),
          lastError: '',
        };
      },
      onError: (err) => {
        status = {
          ...status,
          state: 'error',
          lastError: err instanceof Error ? err.message : String(err || 'WebSocket connection error'),
        };
      },
    });

    try {
      await wsClient.start({ eventDispatcher: dispatcher });
      // Ensure connected state if onReady fired synchronously or WS opened cleanly
      const wsStatus = wsClient.getConnectionStatus?.()?.state;
      if (wsStatus === 'connected' || status.state === 'connecting') {
        status = {
          ...status,
          state: 'connected',
          connectedAt: status.connectedAt || new Date().toISOString(),
          lastError: '',
        };
      }
    } catch (err) {
      status = {
        ...status,
        state: 'error',
        lastError: err instanceof Error ? err.message : String(err),
      };
    }

    return getStatus();
  }

  function ensureClient() {
    if (!client) {
      throw new Error('Feishu client is not connected');
    }
    return client;
  }

  async function replyCard(messageId, card) {
    const active = ensureClient();
    const res = await active.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(res.msg || `replyCard failed (${res.code})`);
    }
    return { messageId: String(res?.data?.message_id || '') };
  }

  async function sendCard(chatId, card) {
    const active = ensureClient();
    const res = await active.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(res.msg || `sendCard failed (${res.code})`);
    }
    return { messageId: String(res?.data?.message_id || '') };
  }

  async function patchCard(messageId, card) {
    if (!messageId) return;
    const active = ensureClient();
    const res = await active.im.message.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(card),
      },
    });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(res.msg || `patchCard failed (${res.code})`);
    }
  }

  async function replyText(messageId, text) {
    const active = ensureClient();
    const res = await active.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text: String(text || '') }),
      },
    });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      throw new Error(res.msg || `replyText failed (${res.code})`);
    }
    return { messageId: String(res?.data?.message_id || '') };
  }

  function getStatus() {
    const sdkState = wsClient?.getConnectionStatus?.()?.state;
    let mappedState = status.state;
    if (sdkState === 'connected') mappedState = 'connected';
    else if (sdkState === 'reconnecting') mappedState = 'reconnecting';
    else if (sdkState === 'failed') mappedState = 'error';
    return {
      ...status,
      state: mappedState,
    };
  }

  return {
    start,
    stop,
    testConnection,
    replyCard,
    sendCard,
    patchCard,
    replyText,
    getStatus,
  };
}
