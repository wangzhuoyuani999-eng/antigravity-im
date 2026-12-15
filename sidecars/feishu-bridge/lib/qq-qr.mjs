import { randomUUID } from 'node:crypto';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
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
    state: 'idle', // idle | starting | waiting | connecting | success | error | expired | cancelled
    url: '',
    qrSvg: '',
    expiresAt: 0,
    error: '',
    result: null,
  };
}

export function createQqQrManager({
  startQrConnectFn = startQrConnect,
  toSvgFn = defaultToSvg,
  onComplete,
  logger = console,
} = {}) {
  let current = createInitialState();
  let activeController = null;
  let stopConnectFn = null;
  let activeSessionId = '';

  function getState() {
    return {
      ...current,
      result: current.result ? { ...current.result } : null,
    };
  }

  function cleanupActive() {
    if (stopConnectFn) {
      try {
        stopConnectFn();
      } catch {
        // Ignore stop errors
      }
      stopConnectFn = null;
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

  async function start({ addSelfToAllowlist = false } = {}) {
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

    let qrSettled = false;
    let resolveQrReady;
    let rejectQrReady;
    const qrReadyPromise = new Promise((res, rej) => {
      resolveQrReady = res;
      rejectQrReady = rej;
    });

    try {
      stopConnectFn = startQrConnectFn(
        {
          onQrDisplayed: (url) => {
            void (async () => {
              try {
                const svg = await toSvgFn(url);
                if (activeSessionId !== sessionId || controller.signal.aborted) {
                  return;
                }
                current = {
                  ...current,
                  state: 'waiting',
                  url: String(url || ''),
                  qrSvg: String(svg || ''),
                  expiresAt: Date.now() + 300000,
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
          onQrExpired: () => {
            if (activeSessionId !== sessionId || controller.signal.aborted) return;
            current = {
              ...current,
              error: '二维码已过期，正在自动刷新...',
            };
          },
          onSuccess: (credentials) => {
            void (async () => {
              if (activeSessionId !== sessionId) return;
              const first = Array.isArray(credentials) ? credentials[0] : credentials;
              const appId = String(first?.appId || '').trim();
              const appSecret = String(first?.appSecret || '').trim();
              const openId = String(first?.userOpenid || '').trim();

              if (!appId || !appSecret) {
                current = {
                  ...current,
                  state: 'error',
                  url: '',
                  qrSvg: '',
                  error: 'QQ 扫码返回凭据不完整',
                };
                return;
              }

              current = {
                ...current,
                state: 'connecting',
                error: '',
              };

              try {
                const completeInfo = await onComplete?.({
                  appId,
                  appSecret,
                  openId,
                  addSelfToAllowlist: Boolean(addSelfToAllowlist),
                });
                if (activeSessionId !== sessionId) return;
                if (activeController === controller) {
                  activeController = null;
                  stopConnectFn = null;
                }
                current = {
                  ...current,
                  state: 'success',
                  url: '',
                  qrSvg: '',
                  error: '',
                  result: {
                    appId,
                    openId,
                    botName: String(completeInfo?.botName || '').trim(),
                  },
                };
              } catch (err) {
                if (activeSessionId !== sessionId) return;
                if (activeController === controller) {
                  activeController = null;
                  stopConnectFn = null;
                }
                current = {
                  ...current,
                  state: 'error',
                  url: '',
                  qrSvg: '',
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            })();
          },
          onFailure: (err) => {
            if (activeSessionId !== sessionId) return;
            if (activeController === controller) {
              activeController = null;
              stopConnectFn = null;
            }
            const msg = String(err?.message || err || 'QQ 扫码连接失败');
            if (controller.signal.aborted || /cancel|abort/i.test(msg)) {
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
              logger?.error?.('[qq-qr] registration failed:', err);
            }
            if (!qrSettled) {
              qrSettled = true;
              rejectQrReady(err instanceof Error ? err : new Error(msg));
            }
          },
        },
        {
          displayQrCodeToConsole: false,
          signal: controller.signal,
          source: 'antigravity-im',
        }
      );
    } catch (err) {
      if (!qrSettled) {
        qrSettled = true;
        rejectQrReady(err);
      }
    }

    return qrReadyPromise;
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
