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
import { createSlackChannel, stripSlackBotMention } from '../sidecars/feishu-bridge/lib/slack-channel.mjs';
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

test('config normalizes and masks slack section without clobbering other channels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-sl-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_1' },
      wecom: { enabled: true, botId: 'aib_1', secret: 'wc_sec_1' },
    });

    const afterSlack = saveConfig(dir, {
      slack: {
        enabled: true,
        botToken: 'xoxb-123456-abcdef',
        appToken: 'xapp-1-ABCDEF-999999',
        allowUserIds: 'U001, U002',
        groupRequireMention: true,
        threadMode: true,
      },
    });

    assert.equal(afterSlack.feishu.appId, 'cli_feishu');
    assert.equal(afterSlack.wecom.botId, 'aib_1');
    assert.equal(afterSlack.slack.enabled, true);
    assert.equal(afterSlack.slack.botToken, 'xoxb-123456-abcdef');
    assert.equal(afterSlack.slack.appToken, 'xapp-1-ABCDEF-999999');
    assert.deepEqual(afterSlack.slack.allowUserIds, ['U001', 'U002']);

    const afterMasked = saveConfig(dir, {
      slack: {
        enabled: true,
        botToken: MASKED_SECRET_SENTINEL,
        appToken: MASKED_SECRET_SENTINEL,
      },
    });
    assert.equal(afterMasked.slack.botToken, 'xoxb-123456-abcdef');
    assert.equal(afterMasked.slack.appToken, 'xapp-1-ABCDEF-999999');

    const masked = maskConfigForUi(loadConfig(dir));
    assert.equal(masked.slack.botToken, '');
    assert.equal(masked.slack.appToken, '');
    assert.equal(masked.slack.hasBotToken, true);
    assert.equal(masked.slack.hasAppToken, true);
    assert.ok(masked.slack.botTokenMasked.includes(MASKED_SECRET_SENTINEL));
    assert.ok(masked.slack.appTokenMasked.includes(MASKED_SECRET_SENTINEL));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stripSlackBotMention strips <@botUserId> mentions cleanly', () => {
  assert.equal(stripSlackBotMention('<@U99BOT>  hello world', 'U99BOT'), 'hello world');
  assert.equal(stripSlackBotMention('hi <@U99BOT|mybot> test', 'U99BOT'), 'hi test');
});

test('createSlackChannel handles testConnection, Socket Mode hello/ACK/events/dedupe, postMessage, updateMessage, and stop', async () => {
  const sentAcks = [];
  const posted = [];
  const updated = [];
  let wsInstance = null;

  class MockWebSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      wsInstance = this;
      queueMicrotask(() => {
        this.emit('message', {
          data: JSON.stringify({ type: 'hello', num_connections: 1 }),
        });
      });
    }
    send(payload) {
      sentAcks.push(JSON.parse(payload));
    }
    close() {
      this.closed = true;
      this.emit('close');
    }
  }

  const channel = createSlackChannel({
    WebSocketClass: MockWebSocket,
    fetchFn: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : {};
      if (url.endsWith('/auth.test')) {
        if (init.headers.Authorization !== 'Bearer xoxb-good') {
          return new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ ok: true, user_id: 'U_BOT', user: 'AntigravitySlack', team_id: 'T1', team: 'Acme' }),
          { status: 200 }
        );
      }
      if (url.endsWith('/apps.connections.open')) {
        return new Response(JSON.stringify({ ok: true, url: 'wss://wss-primary.slack.com/link/?t=1' }), { status: 200 });
      }
      if (url.endsWith('/chat.postMessage')) {
        posted.push(body);
        return new Response(JSON.stringify({ ok: true, ts: '1700000001.000100' }), { status: 200 });
      }
      if (url.endsWith('/chat.update')) {
        updated.push(body);
        return new Response(JSON.stringify({ ok: true, ts: body.ts }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  await assert.rejects(
    () => channel.testConnection({ slack: { botToken: 'xoxb-bad', appToken: 'xapp-1' } }),
    /invalid_auth/
  );

  const testOk = await channel.testConnection({
    slack: { botToken: 'xoxb-good', appToken: 'xapp-1' },
  });
  assert.deepEqual(testOk, {
    ok: true,
    botUserId: 'U_BOT',
    botName: 'AntigravitySlack',
    teamId: 'T1',
    teamName: 'Acme',
  });

  const received = [];
  const startedStatus = await channel.start(
    { slack: { enabled: true, botToken: 'xoxb-good', appToken: 'xapp-1' } },
    (evt) => received.push(evt)
  );
  assert.equal(startedStatus.state, 'connected');

  // Bot self message ignored
  wsInstance.emit('message', {
    data: JSON.stringify({
      envelope_id: 'env_1',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          channel: 'C123',
          channel_type: 'channel',
          user: 'U_BOT',
          ts: '100.1',
          text: 'echo',
        },
      },
    }),
  });

  // Channel mention + duplicate message event sharing same channel:ts
  wsInstance.emit('message', {
    data: JSON.stringify({
      envelope_id: 'env_2',
      type: 'events_api',
      payload: {
        event: {
          type: 'app_mention',
          channel: 'C123',
          channel_type: 'channel',
          user: 'U_USER1',
          ts: '100.2',
          text: '<@U_BOT> hello slack',
        },
      },
    }),
  });
  wsInstance.emit('message', {
    data: JSON.stringify({
      envelope_id: 'env_3',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          channel: 'C123',
          channel_type: 'channel',
          user: 'U_USER1',
          ts: '100.2',
          text: '<@U_BOT> hello slack',
        },
      },
    }),
  });

  // DM message
  wsInstance.emit('message', {
    data: JSON.stringify({
      envelope_id: 'env_4',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          channel: 'D999',
          channel_type: 'im',
          user: 'U_USER2',
          ts: '100.3',
          text: 'dm prompt',
        },
      },
    }),
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentAcks.length, 4);
  assert.equal(received.length, 2);
  assert.equal(received[0].chatType, 'group');
  assert.equal(received[0].isMentioned, true);
  assert.equal(received[0].text, 'hello slack');
  assert.equal(received[1].chatType, 'p2p');
  assert.equal(received[1].text, 'dm prompt');

  const msgRes = await channel.postMessage('C123', 'working...', { threadTs: '100.2' });
  assert.equal(msgRes.ts, '1700000001.000100');
  await channel.updateMessage('C123', msgRes.ts, 'done!');
  assert.equal(posted.length, 1);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].text, 'done!');

  await channel.stop();
  assert.equal(channel.getStatus().state, 'stopped');
  assert.equal(wsInstance.closed, true);
});

test('router handles Slack slash commands, PostToolUse chat.update progress, and Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-sl-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const posted = [];
  const updated = [];

  const slackChannel = {
    getStatus: () => ({ state: 'connected', botUserId: 'U_BOT', botName: 'SlackBot' }),
    postMessage: async (channelId, text, opts) => {
      posted.push({ channelId, text, opts });
      return { ts: `ts_${posted.length}` };
    },
    updateMessage: async (channelId, ts, text) => {
      updated.push({ channelId, ts, text });
      return { ts };
    },
  };
  const feishuChannel = { getStatus: () => ({ state: 'stopped' }) };

  const convId = 'conv-sl-e2e-001';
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
      slack: {
        enabled: true,
        allowUserIds: [],
        groupRequireMention: true,
        threadMode: true,
        defaultModel: 'gemini-4-neon-high',
        turnTimeoutMs: 15000,
      },
    }),
    store,
    agyClient,
    feishuChannel,
    slackChannel,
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
    await router.handleIncomingSlackMessage({
      channel: 'slack',
      messageId: '100.1',
      chatType: 'group',
      chatId: 'C_ENG',
      threadTs: '100.1',
      senderId: 'U_ALICE',
      isMentioned: true,
      text: '/status',
    });
    assert.match(posted[0].text, /Slack 通道/);
    assert.match(posted[0].text, /SlackBot/);

    const turnPromise = router.handleIncomingSlackMessage({
      channel: 'slack',
      messageId: '100.2',
      chatType: 'group',
      chatId: 'C_ENG',
      threadTs: '100.2',
      senderId: 'U_ALICE',
      isMentioned: true,
      text: 'hello from slack',
    });

    await new Promise((r) => setTimeout(r, 80));

    const toolHook = await runHookScript(
      {
        hookEventName: 'PostToolUse',
        conversationId: convId,
        toolCall: { name: 'run_command' },
      },
      dataDir
    );
    assert.equal(toolHook.code, 0);
    assert.ok(updated.some((u) => u.text.includes('run_command')));

    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from slack' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to slack' }),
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
      store.get(makeChatKey({ channel: 'slack', chatId: 'C_ENG', rootId: '100.2', threadMode: true }))
        ?.conversationId,
      convId
    );
    assert.ok(updated.some((u) => u.text === 'hello back to slack'));
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
