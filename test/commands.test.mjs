import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { handleCommand } from '../sidecars/feishu-bridge/lib/commands.mjs';
import { MASKED_SECRET_SENTINEL, loadConfig, saveConfig } from '../sidecars/feishu-bridge/lib/config.mjs';
import { BindingStore } from '../sidecars/feishu-bridge/lib/store.mjs';

test('saveConfig preserves existing appSecret when blank or masked sentinel is submitted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-cfg-'));
  try {
    saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_1', appSecret: 'sec_real_123456' },
    });
    const afterPartial = saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_1', appSecret: '' },
    });
    assert.equal(afterPartial.feishu.appSecret, 'sec_real_123456');

    const afterMasked = saveConfig(dir, {
      feishu: { enabled: true, appId: 'cli_1', appSecret: MASKED_SECRET_SENTINEL },
    });
    assert.equal(afterMasked.feishu.appSecret, 'sec_real_123456');
    assert.equal(loadConfig(dir).feishu.appSecret, 'sec_real_123456');

    const withBlankModel = saveConfig(dir, {
      feishu: { defaultModel: 'gemini-4-neon-high' },
    });
    assert.equal(withBlankModel.feishu.defaultModel, 'gemini-4-neon-high');

    const clearedModel = saveConfig(dir, {
      feishu: { defaultModel: '' },
    });
    assert.equal(clearedModel.feishu.defaultModel, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('slash commands handle /help, /new, /sessions, /session, /model, /status, /reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-cmd-'));
  try {
    const store = new BindingStore(join(dir, 'bindings.json'));
    const sessionCache = new Map();
    const config = { feishu: { defaultModel: 'flash', defaultProjectId: 'proj-1' } };
    const feishuStatus = { state: 'connected', botName: 'TestBot' };

    const conversations = [
      { id: '11111111-1111-1111-1111-111111111111', annotations: { title: 'Repo Audit' } },
      { id: '22222222-2222-2222-2222-222222222222', annotations: { title: 'Bug Fix' } },
    ];

    const agyClient = {
      isLsAvailable: () => true,
      createConversation: async ({ title }) => ({
        conversationId: '33333333-3333-3333-3333-333333333333',
        conversation: { id: '33333333-3333-3333-3333-333333333333', annotations: { title } },
      }),
      listConversations: async () => conversations,
      getConversation: async (id) => ({
        id,
        annotations: { title: conversations.find((c) => c.id === id)?.annotations?.title || 'Found' },
        state: { runState: 'RUN_STATE_IDLE' },
      }),
    };

    const run = (text) =>
      handleCommand({
        text,
        chatKey: 'feishu:oc_chat1',
        store,
        agyClient,
        config,
        feishuStatus,
        sessionCache,
      });

    const helpRes = await run('/help');
    assert.equal(helpRes.handled, true);
    assert.match(helpRes.card.body.elements[0].content, /\/sessions/);

    const newRes = await run('/new Feature X');
    assert.equal(newRes.handled, true);
    assert.equal(store.get('feishu:oc_chat1')?.conversationId, '33333333-3333-3333-3333-333333333333');

    const sessionsRes = await run('/sessions');
    assert.match(sessionsRes.card.body.elements[0].content, /Repo Audit/);

    const switchRes = await run('/session 2');
    assert.equal(switchRes.card.header.template, 'green');
    assert.equal(store.get('feishu:oc_chat1')?.conversationId, '22222222-2222-2222-2222-222222222222');

    const modelRes = await run('/model pro');
    assert.equal(modelRes.card.header.template, 'green');
    assert.equal(store.get('feishu:oc_chat1')?.model, 'pro');

    const statusRes = await run('/status');
    assert.match(statusRes.card.body.elements[0].content, /RUN_STATE_IDLE/);

    const resetRes = await run('/reset');
    assert.equal(resetRes.handled, true);
    assert.equal(store.get('feishu:oc_chat1'), null);

    const nonCmd = await run('普通消息');
    assert.equal(nonCmd.handled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/model lists live Antigravity models and supports index, ID, and default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-model-cmd-'));
  try {
    const store = new BindingStore(join(dir, 'bindings.json'));
    const sessionCache = new Map();
    const modelCache = new Map();
    const config = { feishu: { defaultModel: '' } };
    const feishuStatus = { state: 'connected', botName: 'TestBot' };
    const catalog = {
      defaultModelId: 'gemini-4-neon-high',
      models: [
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', isDefault: true },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', isDefault: false },
      ],
    };
    const agyClient = { isLsAvailable: () => true };
    const run = (text) =>
      handleCommand({
        text,
        chatKey: 'feishu:oc_m1',
        store,
        agyClient,
        config,
        feishuStatus,
        sessionCache,
        getModelCatalog: async () => catalog,
        modelCache,
      });

    const listRes = await run('/model');
    assert.match(listRes.card.body.elements[0].content, /Gemini 4 Neon \(High\)/);
    assert.match(listRes.card.body.elements[0].content, /claude-opus-5-5-high/);

    const pickByIndex = await run('/model 2');
    assert.equal(pickByIndex.card.header.template, 'green');
    assert.equal(store.get('feishu:oc_m1')?.model, 'claude-opus-5-5-high');

    const pickById = await run('/model gemini-4-neon-high');
    assert.equal(store.get('feishu:oc_m1')?.model, 'gemini-4-neon-high');

    const resetDefault = await run('/model default');
    assert.equal(resetDefault.card.header.template, 'green');
    assert.equal(store.get('feishu:oc_m1')?.model, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
