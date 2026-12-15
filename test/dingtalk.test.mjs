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
import { createDingtalkChannel } from '../sidecars/feishu-bridge/lib/dingtalk-channel.mjs';
import { createDingtalkQrManager } from '../sidecars/feishu-bridge/lib/dingtalk-qr.mjs';
import { startHookServer } from '../sidecars/feishu-bridge/lib/hook-server.mjs';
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

test('config normalizes and masks dingtalk section without clobbering feishu or qq', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-dt-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_1' },
      qq: { enabled: true, appId: '102000', appSecret: 'sec_qq_1' },
    });

    const afterDt = saveConfig(dir, {
      dingtalk: {
        enabled: true,
        clientId: 'ding_client_1',
        clientSecret: 'ding_secret_xyz999',
        allowUserIds: 'staff_1, staff_2',
      },
    });

    assert.equal(afterDt.feishu.appId, 'cli_feishu');
    assert.equal(afterDt.qq.appId, '102000');
    assert.equal(afterDt.dingtalk.enabled, true);
    assert.equal(afterDt.dingtalk.clientId, 'ding_client_1');
    assert.equal(afterDt.dingtalk.clientSecret, 'ding_secret_xyz999');
    assert.deepEqual(afterDt.dingtalk.allowUserIds, ['staff_1', 'staff_2']);

    const afterMasked = saveConfig(dir, {
      dingtalk: { enabled: true, clientId: 'ding_client_1', clientSecret: MASKED_SECRET_SENTINEL },
    });
    assert.equal(afterMasked.dingtalk.clientSecret, 'ding_secret_xyz999');

    const masked = maskConfigForUi(loadConfig(dir));
    assert.equal(masked.dingtalk.clientSecret, '');
    assert.equal(masked.dingtalk.hasClientSecret, true);
    assert.ok(masked.dingtalk.clientSecretMasked.includes(MASKED_SECRET_SENTINEL));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createDingtalkChannel handles testConnection, ACK, text/richText parsing, dedupe, replyMarkdown, and stop', async () => {
  const webhookPosts = [];
  const acks = [];
  let dwInstance = null;

  class MockDWClient {
    constructor(opts) {
      this.opts = opts;
      this.callbacks = new Map();
      this.connected = false;
      this.disconnected = false;
      dwInstance = this;
    }
    registerCallbackListener(topic, fn) {
      this.callbacks.set(topic, fn);
    }
    socketCallBackResponse(messageId, result) {
      acks.push({ messageId, result });
    }
    async connect() {
      this.connected = true;
    }
    disconnect() {
      this.connected = false;
      this.disconnected = true;
    }
  }

  const channel = createDingtalkChannel({
    sdk: {
      DWClient: MockDWClient,
      TOPIC_ROBOT: '/v1.0/im/bot/messages/get',
      EventAck: { SUCCESS: 'SUCCESS' },
    },
    fetchFn: async (url, init) => {
      if (url.includes('oauth2/accessToken')) {
        const body = JSON.parse(init.body);
        if (body.appSecret !== 'good_dt_secret') {
          return new Response(JSON.stringify({ message: 'bad secret' }), { status: 401 });
        }
        return new Response(JSON.stringify({ accessToken: 'tok_dt_1', expireIn: 7200 }), { status: 200 });
      }
      webhookPosts.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
    },
  });

  const testOk = await channel.testConnection({
    dingtalk: { clientId: 'ding_1', clientSecret: 'good_dt_secret' },
  });
  assert.deepEqual(testOk, { ok: true, clientId: 'ding_1' });

  const received = [];
  const status = await channel.start(
    { dingtalk: { enabled: true, clientId: 'ding_1', clientSecret: 'good_dt_secret' } },
    (evt) => received.push(evt)
  );
  assert.equal(status.state, 'connected');

  const cb = dwInstance.callbacks.get('/v1.0/im/bot/messages/get');
  await cb({
    headers: { messageId: 'hdr_1' },
    data: JSON.stringify({
      msgId: 'dt_msg_1',
      msgtype: 'text',
      text: { content: ' hello dingtalk ' },
      conversationType: '2',
      conversationId: 'cid_grp_1',
      senderStaffId: 'staff_abc',
      senderNick: 'Bob',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=1',
    }),
  });
  // Duplicate msgId ignored
  await cb({
    headers: { messageId: 'hdr_2' },
    data: JSON.stringify({
      msgId: 'dt_msg_1',
      msgtype: 'text',
      text: { content: 'dup' },
      conversationType: '2',
      conversationId: 'cid_grp_1',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=1',
    }),
  });
  // RichText message
  await cb({
    headers: { messageId: 'hdr_3' },
    data: JSON.stringify({
      msgId: 'dt_msg_2',
      msgtype: 'richText',
      content: { richText: [{ text: 'part1 ' }, { text: 'part2' }] },
      conversationType: '1',
      conversationId: 'cid_p2p_1',
      senderStaffId: 'staff_abc',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=2',
    }),
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(acks.length, 3);
  assert.equal(received.length, 2);
  assert.equal(received[0].chatType, 'group');
  assert.equal(received[0].text, 'hello dingtalk');
  assert.equal(received[1].chatType, 'p2p');
  assert.equal(received[1].text, 'part1 part2');

  await channel.replyMarkdown(received[0].sessionWebhook, { title: 'Test', text: '**ok**' });
  assert.equal(webhookPosts.length, 1);
  assert.equal(webhookPosts[0].body.msgtype, 'markdown');
  assert.equal(webhookPosts[0].body.markdown.text, '**ok**');

  await channel.stop();
  assert.equal(channel.getStatus().state, 'stopped');
  assert.equal(dwInstance.disconnected, true);
});

test('createDingtalkQrManager handles init/begin/poll WAITING->SUCCESS, EXPIRED, FAIL, and cancel', async () => {
  let pollCalls = 0;
  let completedPayload = null;

  const mgr = createDingtalkQrManager({
    toSvgFn: async (url) => `<svg data-dt="${url}"></svg>`,
    onComplete: async (payload) => {
      completedPayload = payload;
      return { botName: 'DT Bot' };
    },
    fetchFn: async (url) => {
      if (url.endsWith('/app/registration/init')) {
        return new Response(JSON.stringify({ errcode: 0, nonce: 'nonce_1' }), { status: 200 });
      }
      if (url.endsWith('/app/registration/begin')) {
        return new Response(
          JSON.stringify({
            errcode: 0,
            device_code: 'dev_1',
            verification_uri_complete: 'https://login.dingtalk.com/qr/dt_1',
            expires_in: 7200,
            interval: 0.01,
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/app/registration/poll')) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(JSON.stringify({ errcode: 0, status: 'WAITING' }), { status: 200 });
        }
        if (pollCalls === 2) {
          return new Response(
            JSON.stringify({
              errcode: 0,
              status: 'SUCCESS',
              client_id: 'ding_qr_id',
              client_secret: 'ding_qr_super_secret',
            }),
            { status: 200 }
          );
        }
        if (pollCalls === 3) {
          return new Response(JSON.stringify({ errcode: 0, status: 'EXPIRED' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ errcode: 0, status: 'FAIL', fail_reason: 'denied by user' }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const started = await mgr.start();
  assert.equal(started.state, 'waiting');
  assert.equal(started.url, 'https://login.dingtalk.com/qr/dt_1');
  assert.equal(started.qrSvg, '<svg data-dt="https://login.dingtalk.com/qr/dt_1"></svg>');

  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(completedPayload, {
    clientId: 'ding_qr_id',
    clientSecret: 'ding_qr_super_secret',
  });
  const successState = mgr.getState();
  assert.equal(successState.state, 'success');
  assert.deepEqual(successState.result, { clientId: 'ding_qr_id', botName: 'DT Bot' });
  assert.equal(JSON.stringify(successState).includes('ding_qr_super_secret'), false);

  await mgr.start();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mgr.getState().state, 'expired');

  await mgr.start();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mgr.getState().state, 'error');
  assert.equal(mgr.getState().error, 'denied by user');

  mgr.dispose();
});

test('router handles DingTalk slash commands and end-to-end prompt/Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-dt-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const dtMarkdownReplies = [];
  const dtTextReplies = [];

  const dingtalkChannel = {
    getStatus: () => ({ state: 'connected', clientId: 'ding_1', botName: 'DTTestBot' }),
    replyMarkdown: async (webhook, msg) => {
      dtMarkdownReplies.push({ webhook, msg });
      return { errcode: 0 };
    },
    replyText: async (webhook, text) => {
      dtTextReplies.push({ webhook, text });
      return { errcode: 0 };
    },
  };
  const feishuChannel = { getStatus: () => ({ state: 'stopped' }) };

  const convId = 'conv-dt-e2e-001';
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
      qq: { enabled: false },
      dingtalk: {
        enabled: true,
        allowUserIds: [],
        defaultModel: 'gemini-4-neon-high',
        turnTimeoutMs: 15000,
      },
    }),
    store,
    agyClient,
    feishuChannel,
    dingtalkChannel,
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
    await router.handleIncomingDingtalkMessage({
      channel: 'dingtalk',
      messageId: 'dt_cmd_1',
      chatType: 'p2p',
      chatId: 'cid_dt_1',
      senderId: 'staff_1',
      text: '/status',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=cmd',
    });
    assert.match(dtMarkdownReplies[0].msg.text, /钉钉通道/);
    assert.match(dtMarkdownReplies[0].msg.text, /DTTestBot/);

    const turnPromise = router.handleIncomingDingtalkMessage({
      channel: 'dingtalk',
      messageId: 'dt_in_1',
      chatType: 'p2p',
      chatId: 'cid_dt_1',
      senderId: 'staff_1',
      text: 'hello from dingtalk',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=turn',
    });

    await new Promise((r) => setTimeout(r, 80));
    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from dingtalk' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to dingtalk' }),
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

    assert.equal(
      store.get(makeChatKey({ channel: 'dingtalk', chatId: 'p2p:cid_dt_1' }))?.conversationId,
      convId
    );
    assert.ok(dtMarkdownReplies.some((r) => r.msg.text === 'hello back to dingtalk'));
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
