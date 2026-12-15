export function stripDiscordBotMention(text, botUserId = '') {
  let clean = String(text || '');
  if (botUserId) {
    const escaped = String(botUserId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(`<@!?${escaped}>`, 'gi'), ' ');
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

const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15); // 37377: GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
const USER_AGENT = 'DiscordBot (https://github.com/wangzhuoyuani999-eng/antigravity-im, 0.1.0)';

export function createDiscordChannel({
  fetchFn = globalThis.fetch,
  WebSocketClass = globalThis.WebSocket,
  apiBaseUrl = 'https://discord.com/api/v10',
  logger = console,
  connectTimeoutMs = 15000,
  backoffBaseMs = 2000,
  backoffMaxMs = 15000,
} = {}) {
  const status = {
    state: 'stopped', // stopped | connecting | connected | reconnecting | error
    botUserId: '',
    botUsername: '',
    botName: '',
    lastError: '',
    connectedAt: null,
  };

  let activeCreds = null; // { botToken }
  let activeWs = null;
  let heartbeatTimer = null;
  let stopController = null;
  let connectionGeneration = 0;
  const seenMessageIds = new Set();

  function rememberMessageId(id) {
    if (!id) return true;
    if (seenMessageIds.has(id)) return false;
    seenMessageIds.add(id);
    if (seenMessageIds.size > 1000) {
      const oldest = seenMessageIds.values().next().value;
      if (oldest !== undefined) seenMessageIds.delete(oldest);
    }
    return true;
  }

  async function callApi(method, path, botToken, body = undefined, { signal } = {}) {
    const cleanBase = String(apiBaseUrl || 'https://discord.com/api/v10').replace(/\/+$/, '');
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const timeoutSignal = AbortSignal.timeout(15000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetchFn(`${cleanBase}${cleanPath}`, {
      method,
      headers: {
        Authorization: `Bot ${botToken}`,
        'User-Agent': USER_AGENT,
        ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combinedSignal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.message || `HTTP ${res.status}`;
      const err = new Error(`Discord API ${cleanPath} 失败: ${msg}`);
      err.httpStatus = res.status;
      throw err;
    }
    return data || {};
  }

  function resolveConfig(config) {
    const dc = config?.discord || {};
    return {
      enabled: Boolean(dc.enabled),
      botToken: String(dc.botToken || '').trim(),
    };
  }

  async function testConnection(config) {
    const { botToken } = resolveConfig(config);
    if (!botToken) {
      throw new Error('请填写 Discord Bot Token');
    }
    const [me, gw] = await Promise.all([
      callApi('GET', '/users/@me', botToken),
      callApi('GET', '/gateway/bot', botToken),
    ]);
    if (!gw?.url) {
      throw new Error('Discord 未返回 Gateway WebSocket 地址');
    }
    const botUsername = String(me?.username || '').trim();
    const botName = String(me?.global_name || botUsername || 'Discord Bot').trim();
    return {
      ok: true,
      botUserId: String(me?.id || '').trim(),
      botUsername,
      botName,
    };
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function closeWs(ws) {
    clearHeartbeat();
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // Ignore close error
    }
  }

  function formatGatewayError(closeCode) {
    if (closeCode === 4004) {
      return 'Discord Bot Token 无效（4004），请检查并重新填写';
    }
    if (closeCode === 4013 || closeCode === 4014) {
      return `Discord Gateway Intents 未启用（${closeCode}），请在 Developer Portal 开启 MESSAGE CONTENT INTENT`;
    }
    return `Discord Gateway 已断开 (code=${closeCode})`;
  }

  async function openGatewaySession({
    creds,
    gen,
    controller,
    onMessage,
    waitForReady = false,
  }) {
    if (typeof WebSocketClass !== 'function') {
      throw new Error('当前 Node 运行环境不支持 WebSocket');
    }
    const gw = await callApi('GET', '/gateway/bot', creds.botToken, undefined, {
      signal: controller.signal,
    });
    const baseWsUrl = String(gw?.url || '').trim().replace(/\/+$/, '');
    if (!baseWsUrl.startsWith('wss://')) {
      throw new Error('Discord 未返回有效的 Gateway wss 地址');
    }
    if (controller.signal.aborted || gen !== connectionGeneration) {
      return;
    }

    const ws = new WebSocketClass(`${baseWsUrl}/?v=10&encoding=json`);
    activeWs = ws;
    let lastSeq = null;
    let readySettled = false;
    let resolveReady;
    let rejectReady;
    const readyPromise = waitForReady
      ? new Promise((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        })
      : Promise.resolve();

    const readyTimer = waitForReady
      ? setTimeout(() => {
          if (!readySettled) {
            readySettled = true;
            rejectReady(new Error('Discord Gateway 握手超时'));
          }
        }, connectTimeoutMs)
      : null;
    readyTimer?.unref?.();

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

      if (frame?.s !== undefined && frame?.s !== null) {
        lastSeq = frame.s;
      }

      const op = frame?.op;
      if (op === 10) {
        clearHeartbeat();
        const intervalMs = Math.max(5000, Number(frame?.d?.heartbeat_interval) || 41250);
        heartbeatTimer = setInterval(() => {
          if (gen !== connectionGeneration || activeWs !== ws) return;
          try {
            ws.send(JSON.stringify({ op: 1, d: lastSeq }));
          } catch {
            // Ignore heartbeat send error
          }
        }, intervalMs);
        heartbeatTimer.unref?.();

        try {
          ws.send(
            JSON.stringify({
              op: 2,
              d: {
                token: creds.botToken,
                intents: DISCORD_INTENTS,
                properties: {
                  os: process.platform,
                  browser: 'antigravity-im',
                  device: 'antigravity-im',
                },
              },
            })
          );
        } catch (err) {
          if (waitForReady && !readySettled) {
            readySettled = true;
            clearTimeout(readyTimer);
            rejectReady(err instanceof Error ? err : new Error(String(err)));
          }
        }
        return;
      }

      if (op === 1) {
        try {
          ws.send(JSON.stringify({ op: 1, d: lastSeq }));
        } catch {
          // Ignore heartbeat send error
        }
        return;
      }

      if (op === 7 || op === 9) {
        closeWs(ws);
        return;
      }

      if (op === 0 && frame?.t === 'READY') {
        const user = frame?.d?.user;
        if (user?.id) status.botUserId = String(user.id);
        if (user?.username) status.botUsername = String(user.username);
        if (user?.global_name || user?.username) {
          status.botName = String(user.global_name || user.username);
        }
        status.state = 'connected';
        status.lastError = '';
        status.connectedAt = new Date().toISOString();
        if (waitForReady && !readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          resolveReady();
        }
        return;
      }

      if (op === 0 && frame?.t === 'MESSAGE_CREATE') {
        const d = frame?.d;
        if (!d || d.author?.bot === true) return;
        const senderId = String(d.author?.id || '').trim();
        if (!senderId || (status.botUserId && senderId === status.botUserId)) return;

        const messageId = String(d.id || '').trim();
        if (messageId && !rememberMessageId(messageId)) return;

        const channelId = String(d.channel_id || '').trim();
        if (!channelId) return;

        const chatType = d.guild_id ? 'group' : 'p2p';
        const rawText = String(d.content || '');
        const mentions = Array.isArray(d.mentions) ? d.mentions : [];
        const isMentioned =
          mentions.some((m) => String(m?.id || '') === status.botUserId) ||
          Boolean(
            status.botUserId && new RegExp(`<@!?${status.botUserId}>`).test(rawText)
          );
        const text = stripDiscordBotMention(rawText, status.botUserId);
        if (!text) return;

        Promise.resolve(
          onMessage?.({
            channel: 'discord',
            messageId: messageId || `${channelId}:${Date.now()}`,
            chatType,
            chatId: channelId,
            guildId: d.guild_id ? String(d.guild_id) : '',
            senderId,
            senderUsername: String(d.author?.username || ''),
            isMentioned,
            text,
            raw: d,
          })
        ).catch((err) => {
          logger?.error?.('[discord] failed to handle inbound message:', err);
        });
      }
    });

    attachWsListener(ws, 'error', (err) => {
      if (gen !== connectionGeneration || activeWs !== ws) return;
      const msg = err?.message || 'Discord Gateway WebSocket 异常';
      status.lastError = msg;
      if (waitForReady && !readySettled) {
        readySettled = true;
        clearTimeout(readyTimer);
        rejectReady(new Error(msg));
      }
    });

    attachWsListener(ws, 'close', (closeEvt) => {
      if (gen !== connectionGeneration || activeWs !== ws) return;
      clearHeartbeat();
      activeWs = null;
      const code = Number(closeEvt?.code);
      const isFatal = code === 4004 || code === 4013 || code === 4014;
      if (isFatal) {
        const msg = formatGatewayError(code);
        status.state = 'error';
        status.lastError = msg;
        if (waitForReady && !readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          rejectReady(new Error(msg));
        }
        return;
      }

      if (waitForReady && !readySettled) {
        readySettled = true;
        clearTimeout(readyTimer);
        rejectReady(new Error('Discord Gateway 连接已关闭'));
        return;
      }
      if (!controller.signal.aborted) {
        void scheduleReconnect({ creds, gen, controller, onMessage });
      }
    });

    await readyPromise;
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
        await openGatewaySession({
          creds,
          gen,
          controller,
          onMessage,
          waitForReady: true,
        });
        return;
      } catch (err) {
        if (controller.signal.aborted || gen !== connectionGeneration) return;
        status.lastError = err instanceof Error ? err.message : String(err);
        if (status.state === 'error') {
          return;
        }
        logger?.warn?.('[discord] reconnect failed, retrying:', status.lastError);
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

    clearHeartbeat();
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

    const creds = resolveConfig(config);
    if (!creds.enabled) {
      status.state = 'stopped';
      status.lastError = '';
      return getStatus();
    }

    if (!creds.botToken) {
      status.state = 'error';
      status.lastError = '请先填写 Discord Bot Token';
      return getStatus();
    }

    status.state = 'connecting';
    status.lastError = '';

    const gen = ++connectionGeneration;
    const controller = new AbortController();
    stopController = controller;
    activeCreds = creds;

    try {
      const me = await callApi('GET', '/users/@me', creds.botToken, undefined, {
        signal: controller.signal,
      });
      if (gen !== connectionGeneration || controller.signal.aborted) {
        return getStatus();
      }
      status.botUserId = String(me?.id || '').trim();
      status.botUsername = String(me?.username || '').trim();
      status.botName = String(me?.global_name || me?.username || 'Discord Bot').trim();

      await openGatewaySession({
        creds,
        gen,
        controller,
        onMessage,
        waitForReady: true,
      });
      return getStatus();
    } catch (err) {
      if (gen !== connectionGeneration) return getStatus();
      closeWs(activeWs);
      activeWs = null;
      status.state = 'error';
      status.lastError = err instanceof Error ? err.message : String(err);
      logger?.error?.('[discord] failed to start channel:', err);
      return getStatus();
    }
  }

  async function sendMessage(channelId, content, { replyToMessageId = '' } = {}) {
    if (!activeCreds?.botToken) {
      throw new Error('Discord 机器人尚未连接');
    }
    const cleanChannel = String(channelId || '').trim();
    const cleanContent = String(content || '').trim();
    if (!cleanChannel || !cleanContent) {
      throw new Error('channelId and content are required');
    }
    const res = await callApi('POST', `/channels/${cleanChannel}/messages`, activeCreds.botToken, {
      content: cleanContent,
      allowed_mentions: { parse: [], replied_user: false },
      ...(replyToMessageId
        ? {
            message_reference: {
              message_id: String(replyToMessageId).trim(),
              channel_id: cleanChannel,
              fail_if_not_exists: false,
            },
          }
        : {}),
    });
    return { messageId: String(res?.id || '').trim() };
  }

  async function editMessage(channelId, messageId, content) {
    if (!activeCreds?.botToken) {
      throw new Error('Discord 机器人尚未连接');
    }
    const cleanChannel = String(channelId || '').trim();
    const cleanMessageId = String(messageId || '').trim();
    const cleanContent = String(content || '').trim();
    if (!cleanChannel || !cleanMessageId || !cleanContent) {
      throw new Error('channelId, messageId, and content are required');
    }
    const res = await callApi(
      'PATCH',
      `/channels/${cleanChannel}/messages/${cleanMessageId}`,
      activeCreds.botToken,
      { content: cleanContent }
    );
    return { messageId: String(res?.id || cleanMessageId).trim() };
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
