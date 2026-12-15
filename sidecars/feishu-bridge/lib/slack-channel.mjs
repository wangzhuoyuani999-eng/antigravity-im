export function stripSlackBotMention(text, botUserId = '') {
  let clean = String(text || '');
  if (botUserId) {
    const escaped = String(botUserId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(`<@${escaped}(?:\\|[^>]*)?>`, 'gi'), ' ');
  }
  return clean.replace(/\s+/g, ' ').trim();
}

function attachWsListener(ws, eventName, handler) {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(eventName, handler);
    return;
  }
  if (typeof ws.on === 'function') {
    ws.on(eventName, handler);
  }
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

export function createSlackChannel({
  fetchFn = globalThis.fetch,
  WebSocketClass = globalThis.WebSocket,
  apiBaseUrl = 'https://slack.com/api',
  logger = console,
  connectTimeoutMs = 15000,
  backoffBaseMs = 2000,
  backoffMaxMs = 15000,
} = {}) {
  const status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    botUserId: '',
    botName: '',
    teamId: '',
    teamName: '',
    lastError: '',
    connectedAt: null,
  };

  let activeCreds = null; // { botToken, appToken }
  let activeWs = null;
  let stopController = null;
  let connectionGeneration = 0;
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

  async function callApi(method, token, body = undefined, { signal } = {}) {
    const cleanBase = String(apiBaseUrl || 'https://slack.com/api').replace(/\/+$/, '');
    const timeoutSignal = AbortSignal.timeout(15000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const init = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combinedSignal,
    };

    const res = await fetchFn(`${cleanBase}/${method}`, init);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
      const errCode = data?.error ? `: ${data.error}` : ` (HTTP ${res.status})`;
      const err = new Error(`Slack API ${method} 失败${errCode}`);
      err.slackError = data?.error || '';
      err.httpStatus = res.status;
      throw err;
    }
    return data;
  }

  function resolveCreds(config) {
    const sl = config?.slack || {};
    return {
      enabled: Boolean(sl.enabled),
      botToken: String(sl.botToken || '').trim(),
      appToken: String(sl.appToken || '').trim(),
    };
  }

  async function testConnection(config) {
    const { botToken, appToken } = resolveCreds(config);
    if (!botToken || !appToken) {
      throw new Error('请填写 Slack Bot Token (xoxb-) 和 App Token (xapp-)');
    }
    const [authInfo, openInfo] = await Promise.all([
      callApi('auth.test', botToken),
      callApi('apps.connections.open', appToken),
    ]);
    let wsUrl;
    try {
      wsUrl = new URL(openInfo?.url || '');
    } catch {
      wsUrl = null;
    }
    if (!wsUrl || wsUrl.protocol !== 'wss:') {
      throw new Error('Slack App Token 未返回有效的 Socket Mode wss 地址');
    }
    return {
      ok: true,
      botUserId: String(authInfo.user_id || '').trim(),
      botName: String(authInfo.user || authInfo.bot_id || 'Slack Bot').trim(),
      teamId: String(authInfo.team_id || '').trim(),
      teamName: String(authInfo.team || '').trim(),
    };
  }

  function closeWs(ws) {
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // Ignore close error
    }
  }

  async function openSocketSession({
    creds,
    gen,
    controller,
    onMessage,
    waitForHello = false,
  }) {
    if (typeof WebSocketClass !== 'function') {
      throw new Error('当前 Node 运行环境不支持 WebSocket');
    }
    const openInfo = await callApi('apps.connections.open', creds.appToken, undefined, {
      signal: controller.signal,
    });
    const wsUrl = String(openInfo?.url || '').trim();
    if (!wsUrl.startsWith('wss://')) {
      throw new Error('Slack Socket Mode 未返回有效的 wss 地址');
    }
    if (controller.signal.aborted || gen !== connectionGeneration) {
      return;
    }

    const ws = new WebSocketClass(wsUrl);
    activeWs = ws;

    let helloSettled = false;
    let resolveHello;
    let rejectHello;
    const helloPromise = waitForHello
      ? new Promise((res, rej) => {
          resolveHello = res;
          rejectHello = rej;
        })
      : Promise.resolve();

    const helloTimer = waitForHello
      ? setTimeout(() => {
          if (!helloSettled) {
            helloSettled = true;
            rejectHello(new Error('Slack Socket Mode 握手超时'));
          }
        }, connectTimeoutMs)
      : null;
    helloTimer?.unref?.();

    attachWsListener(ws, 'message', (rawEvt) => {
      if (gen !== connectionGeneration || activeWs !== ws) return;
      const rawText =
        typeof rawEvt === 'string'
          ? rawEvt
          : typeof rawEvt?.data === 'string'
            ? rawEvt.data
            : rawEvt?.data != null
              ? String(rawEvt.data)
              : '';
      if (!rawText) return;

      let frame;
      try {
        frame = JSON.parse(rawText);
      } catch {
        return;
      }

      if (frame?.envelope_id) {
        try {
          ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
        } catch {
          // Ignore ack send error
        }
      }

      if (frame?.type === 'hello') {
        status.state = 'connected';
        status.lastError = '';
        status.connectedAt = new Date().toISOString();
        if (waitForHello && !helloSettled) {
          helloSettled = true;
          clearTimeout(helloTimer);
          resolveHello();
        }
        return;
      }

      if (frame?.type === 'disconnect') {
        closeWs(ws);
        return;
      }

      if (frame?.type === 'events_api') {
        const event = frame?.payload?.event;
        if (!event || (event.type !== 'message' && event.type !== 'app_mention')) {
          return;
        }
        if (event.bot_id || (event.subtype && event.subtype !== '')) {
          return;
        }
        const senderId = String(event.user || '').trim();
        if (!senderId || (status.botUserId && senderId === status.botUserId)) {
          return;
        }

        const channelId = String(event.channel || '').trim();
        const ts = String(event.ts || '').trim();
        if (!channelId || !ts) return;

        const dedupeKey = `${channelId}:${ts}`;
        if (!rememberMessageKey(dedupeKey)) return;

        const chatType =
          event.channel_type === 'im' || channelId.startsWith('D') ? 'p2p' : 'group';
        const rawTextContent = String(event.text || '');
        const isMentioned =
          event.type === 'app_mention' ||
          Boolean(status.botUserId && rawTextContent.includes(`<@${status.botUserId}>`));
        const text = stripSlackBotMention(rawTextContent, status.botUserId);
        if (!text) return;

        Promise.resolve(
          onMessage?.({
            channel: 'slack',
            messageId: ts,
            chatType,
            chatId: channelId,
            threadTs: String(event.thread_ts || ts),
            senderId,
            isMentioned,
            text,
            raw: event,
          })
        ).catch((err) => {
          logger?.error?.('[slack] failed to handle inbound message:', err);
        });
      }
    });

    attachWsListener(ws, 'error', (err) => {
      if (gen !== connectionGeneration || activeWs !== ws) return;
      const msg = err?.message || 'Slack WebSocket 异常';
      status.lastError = msg;
      if (waitForHello && !helloSettled) {
        helloSettled = true;
        clearTimeout(helloTimer);
        rejectHello(new Error(msg));
      }
    });

    attachWsListener(ws, 'close', () => {
      if (gen !== connectionGeneration || activeWs !== ws) return;
      activeWs = null;
      if (waitForHello && !helloSettled) {
        helloSettled = true;
        clearTimeout(helloTimer);
        rejectHello(new Error('Slack Socket Mode 连接已关闭'));
        return;
      }
      if (!controller.signal.aborted) {
        void scheduleReconnect({ creds, gen, controller, onMessage });
      }
    });

    await helloPromise;
  }

  async function scheduleReconnect({ creds, gen, controller, onMessage }) {
    let attempt = 0;
    while (!controller.signal.aborted && gen === connectionGeneration && !activeWs) {
      attempt += 1;
      status.state = 'reconnecting';
      const delayMs = Math.min(backoffBaseMs * 2 ** (attempt - 1), backoffMaxMs);
      try {
        await waitAbortable(delayMs, controller.signal);
        if (controller.signal.aborted || gen !== connectionGeneration) return;
        await openSocketSession({
          creds,
          gen,
          controller,
          onMessage,
          waitForHello: true,
        });
        return;
      } catch (err) {
        if (controller.signal.aborted || gen !== connectionGeneration) return;
        status.lastError = err instanceof Error ? err.message : String(err);
        logger?.warn?.('[slack] reconnect failed, retrying:', status.lastError);
      }
    }
  }

  async function stop() {
    connectionGeneration += 1;
    const controller = stopController;
    const ws = activeWs;
    stopController = null;
    activeWs = null;
    activeCreds = null;

    if (controller) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }
    closeWs(ws);

    status.state = 'stopped';
    status.lastError = '';
    status.connectedAt = null;
    return getStatus();
  }

  async function start(config, onMessage) {
    await stop();

    const creds = resolveCreds(config);
    if (!creds.enabled) {
      status.state = 'stopped';
      status.lastError = '';
      return getStatus();
    }

    if (!creds.botToken || !creds.appToken) {
      status.state = 'error';
      status.lastError = '请先填写 Slack Bot Token 与 App Token';
      return getStatus();
    }

    status.state = 'connecting';
    status.lastError = '';

    const gen = ++connectionGeneration;
    const controller = new AbortController();
    stopController = controller;
    activeCreds = creds;

    try {
      const authInfo = await callApi('auth.test', creds.botToken, undefined, {
        signal: controller.signal,
      });
      if (gen !== connectionGeneration || controller.signal.aborted) {
        return getStatus();
      }
      status.botUserId = String(authInfo.user_id || '').trim();
      status.botName = String(authInfo.user || authInfo.bot_id || 'Slack Bot').trim();
      status.teamId = String(authInfo.team_id || '').trim();
      status.teamName = String(authInfo.team || '').trim();

      await openSocketSession({
        creds,
        gen,
        controller,
        onMessage,
        waitForHello: true,
      });
      return getStatus();
    } catch (err) {
      if (gen !== connectionGeneration) return getStatus();
      closeWs(activeWs);
      activeWs = null;
      status.state = 'error';
      status.lastError = err instanceof Error ? err.message : String(err);
      logger?.error?.('[slack] failed to start channel:', err);
      return getStatus();
    }
  }

  async function postMessage(channelId, text, { threadTs = '' } = {}) {
    if (!activeCreds?.botToken) {
      throw new Error('Slack 机器人尚未连接');
    }
    const cleanChannel = String(channelId || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanChannel || !cleanText) {
      throw new Error('channelId and text are required');
    }
    const res = await callApi('chat.postMessage', activeCreds.botToken, {
      channel: cleanChannel,
      text: cleanText,
      ...(threadTs ? { thread_ts: String(threadTs).trim() } : {}),
    });
    return { ts: String(res?.ts || '').trim() };
  }

  async function updateMessage(channelId, ts, text) {
    if (!activeCreds?.botToken) {
      throw new Error('Slack 机器人尚未连接');
    }
    const cleanChannel = String(channelId || '').trim();
    const cleanTs = String(ts || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanChannel || !cleanTs || !cleanText) {
      throw new Error('channelId, ts, and text are required');
    }
    const res = await callApi('chat.update', activeCreds.botToken, {
      channel: cleanChannel,
      ts: cleanTs,
      text: cleanText,
    });
    return { ts: String(res?.ts || cleanTs).trim() };
  }

  function getStatus() {
    return { ...status };
  }

  return {
    start,
    stop,
    testConnection,
    postMessage,
    updateMessage,
    getStatus,
  };
}
