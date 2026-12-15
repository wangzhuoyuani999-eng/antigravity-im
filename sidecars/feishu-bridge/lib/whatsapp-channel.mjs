import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import QRCode from 'qrcode';

export function normalizeWhatsappNumber(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  const base = clean.split('@')[0].split(':')[0];
  const digits = base.replace(/\D+/g, '');
  return digits || base;
}

export function extractWhatsappMessageText(message) {
  let inner = message;
  if (inner && typeof inner === 'object') {
    for (let depth = 0; depth < 4; depth++) {
      if (inner.ephemeralMessage?.message) {
        inner = inner.ephemeralMessage.message;
      } else if (inner.viewOnceMessage?.message) {
        inner = inner.viewOnceMessage.message;
      } else if (inner.viewOnceMessageV2?.message) {
        inner = inner.viewOnceMessageV2.message;
      } else if (inner.documentWithCaptionMessage?.message) {
        inner = inner.documentWithCaptionMessage.message;
      } else {
        break;
      }
    }
  }
  if (!inner || typeof inner !== 'object') return '';
  const candidate =
    inner.conversation ??
    inner.extendedTextMessage?.text ??
    inner.imageMessage?.caption ??
    inner.videoMessage?.caption ??
    inner.documentMessage?.caption ??
    '';
  return String(candidate || '').trim();
}

function defaultToSvg(qrText) {
  return QRCode.toString(qrText, {
    type: 'svg',
    margin: 2,
    width: 220,
    color: {
      dark: '#0f172a',
      light: '#ffffff',
    },
  });
}

function createSilentBaileysLogger() {
  const noop = () => {};
  const logger = {
    level: 'silent',
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child() {
      return logger;
    },
  };
  return logger;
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

function createInitialQrState() {
  return {
    sessionId: '',
    state: 'idle', // idle | starting | waiting | success | error | cancelled
    qrSvg: '',
    expiresAt: 0,
    error: '',
    result: null,
  };
}

export function createWhatsappChannel({
  dataDir,
  sdk = null,
  toSvgFn = defaultToSvg,
  logger = console,
  backoffBaseMs = 2000,
  backoffMaxMs = 15000,
} = {}) {
  const authDir = join(String(dataDir || '.'), 'whatsapp-auth');

  function hasAuthFiles() {
    return existsSync(join(authDir, 'creds.json'));
  }

  const status = {
    state: 'stopped', // stopped | connecting | qr | connected | reconnecting | error
    phoneNumber: '',
    botName: '',
    jid: '',
    hasAuth: hasAuthFiles(),
    lastError: '',
    connectedAt: null,
  };

  let qrState = createInitialQrState();
  let activeSock = null;
  let stopController = null;
  let generation = 0;
  let activeOnMessage = null;
  let activeOnQrConnected = null;
  let baileysPromise = null;
  const sentMessageIds = new Set();
  const seenMessageIds = new Set();

  function rememberBounded(set, key) {
    if (!key) return true;
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > 1000) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    return true;
  }

  async function loadBaileys() {
    if (sdk) return sdk;
    if (!baileysPromise) {
      baileysPromise = import('@whiskeysockets/baileys');
    }
    return baileysPromise;
  }

  function closeSocket(sock) {
    if (!sock) return;
    try {
      sock.ev?.removeAllListeners?.('connection.update');
      sock.ev?.removeAllListeners?.('creds.update');
      sock.ev?.removeAllListeners?.('messages.upsert');
    } catch {
      // Ignore listener cleanup errors
    }
    try {
      sock.end?.(undefined);
    } catch {
      try {
        sock.ws?.close?.();
      } catch {
        // Ignore close error
      }
    }
  }

  async function connectSocket({ gen, controller, onMessage, allowQr }) {
    const mod = await loadBaileys();
    if (controller.signal.aborted || gen !== generation) return;

    const makeWASocket = mod?.makeWASocket || mod?.default?.default || mod?.default;
    const useMultiFileAuthState = mod?.useMultiFileAuthState || mod?.default?.useMultiFileAuthState;
    const DisconnectReason = mod?.DisconnectReason || mod?.default?.DisconnectReason;
    const fetchLatestBaileysVersion =
      mod?.fetchLatestBaileysVersion || mod?.default?.fetchLatestBaileysVersion;

    if (typeof makeWASocket !== 'function' || typeof useMultiFileAuthState !== 'function') {
      throw new Error('无法加载 @whiskeysockets/baileys');
    }

    mkdirSync(authDir, { recursive: true });
    const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
    if (controller.signal.aborted || gen !== generation) return;

    let version;
    if (typeof fetchLatestBaileysVersion === 'function') {
      try {
        const verInfo = await fetchLatestBaileysVersion();
        if (verInfo?.version) version = verInfo.version;
      } catch {
        // Use Baileys built-in default WA Web version if version probe fails
      }
    }
    if (controller.signal.aborted || gen !== generation) return;

    const sock = makeWASocket({
      auth: authState,
      ...(version ? { version } : {}),
      logger: createSilentBaileysLogger(),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      browser: ['Antigravity IM', 'Chrome', '1.0.0'],
    });
    activeSock = sock;

    sock.ev.on('creds.update', async () => {
      if (gen !== generation) return;
      try {
        await saveCreds();
        status.hasAuth = hasAuthFiles();
      } catch (err) {
        logger?.warn?.('[whatsapp] failed to save auth state:', err);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (gen !== generation || activeSock !== sock) return;

      if (update?.qr) {
        if (!allowQr && !hasAuthFiles()) {
          closeSocket(sock);
          activeSock = null;
          status.state = 'stopped';
          return;
        }
        try {
          const svg = await toSvgFn(update.qr);
          if (gen !== generation || activeSock !== sock) return;
          const sid = qrState.sessionId || randomUUID();
          status.state = 'qr';
          status.lastError = '';
          qrState = {
            sessionId: sid,
            state: 'waiting',
            qrSvg: String(svg || ''),
            expiresAt: Date.now() + 60000,
            error: '',
            result: null,
          };
        } catch (err) {
          logger?.error?.('[whatsapp] failed to encode QR SVG:', err);
        }
      }

      if (update?.connection === 'open') {
        const jid = String(sock.user?.id || '').trim();
        const phoneNumber = normalizeWhatsappNumber(jid);
        const botName = String(sock.user?.name || phoneNumber || 'WhatsApp').trim();
        status.jid = jid;
        status.phoneNumber = phoneNumber;
        status.botName = botName;
        status.hasAuth = hasAuthFiles() || Boolean(jid);
        status.state = 'connected';
        status.lastError = '';
        status.connectedAt = new Date().toISOString();

        if (qrState.sessionId && (qrState.state === 'starting' || qrState.state === 'waiting')) {
          const onConnected = activeOnQrConnected;
          activeOnQrConnected = null;
          qrState = {
            ...qrState,
            state: 'success',
            qrSvg: '',
            error: '',
            result: { phoneNumber, botName },
          };
          Promise.resolve(onConnected?.({ phoneNumber, botName })).catch(() => {});
        }
      }

      if (update?.connection === 'close') {
        closeSocket(sock);
        activeSock = null;
        if (controller.signal.aborted || gen !== generation) return;

        const statusCode = Number(update?.lastDisconnect?.error?.output?.statusCode);
        const loggedOutCode = Number(DisconnectReason?.loggedOut ?? 401);
        const restartRequiredCode = Number(DisconnectReason?.restartRequired ?? 515);

        if (statusCode === loggedOutCode) {
          rmSync(authDir, { recursive: true, force: true });
          status.hasAuth = false;
          status.jid = '';
          status.phoneNumber = '';
          status.botName = '';
          status.state = 'error';
          status.lastError = 'WhatsApp 已退出登录，请重新扫码连接';
          if (qrState.state === 'waiting' || qrState.state === 'starting') {
            qrState = {
              ...qrState,
              state: 'error',
              qrSvg: '',
              error: status.lastError,
            };
          }
          return;
        }

        const delayMs = statusCode === restartRequiredCode ? 500 : backoffBaseMs;
        void scheduleReconnect({ gen, controller, onMessage, allowQr, initialDelayMs: delayMs });
      }
    });

    sock.ev.on('messages.upsert', (upsert) => {
      if (gen !== generation || activeSock !== sock) return;
      if (upsert?.type && upsert.type !== 'notify') return;

      const list = Array.isArray(upsert?.messages) ? upsert.messages : [];
      for (const msg of list) {
        const remoteJid = String(msg?.key?.remoteJid || '').trim();
        if (!remoteJid || remoteJid === 'status@broadcast') continue;

        const messageId = String(msg?.key?.id || '').trim();
        if (messageId && sentMessageIds.has(messageId)) continue;
        if (messageId && !rememberBounded(seenMessageIds, `${remoteJid}:${messageId}`)) continue;

        const text = extractWhatsappMessageText(msg?.message);
        if (!text) continue;

        const chatType = remoteJid.endsWith('@g.us') ? 'group' : 'p2p';
        const remoteNumber = normalizeWhatsappNumber(remoteJid);
        const isSelfChat = Boolean(status.phoneNumber && remoteNumber === status.phoneNumber);
        const isFromMe = Boolean(msg?.key?.fromMe);
        if (isFromMe && !isSelfChat) continue;

        const senderJid =
          chatType === 'group' ? String(msg?.key?.participant || '').trim() : remoteJid;
        const senderId = normalizeWhatsappNumber(senderJid);

        Promise.resolve(
          onMessage?.({
            channel: 'whatsapp',
            messageId: messageId || `${remoteJid}:${Date.now()}`,
            chatType,
            chatId: remoteJid,
            senderId,
            senderJid,
            isFromMe,
            isSelfChat,
            text,
            raw: msg,
          })
        ).catch((err) => {
          logger?.error?.('[whatsapp] failed to handle inbound message:', err);
        });
      }
    });
  }

  async function scheduleReconnect({
    gen,
    controller,
    onMessage,
    allowQr,
    initialDelayMs = backoffBaseMs,
  }) {
    let attempt = 0;
    while (!controller.signal.aborted && gen === generation && !activeSock) {
      attempt += 1;
      if (status.state !== 'qr') {
        status.state = 'reconnecting';
      }
      const delayMs =
        attempt === 1
          ? initialDelayMs
          : Math.min(backoffBaseMs * 2 ** (attempt - 1), backoffMaxMs);
      try {
        await waitAbortable(delayMs, controller.signal);
        if (controller.signal.aborted || gen !== generation) return;
        await connectSocket({ gen, controller, onMessage, allowQr });
        return;
      } catch (err) {
        if (controller.signal.aborted || gen !== generation) return;
        status.lastError = err instanceof Error ? err.message : String(err);
        logger?.warn?.('[whatsapp] reconnect failed, retrying:', status.lastError);
      }
    }
  }

  async function stop() {
    generation += 1;
    const controller = stopController;
    const sock = activeSock;
    stopController = null;
    activeSock = null;
    activeOnQrConnected = null;

    if (controller) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }
    closeSocket(sock);

    status.state = 'stopped';
    status.lastError = '';
    status.connectedAt = null;
    status.hasAuth = hasAuthFiles();
    return getStatus();
  }

  async function start(config, onMessage, { allowQr = false, onQrConnected = null } = {}) {
    await stop();
    if (onMessage) {
      activeOnMessage = onMessage;
    }
    activeOnQrConnected = onQrConnected || null;

    const wa = config?.whatsapp || {};
    status.hasAuth = hasAuthFiles();

    if (!wa.enabled && !allowQr) {
      status.state = 'stopped';
      status.lastError = '';
      return getStatus();
    }

    if (!allowQr && !status.hasAuth) {
      status.state = 'stopped';
      status.lastError = '';
      return getStatus();
    }

    status.state = 'connecting';
    status.lastError = '';

    const gen = ++generation;
    const controller = new AbortController();
    stopController = controller;

    try {
      await connectSocket({
        gen,
        controller,
        onMessage: activeOnMessage,
        allowQr,
      });
      return getStatus();
    } catch (err) {
      if (gen !== generation) return getStatus();
      status.state = 'error';
      status.lastError = err instanceof Error ? err.message : String(err);
      logger?.error?.('[whatsapp] failed to start channel:', err);
      return getStatus();
    }
  }

  async function startQrLogin(config, onMessage, { onConnected } = {}) {
    qrState = {
      sessionId: randomUUID(),
      state: 'starting',
      qrSvg: '',
      expiresAt: 0,
      error: '',
      result: null,
    };
    await start(config, onMessage, { allowQr: true, onQrConnected: onConnected || null });
    if (status.state === 'error' && qrState.state === 'starting') {
      qrState = {
        ...qrState,
        state: 'error',
        error: status.lastError || '启动 WhatsApp 扫码失败',
      };
    }
    return getQrState();
  }

  async function cancelQrLogin() {
    if (status.state !== 'connected') {
      await stop();
    }
    if (qrState.state === 'starting' || qrState.state === 'waiting') {
      qrState = {
        ...qrState,
        state: 'cancelled',
        qrSvg: '',
        error: '',
      };
    }
    return getQrState();
  }

  async function logout() {
    const sock = activeSock;
    if (sock?.logout) {
      try {
        await sock.logout();
      } catch {
        // Ignore logout network error
      }
    }
    await stop();
    rmSync(authDir, { recursive: true, force: true });
    status.hasAuth = false;
    status.jid = '';
    status.phoneNumber = '';
    status.botName = '';
    status.lastError = '';
    qrState = createInitialQrState();
    return getStatus();
  }

  async function sendText(jid, text) {
    if (!activeSock || status.state !== 'connected') {
      throw new Error('WhatsApp 尚未连接');
    }
    const cleanJid = String(jid || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanJid || !cleanText) {
      throw new Error('jid and text are required');
    }
    const res = await activeSock.sendMessage(cleanJid, { text: cleanText });
    const messageId = String(res?.key?.id || '').trim();
    if (messageId) {
      rememberBounded(sentMessageIds, messageId);
    }
    return { messageId };
  }

  function getStatus() {
    return { ...status };
  }

  function getQrState() {
    return {
      ...qrState,
      result: qrState.result ? { ...qrState.result } : null,
    };
  }

  function dispose() {
    generation += 1;
    if (stopController) {
      try {
        stopController.abort();
      } catch {
        // Ignore abort errors
      }
      stopController = null;
    }
    closeSocket(activeSock);
    activeSock = null;
  }

  return {
    start,
    stop,
    startQrLogin,
    cancelQrLogin,
    logout,
    sendText,
    getStatus,
    getQrState,
    dispose,
  };
}
