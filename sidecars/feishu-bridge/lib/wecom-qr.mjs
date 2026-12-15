import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';

const WECOM_QR_GENERATE_URL = 'https://work.weixin.qq.com/ai/qc/generate';
const WECOM_QR_POLL_URL = 'https://work.weixin.qq.com/ai/qc/query_result';

function detectPlatformCode() {
  if (process.platform === 'win32') return 2;
  if (process.platform === 'linux') return 3;
  return 1;
}

function validateWecomAuthUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'work.weixin.qq.com' &&
      (!parsed.port || parsed.port === '443')
    ) {
      return parsed.href;
    }
  } catch {
    // Ignore invalid URL
  }
  return '';
}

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

function createInitialState() {
  return {
    sessionId: '',
    state: 'idle', // idle | starting | waiting | connecting | success | error | expired | cancelled
    url: '',
    qrSvg: '',
    expiresAt: 0,
    error: '',
    result: null,
  };
}

export function createWecomQrManager({
  fetchFn = globalThis.fetch,
  toSvgFn = defaultToSvg,
  onComplete,
  source = 'antigravity-im',
  platform = detectPlatformCode(),
  pollIntervalMs = 3000,
  expiresInMs = 300000,
  logger = console,
} = {}) {
  const platCode = [1, 2, 3].includes(platform) ? platform : detectPlatformCode();
  let current = createInitialState();
  let activeController = null;
  let pollTimer = null;
  let activeSessionId = '';

  function getState() {
    return {
      ...current,
      result: current.result ? { ...current.result } : null,
    };
  }

  function cleanupActive() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // Ignore abort errors
      }
      activeController = null;
    }
  }

  async function getJson(url, signal) {
    const timeoutSignal = AbortSignal.timeout(10000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetchFn(url.toString(), {
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: combinedSignal,
    });
    if (!res.ok) {
      throw new Error(`企业微信扫码接口请求失败 (HTTP ${res.status})`);
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      throw new Error('企业微信扫码接口返回了无效响应');
    }
    return data;
  }

  async function start() {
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
      const genUrl = new URL(WECOM_QR_GENERATE_URL);
      genUrl.searchParams.set('source', source);
      genUrl.searchParams.set('plat', String(platCode));

      const genRes = await getJson(genUrl, controller.signal);
      const scode = String(genRes?.data?.scode || '').trim();
      const authUrl = validateWecomAuthUrl(genRes?.data?.auth_url);
      if (!scode || !authUrl) {
        throw new Error('企业微信未返回有效的扫码授权信息');
      }

      const svg = await toSvgFn(authUrl);
      if (activeSessionId !== sessionId || controller.signal.aborted) {
        return getState();
      }

      const expiresAt = Date.now() + expiresInMs;
      current = {
        ...current,
        state: 'waiting',
        url: authUrl,
        qrSvg: String(svg || ''),
        expiresAt,
        error: '',
      };

      const scheduleNext = () => {
        if (activeSessionId !== sessionId || controller.signal.aborted) return;
        pollTimer = setTimeout(runPoll, pollIntervalMs);
        pollTimer.unref?.();
      };

      const runPoll = async () => {
        if (activeSessionId !== sessionId || controller.signal.aborted) return;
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

        try {
          const pollUrl = new URL(WECOM_QR_POLL_URL);
          pollUrl.searchParams.set('scode', scode);
          const pollRes = await getJson(pollUrl, controller.signal);
          if (activeSessionId !== sessionId || controller.signal.aborted) return;

          const statusStr = String(pollRes?.data?.status || '').trim().toLowerCase();
          if (statusStr === 'success') {
            const botId = String(pollRes?.data?.bot_info?.botid || '').trim();
            const secret = String(pollRes?.data?.bot_info?.secret || '').trim();
            if (!botId || !secret) {
              throw new Error('企业微信授权成功，但未返回完整的 Bot ID 或 Secret');
            }
            current = {
              ...current,
              state: 'connecting',
              error: '',
            };
            const completeInfo = await onComplete?.({ botId, secret });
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
                botName: String(completeInfo?.botName || botId).trim(),
              },
            };
            return;
          }

          if (statusStr === 'expired' || statusStr === 'timeout') {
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

          if (statusStr === 'fail' || statusStr === 'failed' || statusStr === 'error') {
            cleanupActive();
            current = {
              ...current,
              state: 'error',
              url: '',
              qrSvg: '',
              error: '企业微信扫码授权失败，请重试',
            };
            return;
          }

          scheduleNext();
        } catch (err) {
          if (activeSessionId !== sessionId || controller.signal.aborted) return;
          cleanupActive();
          current = {
            ...current,
            state: 'error',
            url: '',
            qrSvg: '',
            error: err instanceof Error ? err.message : String(err),
          };
          logger?.error?.('[wecom-qr] poll failed:', err);
        }
      };

      scheduleNext();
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
