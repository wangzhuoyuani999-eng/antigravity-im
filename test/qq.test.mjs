import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MASKED_SECRET_SENTINEL,
  loadConfig,
  maskConfigForUi,
  saveConfig,
} from '../sidecars/feishu-bridge/lib/config.mjs';
import { startHookServer } from '../sidecars/feishu-bridge/lib/hook-server.mjs';
import { createQqChannel } from '../sidecars/feishu-bridge/lib/qq-channel.mjs';
import { createQqQrManager } from '../sidecars/feishu-bridge/lib/qq-qr.mjs';
import { createRouter } from '../sidecars/feishu-bridge/lib/router.mjs';
import { BindingStore, makeChatKey } from '../sidecars/feishu-bridge/lib/store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = resolve(HERE, '..', 'hooks', 'on-event.mjs');

function runHookScript(payload, dataDir) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      env: { ...process.env, ANTIGRAVITY_IM_DATA_DIR: dataDir },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test('config normalizes and masks qq section independently without clobbering feishu', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-qq-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_999' },
    });

    const afterQq = saveConfig(dir, {
      qq: {
        enabled: true,
        appId: '102000111',
        appSecret: 'qq_secret_abc123',
        markdownSupport: true,
        allowOpenIds: 'user_a, user_b',
      },
    });

    assert.equal(afterQq.feishu.appId, 'cli_feishu');
    assert.equal(afterQq.feishu.appSecret, 'sec_feishu_999');
    assert.equal(afterQq.qq.enabled, true);
    assert.equal(afterQq.qq.appId, '102000111');
    assert.equal(afterQq.qq.appSecret, 'qq_secret_abc123');
    assert.equal(afterQq.qq.markdownSupport, true);
    assert.deepEqual(afterQq.qq.allowOpenIds, ['user_a', 'user_b']);

    const afterBlank = saveConfig(dir, {
      qq: { enabled: true, appId: '102000111', appSecret: MASKED_SECRET_SENTINEL },
    });
    assert.equal(afterBlank.qq.appSecret, 'qq_secret_abc123');

    const masked = maskConfigForUi(loadConfig(dir));
    assert.equal(masked.qq.appSecret, '');
    assert.equal(masked.qq.hasAppSecret, true);
    assert.ok(masked.qq.appSecretMasked.includes(MASKED_SECRET_SENTINEL));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createQqChannel handles testConnection, ready/message/dedupe, replyText, and stop', async () => {
  const sent = [];
  let botInstance = null;

  class MockTokenManager {
    async getAccessToken(appId, secret) {
      if (secret !== 'good_secret') throw new Error('invalid token');
      return `tok_${appId}`;
    }
  }

  class MockQQBot {
    constructor(opts) {
      this.opts = opts;
      this.handlers = new Map();
      this.stopped = false;
      botInstance = this;
    }
    use() {}
    on(evt, fn) {
      this.handlers.set(evt, fn);
    }
    async start(signal) {
      this.handlers.get('ready')?.({ user: { username: 'MyQQBot' } });
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
      });
    }
    stop() {
      this.stopped = true;
    }
    async sendText(target, content) {
      sent.push({ target, content });
      return { id: 'qq_out_1' };
    }
  }

  const channel = createQqChannel({
    sdk: {
      TokenManager: MockTokenManager,
      QQBot: MockQQBot,
      messageFilter: () => () => {},
      contentSanitizer: () => () => {},
    },
  });

  const testOk = await channel.testConnection({ qq: { appId: '1021', appSecret: 'good_secret' } });
  assert.deepEqual(testOk, { ok: true, appId: '1021' });

  const received = [];
  const status = await channel.start(
    { qq: { enabled: true, appId: '1021', appSecret: 'good_secret' } },
    (evt) => received.push(evt)
  );
  assert.equal(status.state, 'connected');
  assert.equal(status.botName, 'MyQQBot');

  const msgHandler = botInstance.handlers.get('message');
  await msgHandler({}, {
    kind: 'group',
    messageId: 'qq_msg_1',
    groupOpenid: 'grp_123',
    senderId: 'usr_456',
    senderName: 'Alice',
    content: '<@!bot_1> hello qq',
    replyTarget: { scope: 'group', targetId: 'grp_123', msgId: 'qq_msg_1' },
  });
  // Duplicate messageId should be ignored
  await msgHandler({}, {
    kind: 'group',
    messageId: 'qq_msg_1',
    groupOpenid: 'grp_123',
    senderId: 'usr_456',
    content: 'duplicate',
    replyTarget: { scope: 'group', targetId: 'grp_123', msgId: 'qq_msg_1' },
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(received.length, 1);
  assert.equal(received[0].channel, 'qq');
  assert.equal(received[0].chatType, 'group');
  assert.equal(received[0].chatId, 'grp_123');
  assert.equal(received[0].text, 'hello qq');

  await channel.replyText(received[0].replyTarget, 'hi back');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, 'hi back');

  await channel.stop();
  assert.equal(channel.getStatus().state, 'stopped');
  assert.equal(botInstance.stopped, true);
});

test('createQqQrManager handles waiting, onSuccess without leaking secret, and cancel', async () => {
  let callbacksRef = null;
  let stopped = false;

  const mgr = createQqQrManager({
    startQrConnectFn: (callbacks) => {
      callbacksRef = callbacks;
      callbacks.onQrDisplayed('https://q.qq.com/qr/test_1');
      return () => {
        stopped = true;
      };
    },
    toSvgFn: async (url) => `<svg data-qq="${url}"></svg>`,
    onComplete: async (payload) => {
      assert.deepEqual(payload, {
        appId: '102999',
        appSecret: 'qq_qr_secret_xyz',
        openId: 'qq_open_1',
        addSelfToAllowlist: true,
      });
      return { botName: 'QQ Bot' };
    },
  });

  const started = await mgr.start({ addSelfToAllowlist: true });
  assert.equal(started.state, 'waiting');
  assert.equal(started.url, 'https://q.qq.com/qr/test_1');
  assert.equal(started.qrSvg, '<svg data-qq="https://q.qq.com/qr/test_1"></svg>');

  callbacksRef.onSuccess([
    { appId: '102999', appSecret: 'qq_qr_secret_xyz', userOpenid: 'qq_open_1' },
  ]);
  await new Promise((r) => setTimeout(r, 30));

  const finalState = mgr.getState();
  assert.equal(finalState.state, 'success');
  assert.equal(finalState.qrSvg, '');
  assert.deepEqual(finalState.result, {
    appId: '102999',
    openId: 'qq_open_1',
    botName: 'QQ Bot',
  });
  assert.equal(JSON.stringify(finalState).includes('qq_qr_secret_xyz'), false);

  await mgr.start();
  const cancelled = mgr.cancel();
  assert.equal(stopped, true);
  assert.equal(cancelled.state, 'cancelled');
});

test('router handles QQ slash commands and end-to-end prompt/Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-qq-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const qqReplies = [];

  const qqChannel = {
    getStatus: () => ({ state: 'connected', appId: '1021', botName: 'QQTestBot' }),
    replyText: async (target, text) => {
      qqReplies.push({ target, text });
      return { id: `qq_out_${qqReplies.length}` };
    },
  };
  const feishuChannel = {
    getStatus: () => ({ state: 'stopped' }),
  };

  const convId = 'conv-qq-e2e-001';
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const transcriptFull = join(logsDir, 'transcript_full.jsonl');

  const agyClient = {
    isLsAvailable: () => true,
    createConversation: async ({ prompt }) => {
      writeFileSync(
        transcriptFull,
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: prompt }) + '\n',
        'utf8'
      );
      return { conversationId: convId, conversation: { id: convId } };
    },
    getConversation: async () => ({ id: convId, state: { runState: 'RUN_STATE_RUNNING' } }),
  };

  const router = createRouter({
    getConfig: () => ({
      feishu: { enabled: false },
      qq: { enabled: true, allowOpenIds: [], defaultModel: 'gemini-4-neon-high', turnTimeoutMs: 15000 },
    }),
    store,
    agyClient,
    feishuChannel,
    qqChannel,
    getModelCatalog: async () => ({
      defaultModelId: 'gemini-4-neon-high',
      models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', isDefault: true }],
    }),
    appDataDir,
    pollIntervalMs: 60000,
    replyRetryCount: 2,
    replyRetryDelayMs: 20,
  });

  const hookServer = await startHookServer({
    dataDir,
    onHookEvent: router.onHookEvent,
  });

  try {
    // 1. /status command on QQ
    await router.handleIncomingQqMessage({
      channel: 'qq',
      messageId: 'qq_cmd_1',
      chatType: 'c2c',
      chatId: 'user_qq_1',
      senderOpenId: 'user_qq_1',
      text: '/status',
      replyTarget: { scope: 'c2c', targetId: 'user_qq_1', msgId: 'qq_cmd_1' },
    });
    assert.match(qqReplies[0].text, /QQ 通道/);
    assert.match(qqReplies[0].text, /QQTestBot/);

    // 2. Normal QQ prompt -> Stop hook -> QQ text reply
    const turnPromise = router.handleIncomingQqMessage({
      channel: 'qq',
      messageId: 'qq_in_1',
      chatType: 'c2c',
      chatId: 'user_qq_1',
      senderOpenId: 'user_qq_1',
      text: 'hello from qq',
      replyTarget: { scope: 'c2c', targetId: 'user_qq_1', msgId: 'qq_in_1' },
    });

    await new Promise((r) => setTimeout(r, 80));
    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from qq' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to qq' }),
      ].join('\n') + '\n',
      'utf8'
    );

    const stopHook = await runHookScript(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        transcriptPath: transcriptFull,
      },
      dataDir
    );
    assert.equal(stopHook.code, 0);
    await turnPromise;

    assert.equal(store.get(makeChatKey({ channel: 'qq', chatId: 'c2c:user_qq_1' }))?.conversationId, convId);
    assert.ok(qqReplies.some((r) => r.text === 'hello back to qq'));
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('createQqChannel default SDK resolves ProtocolTokenManager and rejects missing credentials', async () => {
  const channel = createQqChannel();
  await assert.rejects(() => channel.testConnection({ qq: { appId: '', appSecret: '' } }), /App ID/);
  const res = await channel.start({ qq: { enabled: true, appId: '1021', appSecret: '' } });
  assert.equal(res.state, 'error');
});
