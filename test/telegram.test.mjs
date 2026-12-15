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
import {
  createTelegramChannel,
  parseTelegramMessage,
} from '../sidecars/feishu-bridge/lib/telegram-channel.mjs';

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

test('config normalizes and masks telegram section without clobbering other channels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-tg-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_1' },
      slack: { enabled: true, botToken: 'xoxb-1', appToken: 'xapp-1' },
    });

    const afterTg = saveConfig(dir, {
      telegram: {
        enabled: true,
        botToken: '123456:AA_secret_tg_token',
        apiBaseUrl: 'https://tg-proxy.example.com///',
        allowUserIds: '10001, @alice',
        groupRequireMention: true,
      },
    });

    assert.equal(afterTg.feishu.appId, 'cli_feishu');
    assert.equal(afterTg.slack.botToken, 'xoxb-1');
    assert.equal(afterTg.telegram.enabled, true);
    assert.equal(afterTg.telegram.botToken, '123456:AA_secret_tg_token');
    assert.equal(afterTg.telegram.apiBaseUrl, 'https://tg-proxy.example.com');
    assert.deepEqual(afterTg.telegram.allowUserIds, ['10001', '@alice']);

    const afterMasked = saveConfig(dir, {
      telegram: { enabled: true, botToken: MASKED_SECRET_SENTINEL },
    });
    assert.equal(afterMasked.telegram.botToken, '123456:AA_secret_tg_token');

    const masked = maskConfigForUi(loadConfig(dir));
    assert.equal(masked.telegram.botToken, '');
    assert.equal(masked.telegram.hasBotToken, true);
    assert.ok(masked.telegram.botTokenMasked.includes(MASKED_SECRET_SENTINEL));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTelegramMessage parses /cmd@bot, @mentions, replies, and private vs group chats', () => {
  const cmd = parseTelegramMessage(
    { chat: { type: 'supergroup' }, text: '/status@AgyBot' },
    { botId: '999', botUsername: 'AgyBot' }
  );
  assert.deepEqual(cmd, { text: '/status', chatType: 'group', isMentioned: true });

  const mention = parseTelegramMessage(
    { chat: { type: 'group' }, text: '@AgyBot explain this' },
    { botId: '999', botUsername: 'AgyBot' }
  );
  assert.deepEqual(mention, { text: 'explain this', chatType: 'group', isMentioned: true });

  const reply = parseTelegramMessage(
    {
      chat: { type: 'group' },
      text: 'follow up',
      reply_to_message: { from: { id: 999 } },
    },
    { botId: '999', botUsername: 'AgyBot' }
  );
  assert.deepEqual(reply, { text: 'follow up', chatType: 'group', isMentioned: true });

  const dm = parseTelegramMessage(
    { chat: { type: 'private' }, text: 'hi there' },
    { botId: '999', botUsername: 'AgyBot' }
  );
  assert.deepEqual(dm, { text: 'hi there', chatType: 'p2p', isMentioned: false });
});

test('createTelegramChannel handles testConnection, getUpdates offset/dedupe, sendMessage, editMessage, and stop', async () => {
  let updateCall = 0;
  const sent = [];
  const edited = [];

  const channel = createTelegramChannel({
    pollTimeoutSec: 5,
    backoffBaseMs: 20,
    backoffMaxMs: 40,
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body || '{}');
      if (url.endsWith('/getMe')) {
        if (!url.includes('/botvalid_tg_tok/')) {
          return new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401 });
        }
        return new Response(
          JSON.stringify({ ok: true, result: { id: 777, username: 'AgyTgBot', first_name: 'AgyTG' } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/getUpdates')) {
        updateCall += 1;
        if (updateCall === 1) {
          assert.equal(body.offset, 0);
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                {
                  update_id: 10,
                  message: {
                    message_id: 101,
                    chat: { id: -1001, type: 'supergroup' },
                    message_thread_id: 55,
                    from: { id: 42, username: 'alice', is_bot: false },
                    text: '@AgyTgBot hello tg',
                  },
                },
                {
                  update_id: 11,
                  message: {
                    message_id: 101,
                    chat: { id: -1001, type: 'supergroup' },
                    from: { id: 42, username: 'alice', is_bot: false },
                    text: 'duplicate message id ignored',
                  },
                },
                {
                  update_id: 12,
                  message: {
                    message_id: 102,
                    chat: { id: 42, type: 'private' },
                    from: { id: 777, is_bot: true },
                    text: 'bot message ignored',
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (updateCall === 2) {
          assert.equal(body.offset, 13);
        }
        return await new Promise((resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        });
      }
      if (url.endsWith('/sendMessage')) {
        sent.push(body);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 });
      }
      if (url.endsWith('/editMessageText')) {
        edited.push(body);
        return new Response(JSON.stringify({ ok: true, result: { message_id: body.message_id } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  await assert.rejects(
    () => channel.testConnection({ telegram: { botToken: 'bad_tok' } }),
    /Unauthorized/
  );

  const testOk = await channel.testConnection({ telegram: { botToken: 'valid_tg_tok' } });
  assert.deepEqual(testOk, {
    ok: true,
    botId: '777',
    botUsername: 'AgyTgBot',
    botName: 'AgyTG',
  });

  const received = [];
  const startedStatus = await channel.start(
    { telegram: { enabled: true, botToken: 'valid_tg_tok' } },
    (evt) => received.push(evt)
  );
  assert.equal(startedStatus.state, 'connected');

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(received.length, 1);
  assert.equal(received[0].chatType, 'group');
  assert.equal(received[0].chatId, '-1001');
  assert.equal(received[0].threadId, '55');
  assert.equal(received[0].isMentioned, true);
  assert.equal(received[0].text, 'hello tg');

  const msgOut = await channel.sendMessage('-1001', 'thinking...', {
    replyToMessageId: '101',
    messageThreadId: '55',
  });
  assert.equal(msgOut.messageId, '501');
  await channel.editMessage('-1001', '501', 'done!');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message_thread_id, 55);
  assert.equal(edited.length, 1);
  assert.equal(edited[0].text, 'done!');

  await channel.stop();
  assert.equal(channel.getStatus().state, 'stopped');
});

test('router handles Telegram slash commands, PostToolUse editMessage progress, and Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-tg-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const sent = [];
  const edited = [];

  const telegramChannel = {
    getStatus: () => ({ state: 'connected', botId: '777', botUsername: 'AgyTgBot', botName: 'AgyTG' }),
    sendMessage: async (chatId, text, opts) => {
      sent.push({ chatId, text, opts });
      return { messageId: String(900 + sent.length) };
    },
    editMessage: async (chatId, messageId, text) => {
      edited.push({ chatId, messageId, text });
      return { messageId };
    },
  };
  const feishuChannel = { getStatus: () => ({ state: 'stopped' }) };

  const convId = 'conv-tg-e2e-001';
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
      telegram: {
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
    telegramChannel,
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
    await router.handleIncomingTelegramMessage({
      channel: 'telegram',
      messageId: '200',
      chatType: 'p2p',
      chatId: '42',
      threadId: '',
      senderId: '42',
      senderUsername: 'alice',
      isMentioned: false,
      text: '/status',
    });
    assert.match(sent[0].text, /Telegram 通道/);
    assert.match(sent[0].text, /AgyTG/);

    const turnPromise = router.handleIncomingTelegramMessage({
      channel: 'telegram',
      messageId: '201',
      chatType: 'group',
      chatId: '-1001',
      threadId: '55',
      senderId: '42',
      senderUsername: 'alice',
      isMentioned: true,
      text: 'hello from telegram',
    });

    await new Promise((r) => setTimeout(r, 80));

    const toolHook = await runHookScript(
      {
        hookEventName: 'PostToolUse',
        conversationId: convId,
        toolCall: { name: 'search_web' },
      },
      dataDir
    );
    assert.equal(toolHook.code, 0);
    assert.ok(edited.some((e) => e.text.includes('search_web')));

    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from telegram' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to telegram' }),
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
      store.get(makeChatKey({ channel: 'telegram', chatId: '-1001', rootId: '55' }))?.conversationId,
      convId
    );
    assert.ok(edited.some((e) => e.text === 'hello back to telegram'));
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
