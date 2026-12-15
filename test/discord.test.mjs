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
import {
  createDiscordChannel,
  stripDiscordBotMention,
} from '../sidecars/feishu-bridge/lib/discord-channel.mjs';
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

test('config normalizes and masks discord section without clobbering other channels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-dc-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_1' },
      telegram: { enabled: true, botToken: 'tg_tok_1' },
    });

    const afterDc = saveConfig(dir, {
      discord: {
        enabled: true,
        botToken: 'dc_bot_secret_token_98765',
        allowUserIds: '111222, alice',
        groupRequireMention: true,
      },
    });

    assert.equal(afterDc.feishu.appId, 'cli_feishu');
    assert.equal(afterDc.telegram.botToken, 'tg_tok_1');
    assert.equal(afterDc.discord.enabled, true);
    assert.equal(afterDc.discord.botToken, 'dc_bot_secret_token_98765');
    assert.deepEqual(afterDc.discord.allowUserIds, ['111222', 'alice']);

    const afterMasked = saveConfig(dir, {
      discord: { enabled: true, botToken: MASKED_SECRET_SENTINEL },
    });
    assert.equal(afterMasked.discord.botToken, 'dc_bot_secret_token_98765');

    const masked = maskConfigForUi(loadConfig(dir));
    assert.equal(masked.discord.botToken, '');
    assert.equal(masked.discord.hasBotToken, true);
    assert.ok(masked.discord.botTokenMasked.includes(MASKED_SECRET_SENTINEL));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stripDiscordBotMention removes <@id> and <@!id> mentions', () => {
  assert.equal(stripDiscordBotMention('<@12345> hello discord', '12345'), 'hello discord');
  assert.equal(stripDiscordBotMention('hi <@!12345> test', '12345'), 'hi test');
});

test('createDiscordChannel handles testConnection, Gateway Op10/Op2/READY/MESSAGE_CREATE/dedupe, sendMessage, editMessage, and stop', async () => {
  const wsSent = [];
  const restPosts = [];
  const restPatches = [];
  let wsInstance = null;

  class MockWebSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      wsInstance = this;
      queueMicrotask(() => {
        this.emit('message', {
          data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }),
        });
      });
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      wsSent.push(parsed);
      if (parsed.op === 2) {
        queueMicrotask(() => {
          this.emit('message', {
            data: JSON.stringify({
              op: 0,
              s: 1,
              t: 'READY',
              d: { user: { id: 'DC_BOT_1', username: 'AgyDiscord', global_name: 'AgyDC' } },
            }),
          });
        });
      }
    }
    close() {
      this.closed = true;
      this.emit('close', { code: 1000 });
    }
  }

  const channel = createDiscordChannel({
    WebSocketClass: MockWebSocket,
    fetchFn: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/users/@me')) {
        if (init.headers.Authorization !== 'Bot dc_good_tok') {
          return new Response(JSON.stringify({ message: '401: Unauthorized' }), { status: 401 });
        }
        return new Response(
          JSON.stringify({ id: 'DC_BOT_1', username: 'AgyDiscord', global_name: 'AgyDC' }),
          { status: 200 }
        );
      }
      if (url.endsWith('/gateway/bot')) {
        return new Response(JSON.stringify({ url: 'wss://gateway.discord.gg' }), { status: 200 });
      }
      if (init.method === 'POST' && url.includes('/messages')) {
        restPosts.push({ url, body });
        return new Response(JSON.stringify({ id: 'dc_out_1' }), { status: 200 });
      }
      if (init.method === 'PATCH' && url.includes('/messages/')) {
        restPatches.push({ url, body });
        return new Response(JSON.stringify({ id: 'dc_out_1' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  await assert.rejects(
    () => channel.testConnection({ discord: { botToken: 'dc_bad_tok' } }),
    /Unauthorized/
  );

  const testOk = await channel.testConnection({ discord: { botToken: 'dc_good_tok' } });
  assert.deepEqual(testOk, {
    ok: true,
    botUserId: 'DC_BOT_1',
    botUsername: 'AgyDiscord',
    botName: 'AgyDC',
  });

  const received = [];
  const startedStatus = await channel.start(
    { discord: { enabled: true, botToken: 'dc_good_tok' } },
    (evt) => received.push(evt)
  );
  assert.equal(startedStatus.state, 'connected');
  assert.equal(wsSent[0].op, 2);

  // Bot message ignored
  wsInstance.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 2,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm_bot',
        channel_id: 'ch_1',
        author: { id: 'DC_BOT_1', username: 'AgyDiscord', bot: true },
        content: 'ignore',
      },
    }),
  });

  // Guild message with mention + duplicate
  wsInstance.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 3,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm_1',
        channel_id: 'ch_guild_1',
        guild_id: 'g_1',
        author: { id: 'u_1', username: 'alice', bot: false },
        mentions: [{ id: 'DC_BOT_1' }],
        content: '<@!DC_BOT_1> hello discord',
      },
    }),
  });
  wsInstance.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 4,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm_1',
        channel_id: 'ch_guild_1',
        guild_id: 'g_1',
        author: { id: 'u_1', username: 'alice', bot: false },
        mentions: [{ id: 'DC_BOT_1' }],
        content: 'dup ignored',
      },
    }),
  });

  // DM message
  wsInstance.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 5,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm_2',
        channel_id: 'dm_1',
        author: { id: 'u_2', username: 'bob', bot: false },
        mentions: [],
        content: 'dm question',
      },
    }),
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(received.length, 2);
  assert.equal(received[0].chatType, 'group');
  assert.equal(received[0].isMentioned, true);
  assert.equal(received[0].text, 'hello discord');
  assert.equal(received[1].chatType, 'p2p');
  assert.equal(received[1].text, 'dm question');

  const sent = await channel.sendMessage('ch_guild_1', 'working...', { replyToMessageId: 'm_1' });
  assert.equal(sent.messageId, 'dc_out_1');
  await channel.editMessage('ch_guild_1', sent.messageId, 'done!');
  assert.equal(restPosts.length, 1);
  assert.equal(restPatches.length, 1);
  assert.equal(restPatches[0].body.content, 'done!');

  await channel.stop();
  assert.equal(channel.getStatus().state, 'stopped');
  assert.equal(wsInstance.closed, true);
});

test('router handles Discord slash commands, PostToolUse editMessage progress, and Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-dc-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const sent = [];
  const edited = [];

  const discordChannel = {
    getStatus: () => ({ state: 'connected', botUserId: 'DC_BOT_1', botName: 'AgyDC' }),
    sendMessage: async (channelId, content, opts) => {
      sent.push({ channelId, content, opts });
      return { messageId: `dc_msg_${sent.length}` };
    },
    editMessage: async (channelId, messageId, content) => {
      edited.push({ channelId, messageId, content });
      return { messageId };
    },
  };
  const feishuChannel = { getStatus: () => ({ state: 'stopped' }) };

  const convId = 'conv-dc-e2e-001';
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
      discord: {
        enabled: true,
        allowUserIds: [],
        groupRequireMention: true,
        defaultModel: 'gemini-4-neon-high',
        turnTimeoutMs: 15000,
      },
    }),
    store,
    agyClient,
    feishuChannel,
    discordChannel,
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
    await router.handleIncomingDiscordMessage({
      channel: 'discord',
      messageId: 'm_cmd',
      chatType: 'p2p',
      chatId: 'dm_1',
      senderId: 'u_1',
      senderUsername: 'alice',
      isMentioned: false,
      text: '/status',
    });
    assert.match(sent[0].content, /Discord 通道/);
    assert.match(sent[0].content, /AgyDC/);

    const turnPromise = router.handleIncomingDiscordMessage({
      channel: 'discord',
      messageId: 'm_turn',
      chatType: 'group',
      chatId: 'ch_1',
      senderId: 'u_1',
      senderUsername: 'alice',
      isMentioned: true,
      text: 'hello from discord',
    });

    await new Promise((r) => setTimeout(r, 80));

    const toolHook = await runHookScript(
      {
        hookEventName: 'PostToolUse',
        conversationId: convId,
        toolCall: { name: 'edit_file' },
      },
      dataDir
    );
    assert.equal(toolHook.code, 0);
    assert.ok(edited.some((e) => e.content.includes('edit_file')));

    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from discord' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to discord' }),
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
      store.get(makeChatKey({ channel: 'discord', chatId: 'group:ch_1' }))?.conversationId,
      convId
    );
    assert.ok(edited.some((e) => e.content === 'hello back to discord'));
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
