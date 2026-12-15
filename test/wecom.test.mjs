import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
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
import { createRouter } from '../sidecars/feishu-bridge/lib/router.mjs';
import { BindingStore, makeChatKey } from '../sidecars/feishu-bridge/lib/store.mjs';
import { createWecomChannel } from '../sidecars/feishu-bridge/lib/wecom-channel.mjs';
import { createWecomQrManager } from '../sidecars/feishu-bridge/lib/wecom-qr.mjs';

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

test('config normalizes and masks wecom section without clobbering feishu, qq, dingtalk, or wechat', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-wc-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_1' },
      qq: { enabled: true, appId: '102000', appSecret: 'sec_qq_1' },
      dingtalk: { enabled: true, clientId: 'ding_1', clientSecret: 'sec_dt_1' },
      wechat: { enabled: true, botToken: 'wx_tok_1', botId: 'wx_bot_1' },
    });

    const afterWc = saveConfig(dir, {
      wecom: {
        enabled: true,
        botId: 'aib_wecom_1',
        secret: 'wc_super_secret_987654',
        allowUserIds: 'zhangsan, lisi',
      },
    });

    assert.equal(afterWc.feishu.appId, 'cli_feishu');
    assert.equal(afterWc.qq.appId, '102000');
    assert.equal(afterWc.dingtalk.clientId, 'ding_1');
    assert.equal(afterWc.wechat.botId, 'wx_bot_1');
    assert.equal(afterWc.wecom.enabled, true);
    assert.equal(afterWc.wecom.botId, 'aib_wecom_1');
    assert.equal(afterWc.wecom.secret, 'wc_super_secret_987654');
    assert.deepEqual(afterWc.wecom.allowUserIds, ['zhangsan', 'lisi']);

    const afterMasked = saveConfig(dir, {
      wecom: { enabled: true, botId: 'aib_wecom_1', secret: MASKED_SECRET_SENTINEL },
    });
    assert.equal(afterMasked.wecom.secret, 'wc_super_secret_987654');

    const masked = maskConfigForUi(loadConfig(dir));
    assert.equal(masked.wecom.secret, '');
    assert.equal(masked.wecom.hasSecret, true);
    assert.ok(masked.wecom.secretMasked.includes(MASKED_SECRET_SENTINEL));

    const afterClear = saveConfig(dir, {
      wecom: { clearSecret: true },
    });
    assert.equal(afterClear.wecom.secret, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createWecomQrManager handles generate->waiting->success without leaking secret, plus expired, fail, and cancel', async () => {
  let genSeq = 0;
  let pollCalls = 0;
  let completedPayload = null;

  const mgr = createWecomQrManager({
    pollIntervalMs: 10,
    toSvgFn: async (url) => `<svg data-wc="${url}"></svg>`,
    onComplete: async (payload) => {
      completedPayload = payload;
      return { botName: payload.botId };
    },
    fetchFn: async (url) => {
      if (url.includes('/ai/qc/generate')) {
        genSeq += 1;
        return new Response(
          JSON.stringify({
            data: {
              scode: `scode_${genSeq}`,
              auth_url: `https://work.weixin.qq.com/ai/qc/c?s=scode_${genSeq}`,
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/ai/qc/query_result')) {
        pollCalls += 1;
        if (genSeq === 1) {
          if (pollCalls === 1) {
            return new Response(JSON.stringify({ data: { status: 'waiting' } }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              data: {
                status: 'success',
                bot_info: {
                  botid: 'aib_qr_001',
                  secret: 'wecom_qr_super_secret',
                },
              },
            }),
            { status: 200 }
          );
        }
        if (genSeq === 2) {
          return new Response(JSON.stringify({ data: { status: 'expired' } }), { status: 200 });
        }
        if (genSeq === 3) {
          return new Response(JSON.stringify({ data: { status: 'fail' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { status: 'waiting' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const started = await mgr.start();
  assert.equal(started.state, 'waiting');
  assert.equal(started.url, 'https://work.weixin.qq.com/ai/qc/c?s=scode_1');
  assert.equal(started.qrSvg, '<svg data-wc="https://work.weixin.qq.com/ai/qc/c?s=scode_1"></svg>');

  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(completedPayload, {
    botId: 'aib_qr_001',
    secret: 'wecom_qr_super_secret',
  });
  const successState = mgr.getState();
  assert.equal(successState.state, 'success');
  assert.deepEqual(successState.result, { botId: 'aib_qr_001', botName: 'aib_qr_001' });
  assert.equal(JSON.stringify(successState).includes('wecom_qr_super_secret'), false);

  await mgr.start();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mgr.getState().state, 'expired');

  await mgr.start();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mgr.getState().state, 'error');

  await mgr.start();
  const cancelled = mgr.cancel();
  assert.equal(cancelled.state, 'cancelled');

  mgr.dispose();
});

test('createWecomChannel handles testConnection, authenticated, text/voice/mixed parsing, group @bot strip, dedupe, replyStream, sendMarkdown, and stop', async () => {
  const instances = [];
  const streamReplies = [];
  const proactiveMessages = [];

  class MockWSClient extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.isConnected = false;
      this.disconnected = false;
      instances.push(this);
    }
    connect() {
      queueMicrotask(() => {
        if (this.opts.secret !== 'good_wc_secret') {
          const err = new Error('invalid wecom credentials');
          err.code = 'WS_AUTH_FAILURE_EXHAUSTED';
          this.emit('error', err);
          return;
        }
        this.isConnected = true;
        this.emit('authenticated');
      });
      return this;
    }
    disconnect() {
      this.isConnected = false;
      this.disconnected = true;
    }
    async replyStream(frame, streamId, content, finish) {
      streamReplies.push({ method: 'replyStream', frame, streamId, content, finish });
      return { errcode: 0 };
    }
    async replyStreamNonBlocking(frame, streamId, content, finish) {
      streamReplies.push({ method: 'replyStreamNonBlocking', frame, streamId, content, finish });
      return { errcode: 0 };
    }
    async sendMessage(chatid, body) {
      proactiveMessages.push({ chatid, body });
      return { errcode: 0 };
    }
  }

  const channel = createWecomChannel({
    sdk: { WSClient: MockWSClient },
  });

  await assert.rejects(
    () =>
      channel.testConnection({
        wecom: { botId: 'aib_1', secret: 'wrong_secret' },
      }),
    /invalid wecom credentials/
  );

  const testOk = await channel.testConnection({
    wecom: { botId: 'aib_1', secret: 'good_wc_secret' },
  });
  assert.deepEqual(testOk, { ok: true, botId: 'aib_1', botName: 'aib_1' });

  const received = [];
  const startedStatus = await channel.start(
    { wecom: { enabled: true, botId: 'aib_1', secret: 'good_wc_secret' } },
    (evt) => received.push(evt)
  );
  assert.equal(startedStatus.state, 'connected');

  const activeWs = instances.at(-1);
  // Group text with @Bot mention
  activeWs.emit('message', {
    headers: { req_id: 'req_1' },
    body: {
      msgid: 'wc_msg_1',
      aibotid: 'aib_1',
      chattype: 'group',
      chatid: 'grp_001',
      from: { userid: 'zhangsan' },
      msgtype: 'text',
      text: { content: ' @AntigravityBot   hello wecom group ' },
    },
  });
  // Duplicate msgid ignored
  activeWs.emit('message', {
    headers: { req_id: 'req_dup' },
    body: {
      msgid: 'wc_msg_1',
      aibotid: 'aib_1',
      chattype: 'group',
      chatid: 'grp_001',
      from: { userid: 'zhangsan' },
      msgtype: 'text',
      text: { content: 'duplicate' },
    },
  });
  // Voice message
  activeWs.emit('message', {
    headers: { req_id: 'req_2' },
    body: {
      msgid: 'wc_msg_2',
      aibotid: 'aib_1',
      chattype: 'single',
      from: { userid: 'lisi' },
      msgtype: 'voice',
      voice: { content: 'voice transcript text' },
    },
  });
  // Mixed message
  activeWs.emit('message', {
    headers: { req_id: 'req_3' },
    body: {
      msgid: 'wc_msg_3',
      aibotid: 'aib_1',
      chattype: 'single',
      from: { userid: 'wangwu' },
      msgtype: 'mixed',
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: 'line 1' } },
          { msgtype: 'image', image: { url: 'https://example.com/a.png' } },
          { msgtype: 'text', text: { content: 'line 2' } },
        ],
      },
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(received.length, 3);
  assert.equal(received[0].chatType, 'group');
  assert.equal(received[0].chatId, 'grp_001');
  assert.equal(received[0].text, 'hello wecom group');
  assert.equal(received[1].chatType, 'p2p');
  assert.equal(received[1].chatId, 'lisi');
  assert.equal(received[1].text, 'voice transcript text');
  assert.equal(received[2].text, 'line 1\nline 2');

  await channel.replyStream(received[0].frame, 'st_1', 'final reply', true);
  assert.equal(streamReplies.length, 1);
  assert.equal(streamReplies[0].finish, true);

  await channel.sendMarkdown('lisi', 'proactive md');
  assert.equal(proactiveMessages.length, 1);
  assert.equal(proactiveMessages[0].chatid, 'lisi');
  assert.equal(proactiveMessages[0].body.msgtype, 'markdown');
  assert.equal(proactiveMessages[0].body.markdown.content, 'proactive md');

  await channel.stop();
  assert.equal(channel.getStatus().state, 'stopped');
  assert.equal(activeWs.disconnected, true);
});

test('router handles WeCom slash commands, PostToolUse progress stream, and Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-wc-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const streamCalls = [];
  const markdownCalls = [];

  const wecomChannel = {
    getStatus: () => ({ state: 'connected', botId: 'aib_e2e_1', botName: 'aib_e2e_1' }),
    replyStream: async (frame, streamId, content, finish) => {
      streamCalls.push({ kind: 'stream', frame, streamId, content, finish });
      return { errcode: 0 };
    },
    replyStreamNonBlocking: async (frame, streamId, content, finish) => {
      streamCalls.push({ kind: 'progress', frame, streamId, content, finish });
      return { errcode: 0 };
    },
    sendMarkdown: async (targetChatId, content) => {
      markdownCalls.push({ targetChatId, content });
      return { errcode: 0 };
    },
  };
  const feishuChannel = { getStatus: () => ({ state: 'stopped' }) };

  const convId = 'conv-wc-e2e-001';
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
      dingtalk: { enabled: false },
      wechat: { enabled: false },
      wecom: {
        enabled: true,
        allowUserIds: [],
        defaultModel: 'gemini-4-neon-high',
        turnTimeoutMs: 15000,
      },
    }),
    store,
    agyClient,
    feishuChannel,
    wecomChannel,
    getModelCatalog: async () => ({
      defaultModelId: 'gemini-4-neon-high',
      models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', isDefault: true }],
    }),
    appDataDir,
    pollIntervalMs: 60000,
    progressThrottleMs: 0,
    replyRetryCount: 2,
    replyRetryDelayMs: 20,
  });

  const hookServer = await startHookServer({
    dataDir,
    onHookEvent: router.onHookEvent,
  });

  try {
    const cmdFrame = { headers: { req_id: 'req_cmd' } };
    await router.handleIncomingWecomMessage({
      channel: 'wecom',
      messageId: 'wc_cmd_1',
      chatType: 'p2p',
      chatId: 'zhangsan',
      targetChatId: 'zhangsan',
      senderId: 'zhangsan',
      text: '/status',
      frame: cmdFrame,
    });
    assert.match(streamCalls[0].content, /企业微信通道/);
    assert.match(streamCalls[0].content, /aib_e2e_1/);
    assert.equal(streamCalls[0].finish, true);

    const turnFrame = { headers: { req_id: 'req_turn' } };
    const turnPromise = router.handleIncomingWecomMessage({
      channel: 'wecom',
      messageId: 'wc_in_1',
      chatType: 'p2p',
      chatId: 'zhangsan',
      targetChatId: 'zhangsan',
      senderId: 'zhangsan',
      text: 'hello from wecom',
      frame: turnFrame,
    });

    await new Promise((r) => setTimeout(r, 80));

    const toolHook = await runHookScript(
      {
        hookEventName: 'PostToolUse',
        conversationId: convId,
        toolCall: { name: 'read_file' },
      },
      dataDir
    );
    assert.equal(toolHook.code, 0);
    assert.ok(
      streamCalls.some(
        (c) => c.kind === 'progress' && c.finish === false && c.content.includes('read_file')
      )
    );

    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from wecom' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to wecom' }),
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
      store.get(makeChatKey({ channel: 'wecom', chatId: 'p2p:zhangsan' }))?.conversationId,
      convId
    );
    assert.ok(
      streamCalls.some(
        (c) => c.kind === 'stream' && c.finish === true && c.content === 'hello back to wecom'
      )
    );
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
