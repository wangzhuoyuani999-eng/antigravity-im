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
import { createRouter } from '../sidecars/feishu-bridge/lib/router.mjs';
import { BindingStore, makeChatKey } from '../sidecars/feishu-bridge/lib/store.mjs';
import { createWechatChannel } from '../sidecars/feishu-bridge/lib/wechat-channel.mjs';
import { createWechatQrManager } from '../sidecars/feishu-bridge/lib/wechat-qr.mjs';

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

test('config normalizes and masks wechat section without clobbering feishu, qq, or dingtalk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-wx-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_1' },
      qq: { enabled: true, appId: '102000', appSecret: 'sec_qq_1' },
      dingtalk: { enabled: true, clientId: 'ding_1', clientSecret: 'sec_dt_1' },
    });

    const afterWx = saveConfig(dir, {
      wechat: {
        enabled: true,
        botToken: 'wx_secret_token_987654',
        botId: 'bot_wx_1@im.bot',
        userId: 'user_wx_1@im.wechat',
        baseUrl: 'https://shanghai.ilinkai.weixin.qq.com',
        allowUserIds: 'user_wx_1@im.wechat, user_wx_2@im.wechat',
      },
    });

    assert.equal(afterWx.feishu.appId, 'cli_feishu');
    assert.equal(afterWx.qq.appId, '102000');
    assert.equal(afterWx.dingtalk.clientId, 'ding_1');
    assert.equal(afterWx.wechat.enabled, true);
    assert.equal(afterWx.wechat.botToken, 'wx_secret_token_987654');
    assert.equal(afterWx.wechat.botId, 'bot_wx_1@im.bot');
    assert.equal(afterWx.wechat.userId, 'user_wx_1@im.wechat');
    assert.equal(afterWx.wechat.baseUrl, 'https://shanghai.ilinkai.weixin.qq.com/');
    assert.deepEqual(afterWx.wechat.allowUserIds, ['user_wx_1@im.wechat', 'user_wx_2@im.wechat']);

    const afterMasked = saveConfig(dir, {
      wechat: { enabled: true, botToken: MASKED_SECRET_SENTINEL },
    });
    assert.equal(afterMasked.wechat.botToken, 'wx_secret_token_987654');

    const masked = maskConfigForUi(loadConfig(dir));
    assert.equal(masked.wechat.botToken, '');
    assert.equal(masked.wechat.hasBotToken, true);
    assert.ok(masked.wechat.botTokenMasked.includes(MASKED_SECRET_SENTINEL));

    const afterClear = saveConfig(dir, {
      wechat: { clearBotToken: true },
    });
    assert.equal(afterClear.wechat.botToken, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createWechatQrManager handles wait->scaned->redirect->confirmed without leaking botToken, plus expired and cancel', async () => {
  let qrSeq = 0;
  let pollCalls = 0;
  let completedPayload = null;
  const pollUrls = [];

  const mgr = createWechatQrManager({
    pollDelayMs: 10,
    toSvgFn: async (url) => `<svg data-wx="${url}"></svg>`,
    onComplete: async (payload) => {
      completedPayload = payload;
      return { botName: payload.botId };
    },
    fetchFn: async (url) => {
      if (url.includes('ilink/bot/get_bot_qrcode')) {
        qrSeq += 1;
        return new Response(
          JSON.stringify({
            ret: 0,
            qrcode: `qr_tok_${qrSeq}`,
            qrcode_img_content: `https://liteapp.weixin.qq.com/q/${qrSeq}`,
          }),
          { status: 200 }
        );
      }
      if (url.includes('ilink/bot/get_qrcode_status')) {
        pollUrls.push(url);
        pollCalls += 1;
        if (qrSeq === 1) {
          if (pollCalls === 1) {
            return new Response(JSON.stringify({ status: 'wait' }), { status: 200 });
          }
          if (pollCalls === 2) {
            return new Response(JSON.stringify({ status: 'scaned' }), { status: 200 });
          }
          if (pollCalls === 3) {
            return new Response(
              JSON.stringify({
                status: 'scaned_but_redirect',
                redirect_host: 'sz.ilinkai.weixin.qq.com',
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              status: 'confirmed',
              bot_token: 'super_secret_wx_bot_token',
              ilink_bot_id: 'wx_bot_id_1',
              ilink_user_id: 'wx_user_id_1',
              baseurl: 'https://sz.ilinkai.weixin.qq.com/',
            }),
            { status: 200 }
          );
        }
        if (qrSeq === 2) {
          return new Response(JSON.stringify({ status: 'expired' }), { status: 200 });
        }
        return new Response(JSON.stringify({ status: 'wait' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const started = await mgr.start({ addSelfToAllowlist: true, localTokens: ['old_tok'] });
  assert.equal(started.state, 'waiting');
  assert.equal(started.url, 'https://liteapp.weixin.qq.com/q/1');
  assert.equal(started.qrSvg, '<svg data-wx="https://liteapp.weixin.qq.com/q/1"></svg>');

  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(completedPayload, {
    botToken: 'super_secret_wx_bot_token',
    botId: 'wx_bot_id_1',
    userId: 'wx_user_id_1',
    baseUrl: 'https://sz.ilinkai.weixin.qq.com/',
    addSelfToAllowlist: true,
  });
  assert.ok(pollUrls.some((u) => u.startsWith('https://sz.ilinkai.weixin.qq.com/')));

  const successState = mgr.getState();
  assert.equal(successState.state, 'success');
  assert.deepEqual(successState.result, {
    botId: 'wx_bot_id_1',
    userId: 'wx_user_id_1',
    botName: 'wx_bot_id_1',
  });
  assert.equal(JSON.stringify(successState).includes('super_secret_wx_bot_token'), false);

  await mgr.start();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mgr.getState().state, 'expired');

  await mgr.start();
  const cancelled = mgr.cancel();
  assert.equal(cancelled.state, 'cancelled');

  mgr.dispose();
});

test('createWechatChannel handles testConnection, getupdates polling, context_token, dedupe, replyText, and stop', async () => {
  let getUpdatesCall = 0;
  const sentMessages = [];
  const notifyStops = [];

  const channel = createWechatChannel({
    pollTimeoutMs: 5000,
    backoffBaseMs: 20,
    backoffMaxMs: 40,
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body || '{}');
      if (url.endsWith('ilink/bot/msg/notifystart')) {
        if (init.headers.Authorization !== 'Bearer valid_wx_tok') {
          return new Response(JSON.stringify({ errcode: -14, errmsg: 'stale' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      if (url.endsWith('ilink/bot/msg/notifystop')) {
        notifyStops.push(body);
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      if (url.endsWith('ilink/bot/getupdates')) {
        getUpdatesCall += 1;
        if (getUpdatesCall === 1) {
          assert.equal(body.get_updates_buf, '');
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: 'cursor_1',
              msgs: [
                {
                  message_id: 'wx_out_1',
                  message_type: 2,
                  from_user_id: 'bot_wx_1',
                  item_list: [{ type: 1, text_item: { text: 'ignore bot echo' } }],
                },
                {
                  message_id: 'wx_in_1',
                  seq: 2,
                  message_type: 1,
                  from_user_id: 'wx_user_1',
                  context_token: 'ctx_tok_user1',
                  item_list: [{ type: 1, text_item: { text: ' hello wechat ' } }],
                },
                {
                  message_id: 'wx_in_1',
                  seq: 2,
                  message_type: 1,
                  from_user_id: 'wx_user_1',
                  context_token: 'ctx_tok_user1',
                  item_list: [{ type: 1, text_item: { text: 'dup ignored' } }],
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (getUpdatesCall === 2) {
          assert.equal(body.get_updates_buf, 'cursor_1');
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: 'cursor_2',
              msgs: [
                {
                  message_id: 'wx_voice_1',
                  seq: 3,
                  message_type: 1,
                  from_user_id: 'wx_user_1',
                  context_token: 'ctx_tok_user1_v2',
                  item_list: [{ type: 3, voice_item: { text: 'voice transcript' } }],
                },
              ],
            }),
            { status: 200 }
          );
        }
        return await new Promise((resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        });
      }
      if (url.endsWith('ilink/bot/sendmessage')) {
        sentMessages.push({ url, headers: init.headers, body });
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  await assert.rejects(
    () =>
      channel.testConnection({
        wechat: { botToken: 'bad_tok', botId: 'bot_wx_1' },
      }),
    /已过期/
  );

  const testOk = await channel.testConnection({
    wechat: { botToken: 'valid_wx_tok', botId: 'bot_wx_1', userId: 'wx_user_1' },
  });
  assert.equal(testOk.ok, true);
  assert.equal(testOk.botId, 'bot_wx_1');

  const received = [];
  const startedStatus = await channel.start(
    {
      wechat: {
        enabled: true,
        botToken: 'valid_wx_tok',
        botId: 'bot_wx_1',
        userId: 'wx_user_1',
      },
    },
    (evt) => received.push(evt)
  );
  assert.equal(startedStatus.state, 'connected');

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(received.length, 2);
  assert.equal(received[0].text, 'hello wechat');
  assert.equal(received[0].contextToken, 'ctx_tok_user1');
  assert.equal(received[1].text, 'voice transcript');
  assert.equal(received[1].contextToken, 'ctx_tok_user1_v2');

  await channel.replyText('wx_user_1', 'pong from antigravity');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].headers.AuthorizationType, 'ilink_bot_token');
  assert.equal(sentMessages[0].headers.Authorization, 'Bearer valid_wx_tok');
  assert.equal(sentMessages[0].body.msg.to_user_id, 'wx_user_1');
  assert.equal(sentMessages[0].body.msg.context_token, 'ctx_tok_user1_v2');
  assert.equal(sentMessages[0].body.msg.item_list[0].text_item.text, 'pong from antigravity');

  await channel.stop();
  assert.equal(channel.getStatus().state, 'stopped');
  assert.equal(notifyStops.length, 1);
});

test('router handles WeChat slash commands and end-to-end prompt/Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-wx-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const wxReplies = [];

  const wechatChannel = {
    getStatus: () => ({ state: 'connected', botId: 'bot_wx_1', botName: 'bot_wx_1' }),
    replyText: async (toUserId, text, contextToken) => {
      wxReplies.push({ toUserId, text, contextToken });
      return { clientId: 'cid_1' };
    },
  };
  const feishuChannel = { getStatus: () => ({ state: 'stopped' }) };

  const convId = 'conv-wx-e2e-001';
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
      wechat: {
        enabled: true,
        allowUserIds: [],
        defaultModel: 'gemini-4-neon-high',
        turnTimeoutMs: 15000,
      },
    }),
    store,
    agyClient,
    feishuChannel,
    wechatChannel,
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
    await router.handleIncomingWechatMessage({
      channel: 'wechat',
      messageId: 'wx_cmd_1',
      chatType: 'p2p',
      chatId: 'wx_user_abc',
      senderId: 'wx_user_abc',
      text: '/status',
      contextToken: 'ctx_cmd_1',
    });
    assert.match(wxReplies[0].text, /微信通道/);
    assert.match(wxReplies[0].text, /bot_wx_1/);
    assert.equal(wxReplies[0].contextToken, 'ctx_cmd_1');

    const turnPromise = router.handleIncomingWechatMessage({
      channel: 'wechat',
      messageId: 'wx_in_1',
      chatType: 'p2p',
      chatId: 'wx_user_abc',
      senderId: 'wx_user_abc',
      text: 'hello from wechat',
      contextToken: 'ctx_turn_1',
    });

    await new Promise((r) => setTimeout(r, 80));
    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from wechat' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to wechat' }),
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
      store.get(makeChatKey({ channel: 'wechat', chatId: 'wx_user_abc' }))?.conversationId,
      convId
    );
    assert.ok(
      wxReplies.some(
        (r) =>
          r.toUserId === 'wx_user_abc' &&
          r.text === 'hello back to wechat' &&
          r.contextToken === 'ctx_turn_1'
      )
    );
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
