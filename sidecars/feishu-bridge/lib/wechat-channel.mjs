import { randomUUID } from 'node:crypto';
import {
  buildWechatHeaders,
  DEFAULT_WECHAT_BASE_URL,
  normalizeWechatBaseUrl,
} from './wechat-qr.mjs';

const BASE_INFO = Object.freeze({
  channel_version: '2.4.6',
  bot_agent: 'AntigravityIM/0.1.0',
});

export function extractWechatMessageText(msg) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  for (const item of items) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') {
      const clean = item.text_item.text.trim();
      if (clean) return clean;
    }
    if (item?.type === 3 && typeof item.voice_item?.text === 'string') {
      const clean = item.voice_item.text.trim();
      if (clean) return clean;
    }
  }
  return '';
}

function sortMessages(msgs) {
  if (!Array.isArray(msgs) || msgs.length < 2) {
    return Array.isArray(msgs) ? msgs : [];
  }
  const sortField = ['seq', 'create_time_ms'].find((field) =>
    msgs.every((m) => {
      const v = m?.[field];
      return (
        (typeof v === 'number' && Number.isFinite(v)) ||
        (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)))
      );
    })
  );
  if (!sortField) return msgs;
  return msgs
    .map((m, idx) => ({ m, idx, order: Number(m[sortField]) }))
    .sort((a, b) => a.order - b.order || a.idx - b.idx)
    .map((entry) => entry.m);
}

function getProviderErrorCode(data) {
  if (!data || typeof data !== 'object') return '';
  for (const key of ['ret', 'errcode']) {
    const val = data[key];
    if (val !== undefined && val !== 0 && val !== '0') {
      return String(val);
    }
  }
  return '';
}

function waitAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createWechatChannel({
  fetchFn = globalThis.fetch,
  logger = console,
  pollTimeoutMs = 35000,
  backoffBaseMs = 2000,
  backoffMaxMs = 10000,
} = {}) {
  const status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    botName: '',
    botId: '',
    userId: '',
    baseUrl: '',
    lastError: '',
    connectedAt: null,
  };

  let activeCreds = null; // { baseUrl, botToken, botId, userId }
  let pollController = null;
  let pollLoopPromise = null;
  const contextTokens = new Map();
  const seenMessageIds = new Set();

  function rememberMessageId(key) {
    if (!key) return true;
    if (seenMessageIds.has(key)) return false;
    seenMessageIds.add(key);
    if (seenMessageIds.size > 1000) {
      const oldest = seenMessageIds.values().next().value;
      if (oldest !== undefined) seenMessageIds.delete(oldest);
    }
    return true;
  }

  async function postApi(baseUrl, endpoint, token, body = {}, { timeoutMs = 15000, signal } = {}) {
    const resolvedBaseUrl = normalizeWechatBaseUrl(baseUrl, DEFAULT_WECHAT_BASE_URL);
    const url = new URL(endpoint, resolvedBaseUrl);
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
    const combinedSignal =
      signal && timeoutSignal
        ? AbortSignal.any([signal, timeoutSignal])
        : signal || timeoutSignal || undefined;

    let res;
    try {
      res = await fetchFn(url.toString(), {
        method: 'POST',
        headers: buildWechatHeaders({ token, authenticated: true }),
        body: JSON.stringify({ ...body, base_info: BASE_INFO }),
        signal: combinedSignal,
      });
    } catch (err) {
      if (!signal?.aborted && timeoutSignal?.aborted) {
        const timeoutErr = new Error('微信服务请求超时');
        timeoutErr.code = 'timeout';
        throw timeoutErr;
      }
      throw err;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const httpErr = new Error(data?.errmsg || `微信服务请求失败 (HTTP ${res.status})`);
      httpErr.httpStatus = res.status;
      throw httpErr;
    }

    const providerCode = getProviderErrorCode(data);
    if (providerCode === '-14') {
      const staleErr = new Error('微信登录凭证已过期，请重新扫码连接');
      staleErr.code = 'stale-token';
      staleErr.providerCode = providerCode;
      throw staleErr;
    }
    if (providerCode) {
      const rejectedErr = new Error(
        data?.errmsg || `微信服务拒绝了请求 (code=${providerCode})`
      );
      rejectedErr.code = 'rejected';
      rejectedErr.providerCode = providerCode;
      throw rejectedErr;
    }

    return data || {};
  }

  function resolveWechatConfig(config) {
    const wx = config?.wechat || {};
    return {
      enabled: Boolean(wx.enabled),
      baseUrl: normalizeWechatBaseUrl(wx.baseUrl, DEFAULT_WECHAT_BASE_URL),
      botToken: String(wx.botToken || '').trim(),
      botId: String(wx.botId || '').trim(),
      userId: String(wx.userId || '').trim(),
    };
  }

  async function testConnection(config) {
    const { baseUrl, botToken, botId, userId } = resolveWechatConfig(config);
    if (!botToken) {
      throw new Error('请先扫码绑定微信或填写 Bot Token');
    }
    await postApi(baseUrl, 'ilink/bot/msg/notifystart', botToken, {}, { timeoutMs: 10000 });
    return {
      ok: true,
      botId,
      userId,
      baseUrl,
      botName: botId || '微信机器人',
    };
  }

  async function stop() {
    const controller = pollController;
    const loopPromise = pollLoopPromise;
    const prevCreds = activeCreds;

    pollController = null;
    pollLoopPromise = null;
    activeCreds = null;

    if (controller) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }
    if (loopPromise) {
      await loopPromise.catch(() => {});
    }
    if (prevCreds?.botToken) {
      try {
        await postApi(
          prevCreds.baseUrl,
          'ilink/bot/msg/notifystop',
          prevCreds.botToken,
          {},
          { timeoutMs: 5000 }
        );
      } catch {
        // Best-effort stop notification
      }
    }

    status.state = 'stopped';
    status.lastError = '';
    status.connectedAt = null;
    return getStatus();
  }

  async function runPollLoop(creds, controller, onMessage) {
    let updatesBuf = '';
    let consecutiveErrors = 0;

    while (!controller.signal.aborted && activeCreds === creds) {
      try {
        let data;
        try {
          data = await postApi(
            creds.baseUrl,
            'ilink/bot/getupdates',
            creds.botToken,
            { get_updates_buf: updatesBuf },
            { timeoutMs: pollTimeoutMs, signal: controller.signal }
          );
        } catch (err) {
          if (err?.code === 'timeout' && !controller.signal.aborted) {
            data = { ret: 0, msgs: [], get_updates_buf: updatesBuf };
          } else {
            throw err;
          }
        }

        if (controller.signal.aborted || activeCreds !== creds) return;

        consecutiveErrors = 0;
        status.state = 'connected';
        status.lastError = '';
        if (!status.connectedAt) {
          status.connectedAt = new Date().toISOString();
        }

        if (typeof data?.get_updates_buf === 'string' && data.get_updates_buf) {
          updatesBuf = data.get_updates_buf;
        }

        const msgs = sortMessages(data?.msgs);
        for (const msg of msgs) {
          if (Number(msg?.message_type) === 2) continue;
          const fromUserId = String(msg?.from_user_id || '').trim();
          if (!fromUserId || (creds.botId && fromUserId === creds.botId)) continue;

          const rawMsgId = String(
            msg?.message_id || msg?.msg_id || msg?.client_id || msg?.seq || ''
          ).trim();
          const dedupeKey = rawMsgId ? `${fromUserId}:${rawMsgId}` : '';
          if (dedupeKey && !rememberMessageId(dedupeKey)) continue;

          const ctxToken = String(msg?.context_token || '').trim();
          if (ctxToken) {
            contextTokens.set(fromUserId, ctxToken);
          }

          const text = extractWechatMessageText(msg);
          if (!text) continue;

          Promise.resolve(
            onMessage?.({
              channel: 'wechat',
              messageId: rawMsgId || randomUUID(),
              chatId: fromUserId,
              senderId: fromUserId,
              chatType: 'p2p',
              text,
              contextToken: ctxToken,
              raw: msg,
            })
          ).catch((err) => {
            logger?.error?.('[wechat] failed to handle inbound message:', err);
          });
        }
      } catch (err) {
        if (controller.signal.aborted || activeCreds !== creds) return;
        if (err?.code === 'stale-token') {
          status.state = 'error';
          status.lastError = err.message || '微信登录凭证已过期，请重新扫码连接';
          logger?.error?.('[wechat] stale token, stopping poll loop');
          return;
        }
        consecutiveErrors += 1;
        status.state = 'reconnecting';
        status.lastError = err instanceof Error ? err.message : String(err);
        logger?.warn?.('[wechat] poll error, retrying:', status.lastError);
        const delayMs = Math.min(backoffBaseMs * 2 ** (consecutiveErrors - 1), backoffMaxMs);
        try {
          await waitAbortable(delayMs, controller.signal);
        } catch {
          return;
        }
      }
    }
  }

  async function start(config, onMessage) {
    await stop();

    const creds = resolveWechatConfig(config);
    status.botId = creds.botId;
    status.userId = creds.userId;
    status.baseUrl = creds.baseUrl;
    status.botName = creds.botId || (creds.botToken ? '微信机器人' : '');

    if (!creds.enabled) {
      status.state = 'stopped';
      status.lastError = '';
      return getStatus();
    }

    if (!creds.botToken) {
      status.state = 'error';
      status.lastError = '请先扫码绑定微信或配置 Bot Token';
      return getStatus();
    }

    status.state = 'connecting';
    status.lastError = '';

    try {
      await postApi(
        creds.baseUrl,
        'ilink/bot/msg/notifystart',
        creds.botToken,
        {},
        { timeoutMs: 10000 }
      );
      const controller = new AbortController();
      activeCreds = creds;
      pollController = controller;
      status.state = 'connected';
      status.lastError = '';
      status.connectedAt = new Date().toISOString();
      pollLoopPromise = runPollLoop(creds, controller, onMessage);
      return getStatus();
    } catch (err) {
      status.state = 'error';
      status.lastError = err instanceof Error ? err.message : String(err);
      logger?.error?.('[wechat] failed to start channel:', err);
      return getStatus();
    }
  }

  async function replyText(toUserId, text, contextToken = '') {
    if (!activeCreds?.botToken) {
      throw new Error('微信机器人尚未连接');
    }
    const cleanToUserId = String(toUserId || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanToUserId || !cleanText) {
      throw new Error('toUserId and text are required');
    }

    const ctx = String(contextToken || '').trim() || contextTokens.get(cleanToUserId) || '';
    const clientId = `ag-wx-${randomUUID()}`;
    await postApi(
      activeCreds.baseUrl,
      'ilink/bot/sendmessage',
      activeCreds.botToken,
      {
        msg: {
          from_user_id: '',
          to_user_id: cleanToUserId,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          item_list: [{ type: 1, text_item: { text: cleanText } }],
          ...(ctx ? { context_token: ctx } : {}),
        },
      },
      { timeoutMs: 15000 }
    );
    return { clientId };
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
  };
}
