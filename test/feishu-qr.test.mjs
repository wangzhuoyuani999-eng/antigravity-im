import assert from 'node:assert/strict';
import test from 'node:test';
import { createFeishuQrManager } from '../sidecars/feishu-bridge/lib/feishu-qr.mjs';

test('QR start returns waiting state with url, qrSvg, and expiresAt', async () => {
  let resolveReg;
  const manager = createFeishuQrManager({
    registerAppFn: ({ onQRCodeReady }) => {
      onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/test1', expireIn: 300 });
      return new Promise((res) => {
        resolveReg = res;
      });
    },
    toSvgFn: async (url) => `<svg data-url="${url}"></svg>`,
  });

  const started = await manager.start({ domain: 'feishu' });
  assert.equal(started.state, 'waiting');
  assert.equal(started.domain, 'feishu');
  assert.equal(started.url, 'https://accounts.feishu.cn/qr/test1');
  assert.equal(started.qrSvg, '<svg data-url="https://accounts.feishu.cn/qr/test1"></svg>');
  assert.ok(started.expiresAt > Date.now());
  assert.ok(started.sessionId);

  manager.cancel();
  resolveReg?.({});
});

test('QR approval handles domain_switched, invokes onComplete, and never exposes appSecret', async () => {
  let completePayload = null;
  let settleReg;

  const manager = createFeishuQrManager({
    registerAppFn: ({ domain, onQRCodeReady, onStatusChange }) => {
      assert.equal(domain, 'accounts.feishu.cn');
      onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/test2', expireIn: 600 });
      return new Promise((res) => {
        settleReg = () => {
          onStatusChange?.({ status: 'domain_switched' });
          res({
            client_id: 'cli_qr_123',
            client_secret: 'sec_qr_super_secret',
            user_info: { open_id: 'ou_user_99', tenant_brand: 'lark' },
          });
        };
      });
    },
    toSvgFn: async () => '<svg></svg>',
    onComplete: async (payload) => {
      completePayload = payload;
      return { botName: 'QR Bot' };
    },
  });

  await manager.start({ domain: 'feishu', addSelfToAllowlist: true });
  settleReg();
  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(completePayload, {
    appId: 'cli_qr_123',
    appSecret: 'sec_qr_super_secret',
    domain: 'lark',
    openId: 'ou_user_99',
    addSelfToAllowlist: true,
  });

  const finalState = manager.getState();
  assert.equal(finalState.state, 'success');
  assert.equal(finalState.domain, 'lark');
  assert.equal(finalState.qrSvg, '');
  assert.equal(finalState.url, '');
  assert.deepEqual(finalState.result, {
    appId: 'cli_qr_123',
    domain: 'lark',
    openId: 'ou_user_99',
    botName: 'QR Bot',
  });
  assert.equal(JSON.stringify(finalState).includes('sec_qr_super_secret'), false);
});

test('QR cancel aborts polling and does not invoke onComplete', async () => {
  let completed = false;
  let capturedSignal = null;

  const manager = createFeishuQrManager({
    registerAppFn: ({ signal, onQRCodeReady }) => {
      capturedSignal = signal;
      onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/cancel', expireIn: 600 });
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          reject({ code: 'abort', description: 'Registration was aborted' });
        });
      });
    },
    toSvgFn: async () => '<svg></svg>',
    onComplete: async () => {
      completed = true;
    },
  });

  await manager.start();
  const cancelled = manager.cancel();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(capturedSignal.aborted, true);
  assert.equal(completed, false);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(manager.getState().state, 'cancelled');
});

test('QR expired_token and access_denied errors transition cleanly', async () => {
  let rejectReg;
  const manager = createFeishuQrManager({
    registerAppFn: ({ onQRCodeReady }) => {
      onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/err', expireIn: 600 });
      return new Promise((_, reject) => {
        rejectReg = reject;
      });
    },
    toSvgFn: async () => '<svg></svg>',
  });

  await manager.start();
  rejectReg({ code: 'expired_token', description: 'Polling timed out' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(manager.getState().state, 'expired');
  assert.match(manager.getState().error, /过期/);

  await manager.start();
  rejectReg({ code: 'access_denied', description: 'User denied' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(manager.getState().state, 'error');
  assert.match(manager.getState().error, /拒绝/);
});
