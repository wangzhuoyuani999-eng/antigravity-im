function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseTelegramMessage(msg, { botId = '', botUsername = '' } = {}) {
  const rawText = String(msg?.text ?? msg?.caption ?? '').trim();
  const chatType = msg?.chat?.type === 'private' ? 'p2p' : 'group';

  const cleanUsername = String(botUsername || '')
    .trim()
    .replace(/^@/, '');
  let isMentioned = false;
  let text = rawText;

  if (botId && Number(msg?.reply_to_message?.from?.id) === Number(botId)) {
    isMentioned = true;
  }

  if (cleanUsername && rawText) {
    const escapedUser = escapeRegExp(cleanUsername);
    const cmdMentionRe = new RegExp(`^(/[a-zA-Z0-9_-]+)@${escapedUser}(?=\\s|$)`, 'i');
    if (cmdMentionRe.test(rawText)) {
      isMentioned = true;
      text = rawText.replace(cmdMentionRe, '$1');
    }
    const atRe = new RegExp(`@${escapedUser}(?=\\s|$|[,.:;!?])`, 'gi');
    if (atRe.test(text)) {
      isMentioned = true;
      text = text.replace(atRe, ' ');
    }
    text = text.replace(/\s+/g, ' ').trim();
  }

  return { text, chatType, isMentioned };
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

export function createTelegramChannel({
  fetchFn = globalThis.fetch,
  logger = console,
  pollTimeoutSec = 30,
  backoffBaseMs = 2000,
  backoffMaxMs = 15000,
} = {}) {
  const status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    botId: '',
    botUsername: '',
    botName: '',
    lastError: '',
    connectedAt: null,
  };

  let activeCreds = null; // { apiBaseUrl, botToken }
  let pollController = null;
  let pollLoopPromise = null;
  const seenMessageKeys = new Set();

  function rememberMessageKey(key) {
    if (!key) return true;
    if (seenMessageKeys.has(key)) return false;
    seenMessageKeys.add(key);
    if (seenMessageKeys.size > 1000) {
      const oldest = seenMessageKeys.values().next().value;
      if (oldest !== undefined) seenMessageKeys.delete(oldest);
    }
    return true;
  }

  async function callApi(
    apiBaseUrl,
    botToken,
    method,
    body = {},
    { timeoutMs = 15000, signal } = {}
  ) {
    const cleanBase = String(apiBaseUrl || 'https://api.telegram.org')
      .trim()
      .replace(/\/+$/, '');
    const url = `${cleanBase}/bot${botToken}/${method}`;
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
    const combinedSignal =
      signal && timeoutSignal
        ? AbortSignal.any([signal, timeoutSignal])
        : signal || timeoutSignal || undefined;

    let res;
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (err) {
      if (!signal?.aborted && timeoutSignal?.aborted) {
        const timeoutErr = new Error(`Telegram ${method} 请求超时`);
        timeoutErr.code = 'timeout';
        throw timeoutErr;
      }
      throw err;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
      const desc = data?.description || `HTTP ${res.status}`;
      const err = new Error(`Telegram ${method} 失败: ${desc}`);
      err.httpStatus = res.status;
      throw err;
    }
    return data.result;
  }

  function resolveConfig(config) {
    const tg = config?.telegram || {};
    return {
      enabled: Boolean(tg.enabled),
      botToken: String(tg.botToken || '').trim(),
      apiBaseUrl: String(tg.apiBaseUrl || 'https://api.telegram.org')
        .trim()
        .replace(/\/+$/, ''),
    };
  }

  async function testConnection(config) {
    const { apiBaseUrl, botToken } = resolveConfig(config);
    if (!botToken) {
      throw new Error('请填写 Telegram Bot Token');
    }
    const me = await callApi(apiBaseUrl, botToken, 'getMe', {});
    return {
      ok: true,
      botId: String(me?.id || ''),
      botUsername: String(me?.username || ''),
      botName: String(me?.first_name || me?.username || 'Telegram Bot'),
    };
  }

  async function stop() {
    const controller = pollController;
    const loop = pollLoopPromise;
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
    if (loop) {
      await loop.catch(() => {});
    }

    status.state = 'stopped';
    status.lastError = '';
    status.connectedAt = null;
    return getStatus();
  }

  async function runPollLoop(creds, controller, onMessage) {
    let offset = 0;
    let consecutiveErrors = 0;

    while (!controller.signal.aborted && activeCreds === creds) {
      try {
        let updates;
        try {
          updates = await callApi(
            creds.apiBaseUrl,
            creds.botToken,
            'getUpdates',
            {
              offset,
              timeout: pollTimeoutSec,
              allowed_updates: ['message'],
            },
            {
              timeoutMs: (pollTimeoutSec + 10) * 1000,
              signal: controller.signal,
            }
          );
        } catch (err) {
          if (err?.code === 'timeout' && !controller.signal.aborted) {
            updates = [];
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

        const list = Array.isArray(updates) ? updates : [];
        for (const update of list) {
          if (typeof update?.update_id === 'number' && update.update_id >= offset) {
            offset = update.update_id + 1;
          }
          const msg = update?.message;
          if (!msg || msg.from?.is_bot === true) continue;

          const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : '';
          const msgId = msg?.message_id !== undefined ? String(msg.message_id) : '';
          if (!chatId || !msgId) continue;

          if (!rememberMessageKey(`${chatId}:${msgId}`)) continue;

          const parsed = parseTelegramMessage(msg, {
            botId: status.botId,
            botUsername: status.botUsername,
          });
          if (!parsed.text) continue;

          Promise.resolve(
            onMessage?.({
              channel: 'telegram',
              messageId: msgId,
              chatType: parsed.chatType,
              chatId,
              threadId: msg.message_thread_id ? String(msg.message_thread_id) : '',
              senderId: msg.from?.id !== undefined ? String(msg.from.id) : '',
              senderUsername: String(msg.from?.username || ''),
              isMentioned: parsed.isMentioned,
              text: parsed.text,
              raw: msg,
            })
          ).catch((err) => {
            logger?.error?.('[telegram] failed to handle inbound message:', err);
          });
        }
      } catch (err) {
        if (controller.signal.aborted || activeCreds !== creds) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (err?.httpStatus === 401 || err?.httpStatus === 404) {
          status.state = 'error';
          status.lastError = msg;
          logger?.error?.('[telegram] fatal auth error, stopping poll loop:', msg);
          return;
        }
        consecutiveErrors += 1;
        status.state = 'reconnecting';
        status.lastError = msg;
        logger?.warn?.('[telegram] poll error, retrying:', msg);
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

    const creds = resolveConfig(config);
    if (!creds.enabled) {
      status.state = 'stopped';
      status.lastError = '';
      return getStatus();
    }

    if (!creds.botToken) {
      status.state = 'error';
      status.lastError = '请先填写 Telegram Bot Token';
      return getStatus();
    }

    status.state = 'connecting';
    status.lastError = '';

    try {
      const me = await callApi(creds.apiBaseUrl, creds.botToken, 'getMe', {});
      status.botId = String(me?.id || '');
      status.botUsername = String(me?.username || '');
      status.botName = String(me?.first_name || me?.username || 'Telegram Bot');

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
      logger?.error?.('[telegram] failed to start channel:', err);
      return getStatus();
    }
  }

  async function sendMessage(chatId, text, { replyToMessageId = '', messageThreadId = '' } = {}) {
    if (!activeCreds?.botToken) {
      throw new Error('Telegram 机器人尚未连接');
    }
    const cleanChatId = String(chatId || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanChatId || !cleanText) {
      throw new Error('chatId and text are required');
    }

    const body = {
      chat_id: cleanChatId,
      text: cleanText,
      ...(replyToMessageId ? { reply_to_message_id: Number(replyToMessageId) || replyToMessageId } : {}),
      ...(messageThreadId ? { message_thread_id: Number(messageThreadId) || messageThreadId } : {}),
    };
    const result = await callApi(activeCreds.apiBaseUrl, activeCreds.botToken, 'sendMessage', body);
    return { messageId: result?.message_id !== undefined ? String(result.message_id) : '' };
  }

  async function editMessage(chatId, messageId, text) {
    if (!activeCreds?.botToken) {
      throw new Error('Telegram 机器人尚未连接');
    }
    const cleanChatId = String(chatId || '').trim();
    const cleanMsgId = String(messageId || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanChatId || !cleanMsgId || !cleanText) {
      throw new Error('chatId, messageId, and text are required');
    }
    try {
      await callApi(activeCreds.apiBaseUrl, activeCreds.botToken, 'editMessageText', {
        chat_id: cleanChatId,
        message_id: Number(cleanMsgId) || cleanMsgId,
        text: cleanText,
      });
    } catch (err) {
      if (String(err?.message || '').toLowerCase().includes('message is not modified')) {
        return { messageId: cleanMsgId };
      }
      throw err;
    }
    return { messageId: cleanMsgId };
  }

  function getStatus() {
    return { ...status };
  }

  return {
    start,
    stop,
    testConnection,
    sendMessage,
    editMessage,
    getStatus,
  };
}
