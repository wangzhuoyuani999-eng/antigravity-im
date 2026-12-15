import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  saveConfig,
} from '../sidecars/feishu-bridge/lib/config.mjs';
import { startHookServer } from '../sidecars/feishu-bridge/lib/hook-server.mjs';
import { createRouter } from '../sidecars/feishu-bridge/lib/router.mjs';
import { BindingStore, makeChatKey } from '../sidecars/feishu-bridge/lib/store.mjs';
import {
  createWhatsappChannel,
  extractWhatsappMessageText,
  normalizeWhatsappNumber,
} from '../sidecars/feishu-bridge/lib/whatsapp-channel.mjs';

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

test('config normalizes whatsapp section without clobbering other channels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-wa-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu_1' },
      discord: { enabled: true, botToken: 'dc_tok_1' },
    });

    const afterWa = saveConfig(dir, {
      whatsapp: {
        enabled: true,
        selfOnly: false,
        allowNumbers: '+8613800138000, 8613900139000',
      },
    });

    assert.equal(afterWa.feishu.appId, 'cli_feishu');
    assert.equal(afterWa.discord.botToken, 'dc_tok_1');
    assert.equal(afterWa.whatsapp.enabled, true);
    assert.equal(afterWa.whatsapp.selfOnly, false);
    assert.deepEqual(afterWa.whatsapp.allowNumbers, ['+8613800138000', '8613900139000']);
    assert.equal(loadConfig(dir).whatsapp.enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeWhatsappNumber and extractWhatsappMessageText parse WhatsApp formats', () => {
  assert.equal(normalizeWhatsappNumber('8613800138000:12@s.whatsapp.net'), '8613800138000');
  assert.equal(normalizeWhatsappNumber('+86 138-0013-8000'), '8613800138000');

  assert.equal(
    extractWhatsappMessageText({
      ephemeralMessage: {
        message: { extendedTextMessage: { text: 'hello ephemeral' } },
      },
    }),
    'hello ephemeral'
  );
  assert.equal(
    extractWhatsappMessageText({ conversation: 'plain text' }),
    'plain text'
  );
});

test('createWhatsappChannel handles QR SVG, open state, self-chat loop prevention, sendText, and logout', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-im-wa-chan-'));
  const sentMessages = [];
  let sockInstance = null;
  let onConnectedCalled = 0;

  const mockSdk = {
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
    useMultiFileAuthState: async (authDir) => {
      mkdirSync(authDir, { recursive: true });
      return {
        state: { creds: {} },
        saveCreds: async () => {
          writeFileSync(join(authDir, 'creds.json'), '{"me":{"id":"8613800138000:1@s.whatsapp.net"}}');
        },
      };
    },
    makeWASocket: () => {
      const sock = {
        ev: new EventEmitter(),
        user: { id: '8613800138000:1@s.whatsapp.net', name: 'Me' },
        sendMessage: async (jid, content) => {
          const outId = `WA_OUT_${sentMessages.length + 1}`;
          sentMessages.push({ jid, content, outId });
          return { key: { id: outId } };
        },
        end: () => {},
        logout: async () => {},
      };
      sockInstance = sock;
      return sock;
    },
  };

  try {
    const channel = createWhatsappChannel({
      dataDir,
      sdk: mockSdk,
      toSvgFn: async (qr) => `<svg data-wa="${qr}"></svg>`,
    });

    const received = [];
    const qrInit = await channel.startQrLogin(
      { whatsapp: { enabled: false } },
      (evt) => received.push(evt),
      {
        onConnected: () => {
          onConnectedCalled += 1;
        },
      }
    );
    assert.equal(qrInit.state, 'starting');

    sockInstance.ev.emit('connection.update', { qr: 'qr_payload_1' });
    await new Promise((r) => setTimeout(r, 20));
    const qrWaiting = channel.getQrState();
    assert.equal(qrWaiting.state, 'waiting');
    assert.equal(qrWaiting.qrSvg, '<svg data-wa="qr_payload_1"></svg>');

    await sockInstance.ev.emit('creds.update');
    sockInstance.ev.emit('connection.update', { connection: 'open' });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(channel.getStatus().state, 'connected');
    assert.equal(channel.getStatus().phoneNumber, '8613800138000');
    assert.equal(channel.getQrState().state, 'success');
    assert.equal(onConnectedCalled, 1);
    assert.equal(existsSync(join(dataDir, 'whatsapp-auth', 'creds.json')), true);

    // Send a reply and simulate Baileys echoing our own sent message ID -> MUST NOT loop
    const out = await channel.sendText('8613800138000@s.whatsapp.net', 'bot reply');
    sockInstance.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: out.messageId, remoteJid: '8613800138000@s.whatsapp.net', fromMe: true },
          message: { conversation: 'bot reply' },
        },
        // User outgoing message to another person -> ignored
        {
          key: { id: 'msg_other', remoteJid: '8613900139000@s.whatsapp.net', fromMe: true },
          message: { conversation: 'hi friend' },
        },
        // User message in self-chat -> accepted!
        {
          key: { id: 'msg_self_in', remoteJid: '8613800138000@s.whatsapp.net', fromMe: true },
          message: { conversation: 'ask antigravity' },
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(received.length, 1);
    assert.equal(received[0].isSelfChat, true);
    assert.equal(received[0].text, 'ask antigravity');

    await channel.logout();
    assert.equal(channel.getStatus().state, 'stopped');
    assert.equal(channel.getStatus().hasAuth, false);
    assert.equal(existsSync(join(dataDir, 'whatsapp-auth')), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('router handles WhatsApp selfOnly filtering, slash commands, and Stop hook delivery', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-wa-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const sent = [];

  const whatsappChannel = {
    getStatus: () => ({ state: 'connected', phoneNumber: '8613800138000', botName: 'Me' }),
    sendText: async (jid, text) => {
      sent.push({ jid, text });
      return { messageId: `wa_${sent.length}` };
    },
  };
  const feishuChannel = { getStatus: () => ({ state: 'stopped' }) };

  const convId = 'conv-wa-e2e-001';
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
      whatsapp: {
        enabled: true,
        selfOnly: true,
        allowNumbers: [],
        defaultModel: 'gemini-4-neon-high',
        turnTimeoutMs: 15000,
      },
    }),
    store,
    agyClient,
    feishuChannel,
    whatsappChannel,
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
    // Non-self DM silently ignored when selfOnly=true and allowNumbers=[]
    await router.handleIncomingWhatsappMessage({
      channel: 'whatsapp',
      messageId: 'wa_stranger',
      chatType: 'p2p',
      chatId: '8613999999999@s.whatsapp.net',
      senderId: '8613999999999',
      isSelfChat: false,
      text: 'hello stranger',
    });
    assert.equal(sent.length, 0);

    // Self-chat /status
    await router.handleIncomingWhatsappMessage({
      channel: 'whatsapp',
      messageId: 'wa_cmd',
      chatType: 'p2p',
      chatId: '8613800138000@s.whatsapp.net',
      senderId: '8613800138000',
      isSelfChat: true,
      text: '/status',
    });
    assert.match(sent[0].text, /WhatsApp 通道/);
    assert.match(sent[0].text, /Me/);

    const turnPromise = router.handleIncomingWhatsappMessage({
      channel: 'whatsapp',
      messageId: 'wa_turn',
      chatType: 'p2p',
      chatId: '8613800138000@s.whatsapp.net',
      senderId: '8613800138000',
      isSelfChat: true,
      text: 'hello from whatsapp',
    });

    await new Promise((r) => setTimeout(r, 80));
    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello from whatsapp' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back to whatsapp' }),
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
      store.get(makeChatKey({ channel: 'whatsapp', chatId: '8613800138000@s.whatsapp.net' }))
        ?.conversationId,
      convId
    );
    assert.ok(sent.some((s) => s.text === 'hello back to whatsapp'));
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
