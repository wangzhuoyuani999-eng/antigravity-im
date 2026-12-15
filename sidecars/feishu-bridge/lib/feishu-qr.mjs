import { randomUUID } from 'node:crypto';
import * as lark from '@larksuiteoapi/node-sdk';
import QRCode from 'qrcode';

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
    state: 'idle', // idle | starting | waiting | domain_switched | connecting | success | error | expired | cancelled
    domain: 'feishu',
    url: '',
    qrSvg: '',
    expiresAt: 0,
    error: '',
    result: null,
  };
}

export function createFeishuQrManager({
  registerAppFn = lark.registerApp,
  toSvgFn = defaultToSvg,
  onComplete,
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

  async function start({
    domain = 'feishu',
    appName = 'Antigravity IM',
    appDesc = 'Google Antigravity AI Assistant',
    addSelfToAllowlist = false,
  } = {}) {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }

    const sessionId = randomUUID();
    const controller = new AbortController();
    activeSessionId = sessionId;
    activeController = controller;

    const normalizedDomain = String(domain || '').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu';
    const regDomain =
      normalizedDomain === 'lark' ? 'accounts.larksuite.com' : 'accounts.feishu.cn';

    current = {
      sessionId,
      state: 'starting',
      domain: normalizedDomain,
      url: '',
      qrSvg: '',
      expiresAt: 0,
      error: '',
      result: null,
    };

    let qrSettled = false;
    let resolveQrReady;
    let rejectQrReady;
    const qrReadyPromise = new Promise((res, rej) => {
      resolveQrReady = res;
      rejectQrReady = rej;
    });

    const regPromise = Promise.resolve().then(() =>
      registerAppFn({
        domain: regDomain,
        source: 'antigravity-im',
        signal: controller.signal,
        appPreset: {
          name: appName,
          desc: appDesc,
        },
        onQRCodeReady: ({ url, expireIn }) => {
          void (async () => {
            try {
              const svg = await toSvgFn(url);
              if (activeSessionId !== sessionId || controller.signal.aborted) {
                return;
              }
              const ttlSec = Number.isFinite(Number(expireIn)) && Number(expireIn) > 0
                ? Number(expireIn)
                : 600;
              current = {
                ...current,
                state: 'waiting',
                url: String(url || ''),
                qrSvg: String(svg || ''),
                expiresAt: Date.now() + ttlSec * 1000,
                error: '',
              };
              if (!qrSettled) {
                qrSettled = true;
                resolveQrReady(getState());
              }
            } catch (err) {
              if (!qrSettled) {
                qrSettled = true;
                rejectQrReady(err);
              }
            }
          })();
        },
        onStatusChange: (statusEvt) => {
          if (activeSessionId !== sessionId) return;
          if (statusEvt?.status === 'domain_switched') {
            current = {
              ...current,
              domain: 'lark',
              state: 'domain_switched',
            };
          }
        },
      })
    );

    regPromise
      .then(async (res) => {
        if (activeSessionId !== sessionId) return;
        const appId = String(res?.client_id || '').trim();
        const appSecret = String(res?.client_secret || '').trim();
        const userInfo = res?.user_info || {};
        const openId = String(userInfo?.open_id || '').trim();
        const effectiveDomain =
          String(userInfo?.tenant_brand || '').toLowerCase() === 'lark'
            ? 'lark'
            : current.domain;

        current = {
          ...current,
          domain: effectiveDomain,
          state: 'connecting',
          error: '',
        };

        const completeInfo = await onComplete?.({
          appId,
          appSecret,
          domain: effectiveDomain,
          openId,
          addSelfToAllowlist: Boolean(addSelfToAllowlist),
        });

        if (activeSessionId !== sessionId) return;
        if (activeController === controller) {
          activeController = null;
        }
        current = {
          ...current,
          domain: effectiveDomain,
          state: 'success',
          url: '',
          qrSvg: '',
          error: '',
          result: {
            appId,
            domain: effectiveDomain,
            openId,
            botName: String(completeInfo?.botName || '').trim(),
          },
        };
      })
      .catch((err) => {
        if (activeSessionId !== sessionId) return;
        if (activeController === controller) {
          activeController = null;
        }
        const code = String(err?.code || '').trim();
        const rawMsg = String(err?.description || err?.message || err || '未知错误');

        if (code === 'abort') {
          current = {
            ...current,
            state: 'cancelled',
            url: '',
            qrSvg: '',
            error: '',
          };
        } else if (code === 'expired_token') {
          current = {
            ...current,
            state: 'expired',
            url: '',
            qrSvg: '',
            error: '二维码已过期，请重新生成',
          };
        } else if (code === 'access_denied') {
          current = {
            ...current,
            state: 'error',
            url: '',
            qrSvg: '',
            error: '已在飞书端拒绝授权',
          };
        } else {
          current = {
            ...current,
            state: 'error',
            url: '',
            qrSvg: '',
            error: rawMsg,
          };
          logger?.error?.('[feishu-qr] registration failed:', err);
        }

        if (!qrSettled) {
          qrSettled = true;
          rejectQrReady(err instanceof Error ? err : new Error(rawMsg));
        }
      });

    return qrReadyPromise;
  }

  function cancel() {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    if (
      current.state === 'starting' ||
      current.state === 'waiting' ||
      current.state === 'domain_switched' ||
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
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  return {
    start,
    cancel,
    getState,
    dispose,
  };
}
