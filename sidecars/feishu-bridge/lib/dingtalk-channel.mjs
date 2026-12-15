import * as dingtalkStream from 'dingtalk-stream';

const MAX_DEDUPE_IDS = 1000;
const DINGTALK_OAUTH_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken';

function extractDingtalkText(data) {
  const msgType = String(data?.msgtype || '').trim();
  if (msgType === 'text') {
    return String(data?.text?.content || '').trim();
  }
  if (msgType === 'richText') {
    const parts = Array.isArray(data?.content?.richText) ? data.content.richText : [];
    return parts
      .map((item) => (typeof item?.text === 'string' ? item.text : ''))
      .join('')
      .trim();
  }
  return '';
}

export function createDingtalkChannel({
  sdk = dingtalkStream,
  fetchFn = globalThis.fetch,
  logger = console,
} = {}) {
  let client = null;
  const seenMessageIds = new Set();

  let status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    clientId: '',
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
    const dt = config?.dingtalk || config || {};
    const clientId = String(dt.clientId || '').trim();
    const clientSecret = String(dt.clientSecret || '').trim();
    if (!clientId || !clientSecret) {
      throw new Error('请先填写钉钉 Client ID (AppKey) 和 Client Secret');
    }

    const res = await fetchFn(DINGTALK_OAUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
      signal: AbortSignal.timeout(10000),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.accessToken) {
      throw new Error(data?.message || data?.errmsg || `钉钉凭证校验失败 (HTTP ${res.status})`);
    }
    return {
      ok: true,
      clientId,
    };
  }

  async function stop() {
    if (client) {
      try {
        client.disconnect?.();
      } catch (err) {
        logger?.error?.('[dingtalk] disconnect error:', err);
      }
      client = null;
    }
    status = {
      ...status,
      state: 'stopped',
    };
  }

  async function start(config, onMessage) {
    await stop();
    const dt = config?.dingtalk || {};
    if (!dt.enabled) {
      status = {
        state: 'stopped',
        clientId: '',
        botName: '',
        connectedAt: '',
        lastError: '',
      };
      return getStatus();
    }

    const clientId = String(dt.clientId || '').trim();
    const clientSecret = String(dt.clientSecret || '').trim();
    if (!clientId || !clientSecret) {
      status = {
        state: 'error',
        clientId,
        botName: '',
        connectedAt: '',
        lastError: '已启用钉钉通道，但缺少 Client ID 或 Client Secret',
      };
      return getStatus();
    }

    status = {
      state: 'connecting',
      clientId,
      botName: '',
      connectedAt: '',
      lastError: '',
    };

    try {
      await testConnection({ dingtalk: { clientId, clientSecret } });
    } catch (err) {
      status = {
        state: 'error',
        clientId,
        botName: '',
        connectedAt: '',
        lastError: err instanceof Error ? err.message : String(err),
      };
      return getStatus();
    }

    const nextClient = new sdk.DWClient({
      clientId,
      clientSecret,
      keepAlive: true,
      debug: false,
    });

    const topicRobot = sdk.TOPIC_ROBOT || '/v1.0/im/bot/messages/get';
    const ackSuccess = sdk.EventAck?.SUCCESS || 'SUCCESS';

    nextClient.registerCallbackListener(topicRobot, async (res) => {
      const headerMsgId = String(res?.headers?.messageId || '').trim();
      if (headerMsgId) {
        try {
          nextClient.socketCallBackResponse(headerMsgId, { status: ackSuccess });
        } catch {
          // Best-effort ACK
        }
      }

      let payload = {};
      try {
        payload = typeof res?.data === 'string' ? JSON.parse(res.data) : res?.data || {};
      } catch {
        payload = {};
      }

      const msgId = String(payload?.msgId || headerMsgId || '').trim();
      if (recordMessageId(msgId)) return;

      const text = extractDingtalkText(payload);
      if (!text) return;

      const evt = {
        channel: 'dingtalk',
        messageId: msgId,
        chatType: String(payload?.conversationType || '') === '2' ? 'group' : 'p2p',
        chatId: String(payload?.conversationId || '').trim(),
        senderId: String(payload?.senderStaffId || payload?.senderId || '').trim(),
        senderNick: String(payload?.senderNick || '').trim(),
        text,
        sessionWebhook: String(payload?.sessionWebhook || '').trim(),
        robotCode: String(payload?.robotCode || '').trim(),
      };

      Promise.resolve(onMessage?.(evt)).catch((err) => {
        logger?.error?.('[dingtalk] message handler failed:', err);
      });
    });

    client = nextClient;

    try {
      await nextClient.connect();
      if (!nextClient.connected && nextClient.socket && typeof nextClient.socket.once === 'function') {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000);
          timer.unref?.();
          nextClient.socket.once('open', () => {
            clearTimeout(timer);
            resolve();
          });
          nextClient.socket.once('error', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      status = {
        ...status,
        state: nextClient.connected || !nextClient.socket ? 'connected' : 'connecting',
        clientId,
        botName: `DingTalk Bot (${clientId})`,
        connectedAt: new Date().toISOString(),
        lastError: '',
      };
    } catch (err) {
      status = {
        state: 'error',
        clientId,
        botName: '',
        connectedAt: '',
        lastError: err instanceof Error ? err.message : String(err),
      };
    }

    return getStatus();
  }

  async function postWebhook(sessionWebhook, body) {
    if (!sessionWebhook) {
      throw new Error('DingTalk sessionWebhook is missing');
    }
    const res = await fetchFn(sessionWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (typeof data?.errcode === 'number' && data.errcode !== 0)) {
      throw new Error(data?.errmsg || `DingTalk webhook reply failed (HTTP ${res.status})`);
    }
    return data;
  }

  async function replyMarkdown(sessionWebhook, { title = 'Antigravity 回复', text = '' } = {}) {
    return postWebhook(sessionWebhook, {
      msgtype: 'markdown',
      markdown: {
        title: String(title || 'Antigravity'),
        text: String(text || ''),
      },
    });
  }

  async function replyText(sessionWebhook, text) {
    return postWebhook(sessionWebhook, {
      msgtype: 'text',
      text: {
        content: String(text || ''),
      },
    });
  }

  function getStatus() {
    let mappedState = status.state;
    if (client) {
      if (client.connected) mappedState = 'connected';
      else if (client.reconnecting) mappedState = 'reconnecting';
    }
    return {
      ...status,
      state: mappedState,
    };
  }

  return {
    start,
    stop,
    testConnection,
    replyMarkdown,
    replyText,
    getStatus,
  };
}
