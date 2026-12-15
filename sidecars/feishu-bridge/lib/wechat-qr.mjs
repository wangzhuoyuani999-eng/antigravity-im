import { randomBytes, randomUUID } from 'node:crypto';
import QRCode from 'qrcode';

export const DEFAULT_WECHAT_BASE_URL = 'https://ilinkai.weixin.qq.com/';
const ILINK_APP_ID = 'bot';
const ILINK_APP_CLIENT_VERSION = String((2 << 16) | 1024 | 6);
const BOT_TYPE = '3';

function defaultToSvg(url) {
  return QRCode.toString(url, {
    type: 'svg',
    margin: 2,
    width: 220,
    color: {
      dark: '#0f172a',
      light: '#ffffff',
    },
  });
}

export function isTrustedWechatHost(hostname) {
  const clean = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  return (
    clean === 'weixin.qq.com' ||
    clean.endsWith('.weixin.qq.com') ||
    clean === 'wechat.com' ||
    clean.endsWith('.wechat.com')
  );
}

export function normalizeWechatBaseUrl(rawUrl, fallback = DEFAULT_WECHAT_BASE_URL) {
  const candidate = String(rawUrl || '').trim();
  const target = candidate || String(fallback || DEFAULT_WECHAT_BASE_URL).trim();
  const withScheme = /^https?:\/\//i.test(target) ? target : `https://${target}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('微信服务返回了无效的连接地址');
  }
  if (
    parsed.protocol !== 'https:' ||
    !isTrustedWechatHost(parsed.hostname) ||
    (parsed.port !== '' && parsed.port !== '443')
  ) {
    throw new Error('微信服务返回了不受信任的连接地址');
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname += '/';
  }
  return parsed.toString();
}

export function buildWechatHeaders({ token = '', authenticated = true } = {}) {
  const headers = {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': ILINK_APP_CLIENT_VERSION,
  };
  if (authenticated) {
    headers['content-type'] = 'application/json';
    headers.AuthorizationType = 'ilink_bot_token';
    headers['X-WECHAT-UIN'] = Buffer.from(
      String(randomBytes(4).readUInt32BE(0)),
      'utf8'
    ).toString('base64');
    const cleanToken = String(token || '').trim();
    if (cleanToken) {
      headers.Authorization = `Bearer ${cleanToken}`;
    }
  }
  return headers;
}

function validateQrContentUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) {
    throw new Error('微信服务未返回二维码链接');
  }
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('微信服务返回了无效的二维码链接');
  }
  if (parsed.protocol !== 'https:' || !isTrustedWechatHost(parsed.hostname)) {
    throw new Error('微信服务返回了不受信任的二维码链接');
  }
  return parsed.toString();
}

function getProviderErrorCode(data) {
  if (!data || typeof data !== 'object') return '';
  for (const key of ['errcode', 'ret']) {
    const val = data[key];
    if (val !== undefined && val !== 0 && val !== '0') {
      return String(val);
    }
  }
  return '';
}

function createInitialState() {
  return {
    sessionId: '',
    state: 'idle', // idle | starting | waiting | scanned | connecting | success | error | expired | cancelled
    url: '',
    qrSvg: '',
    expiresAt: 0,
    error: '',
    result: null,
  };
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

export function createWechatQrManager({
  fetchFn = globalThis.fetch,
  toSvgFn = defaultToSvg,
  onComplete,
  baseUrl = DEFAULT_WECHAT_BASE_URL,
  pollDelayMs = 800,
  pollTimeoutMs = 35000,
  expiresInMs = 300000,
  logger = console,
} = {}) {
  let current = createInitialState();
  let activeController = null;
  let activeSessionId = '';

  function getState() {
    return {
      ...current,
      result: current.result ? { ...current.result } : null,
    };
  }

  function cleanupActive() {
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // Ignore abort errors
      }
      activeController = null;
    }
  }

  async function requestQrInit(resolvedBaseUrl, localTokens, signal) {
    const timeoutSignal = AbortSignal.timeout(15000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const dedupedTokens = [...new Set((Array.isArray(localTokens) ? localTokens : []).map((t) => String(t || '').trim()).filter(Boolean))].slice(-10);
    const endpoint = new URL(`ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`, resolvedBaseUrl);
    const res = await fetchFn(endpoint.toString(), {
      method: 'POST',
      headers: buildWechatHeaders({ authenticated: true }),
      body: JSON.stringify({ local_token_list: dedupedTokens }),
      signal: combinedSignal,
    });
    const data = await res.json().catch(() => null);
    const providerCode = getProviderErrorCode(data);
    if (!res.ok || !data || typeof data !== 'object' || providerCode) {
      const detail = data?.errmsg || (providerCode ? `errcode=${providerCode}` : `HTTP ${res.status}`);
      throw new Error(`微信二维码申请失败 (${detail})`);
    }
    const qrcode = String(data.qrcode || '').trim();
    if (!qrcode) {
      throw new Error('微信服务未返回二维码令牌');
    }
    const qrcodeUrl = validateQrContentUrl(data.qrcode_img_content);
    return { qrcode, qrcodeUrl };
  }

  async function requestQrStatus(resolvedBaseUrl, qrcode, signal) {
    const timeoutSignal = AbortSignal.timeout(pollTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const endpoint = new URL(
      `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
      resolvedBaseUrl
    );
    try {
      const res = await fetchFn(endpoint.toString(), {
        method: 'GET',
        headers: buildWechatHeaders({ authenticated: false }),
        signal: combinedSignal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data !== 'object') {
        throw new Error(`微信扫码状态查询失败 (HTTP ${res.status})`);
      }
      return data;
    } catch (err) {
      if (!signal?.aborted && timeoutSignal.aborted) {
        return { status: 'wait' };
      }
      throw err;
    }
  }

  async function runPollLoop({
    sessionId,
    controller,
    initialBaseUrl,
    qrcode,
    expiresAt,
    addSelfToAllowlist,
  }) {
    let currentBaseUrl = initialBaseUrl;

    try {
      while (activeSessionId === sessionId && !controller.signal.aborted) {
        if (Date.now() >= expiresAt) {
          cleanupActive();
          current = {
            ...current,
            state: 'expired',
            url: '',
            qrSvg: '',
            error: '二维码已过期，请重新生成',
          };
          return;
        }

        const data = await requestQrStatus(currentBaseUrl, qrcode, controller.signal);
        if (activeSessionId !== sessionId || controller.signal.aborted) return;

        const statusStr = String(data?.status || '').trim();
        if (statusStr === 'wait') {
          if (current.state !== 'waiting') {
            current = { ...current, state: 'waiting' };
          }
        } else if (statusStr === 'scaned') {
          current = { ...current, state: 'scanned', error: '' };
        } else if (statusStr === 'scaned_but_redirect') {
          currentBaseUrl = normalizeWechatBaseUrl(data?.redirect_host, currentBaseUrl);
          current = { ...current, state: 'scanned', error: '' };
        } else if (statusStr === 'confirmed') {
          const botToken = String(data?.bot_token || '').trim();
          const botId = String(data?.ilink_bot_id || '').trim();
          const userId = String(data?.ilink_user_id || '').trim();
          if (!botToken || !botId || !userId) {
            throw new Error('微信授权成功，但返回的账号凭据不完整');
          }
          const finalBaseUrl = data?.baseurl
            ? normalizeWechatBaseUrl(data.baseurl, currentBaseUrl)
            : currentBaseUrl;
          current = {
            ...current,
            state: 'connecting',
            error: '',
          };
          const completeInfo = await onComplete?.({
            botToken,
            botId,
            userId,
            baseUrl: finalBaseUrl,
            addSelfToAllowlist,
          });
          if (activeSessionId !== sessionId) return;
          cleanupActive();
          current = {
            ...current,
            state: 'success',
            url: '',
            qrSvg: '',
            error: '',
            result: {
              botId,
              userId,
              botName: String(completeInfo?.botName || botId).trim(),
            },
          };
          return;
        } else if (statusStr === 'expired') {
          cleanupActive();
          current = {
            ...current,
            state: 'expired',
            url: '',
            qrSvg: '',
            error: '二维码已过期，请重新生成',
          };
          return;
        } else if (statusStr === 'need_verifycode' || statusStr === 'verify_code_blocked') {
          cleanupActive();
          current = {
            ...current,
            state: 'error',
            url: '',
            qrSvg: '',
            error: '当前微信账号需要额外安全验证，请稍后重试',
          };
          return;
        } else if (statusStr === 'binded_redirect') {
          cleanupActive();
          current = {
            ...current,
            state: 'error',
            url: '',
            qrSvg: '',
            error: '该微信账号已绑定其他会话且未返回新凭证，请重试或重新生成二维码',
          };
          return;
        } else {
          cleanupActive();
          current = {
            ...current,
            state: 'error',
            url: '',
            qrSvg: '',
            error: `微信返回未识别的扫码状态: ${statusStr || 'unknown'}`,
          };
          return;
        }

        await waitAbortable(pollDelayMs, controller.signal);
      }
    } catch (err) {
      if (activeSessionId !== sessionId) return;
      if (controller.signal.aborted || err?.name === 'AbortError') {
        current = {
          ...current,
          state: 'cancelled',
          url: '',
          qrSvg: '',
          error: '',
        };
        return;
      }
      cleanupActive();
      current = {
        ...current,
        state: 'error',
        url: '',
        qrSvg: '',
        error: err instanceof Error ? err.message : String(err),
      };
      logger?.error?.('[wechat-qr] poll failed:', err);
    }
  }

  async function start({ addSelfToAllowlist = false, localTokens = [] } = {}) {
    cleanupActive();

    const sessionId = randomUUID();
    const controller = new AbortController();
    activeSessionId = sessionId;
    activeController = controller;

    current = {
      sessionId,
      state: 'starting',
      url: '',
      qrSvg: '',
      expiresAt: 0,
      error: '',
      result: null,
    };

    try {
      const normalizedBaseUrl = normalizeWechatBaseUrl(baseUrl, DEFAULT_WECHAT_BASE_URL);
      const { qrcode, qrcodeUrl } = await requestQrInit(
        normalizedBaseUrl,
        localTokens,
        controller.signal
      );
      const svg = await toSvgFn(qrcodeUrl);
      if (activeSessionId !== sessionId || controller.signal.aborted) {
        return getState();
      }

      const expiresAt = Date.now() + expiresInMs;
      current = {
        ...current,
        state: 'waiting',
        url: qrcodeUrl,
        qrSvg: String(svg || ''),
        expiresAt,
        error: '',
      };

      void runPollLoop({
        sessionId,
        controller,
        initialBaseUrl: normalizedBaseUrl,
        qrcode,
        expiresAt,
        addSelfToAllowlist: Boolean(addSelfToAllowlist),
      });

      return getState();
    } catch (err) {
      if (activeSessionId !== sessionId) {
        return getState();
      }
      cleanupActive();
      const msg = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted) {
        current = {
          ...current,
          state: 'cancelled',
          url: '',
          qrSvg: '',
          error: '',
        };
      } else {
        current = {
          ...current,
          state: 'error',
          url: '',
          qrSvg: '',
          error: msg,
        };
      }
      throw err;
    }
  }

  function cancel() {
    cleanupActive();
    if (
      current.state === 'starting' ||
      current.state === 'waiting' ||
      current.state === 'scanned' ||
      current.state === 'connecting'
    ) {
      current = {
        ...current,
        state: 'cancelled',
        url: '',
        qrSvg: '',
        error: '',
      };
    }
    return getState();
  }

  function dispose() {
    cleanupActive();
  }

  return {
    start,
    cancel,
    getState,
    dispose,
  };
}
