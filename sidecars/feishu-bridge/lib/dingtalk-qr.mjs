import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';

const DEFAULT_BASE_URL = 'https://oapi.dingtalk.com';
const REGISTRATION_SOURCE = 'DING_DWS_CLAW';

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

export function createDingtalkQrManager({
  fetchFn = globalThis.fetch,
  toSvgFn = defaultToSvg,
  onComplete,
  baseUrl = DEFAULT_BASE_URL,
  logger = console,
} = {}) {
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

  async function postJson(path, body, signal) {
    const timeoutSignal = AbortSignal.timeout(15000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetchFn(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object' || Number(data.errcode) !== 0) {
      const msg = data?.errmsg || `钉钉扫码接口请求失败 (HTTP ${res.status})`;
      throw new Error(msg);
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
      const initRes = await postJson(
        '/app/registration/init',
        { source: REGISTRATION_SOURCE },
        controller.signal
      );
      const nonce = String(initRes?.nonce || '').trim();
      if (!nonce) {
        throw new Error('钉钉初始化扫码未返回 nonce');
      }

      const beginRes = await postJson(
        '/app/registration/begin',
        { nonce },
        controller.signal
      );
      const deviceCode = String(beginRes?.device_code || '').trim();
      const url = String(beginRes?.verification_uri_complete || '').trim();
      if (!deviceCode || !url) {
        throw new Error('钉钉未返回有效的扫码授权链接');
      }

      const expiresInSec =
        Number.isFinite(Number(beginRes?.expires_in)) && Number(beginRes.expires_in) > 0
          ? Number(beginRes.expires_in)
          : 7200;
      const intervalMs =
        Number.isFinite(Number(beginRes?.interval)) && Number(beginRes.interval) > 0
          ? Number(beginRes.interval) * 1000
          : 5000;

      const svg = await toSvgFn(url);
      if (activeSessionId !== sessionId || controller.signal.aborted) {
        return getState();
      }

      const expiresAt = Date.now() + expiresInSec * 1000;
      current = {
        ...current,
        state: 'waiting',
        url,
        qrSvg: String(svg || ''),
        expiresAt,
        error: '',
      };

      const scheduleNext = () => {
        if (activeSessionId !== sessionId || controller.signal.aborted) return;
        pollTimer = setTimeout(runPoll, intervalMs);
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
          const pollRes = await postJson(
            '/app/registration/poll',
            { device_code: deviceCode },
            controller.signal
          );
          if (activeSessionId !== sessionId || controller.signal.aborted) return;

          const statusStr = String(pollRes?.status || '').trim().toUpperCase();
          if (statusStr === 'SUCCESS' && pollRes?.client_id && pollRes?.client_secret) {
            const clientId = String(pollRes.client_id).trim();
            const clientSecret = String(pollRes.client_secret).trim();
            current = {
              ...current,
              state: 'connecting',
              error: '',
            };
            const completeInfo = await onComplete?.({ clientId, clientSecret });
            if (activeSessionId !== sessionId) return;
            cleanupActive();
            current = {
              ...current,
              state: 'success',
              url: '',
              qrSvg: '',
              error: '',
              result: {
                clientId,
                botName: String(completeInfo?.botName || '').trim(),
              },
            };
            return;
          }

          if (statusStr === 'EXPIRED') {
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

          if (statusStr === 'FAIL') {
            cleanupActive();
            current = {
              ...current,
              state: 'error',
              url: '',
              qrSvg: '',
              error: String(pollRes?.fail_reason || '钉钉扫码授权失败'),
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
          logger?.error?.('[dingtalk-qr] poll failed:', err);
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
