import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startHookServer } from '../sidecars/feishu-bridge/lib/hook-server.mjs';
import { createRouter } from '../sidecars/feishu-bridge/lib/router.mjs';
import { BindingStore } from '../sidecars/feishu-bridge/lib/store.mjs';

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

test('router end-to-end: creates conversation, handles PostToolUse + Stop via real hook-server & hooks/on-event.mjs, and queues multi-turn follow-up', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-im-e2e-'));
  const dataDir = join(tempRoot, 'data');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const store = new BindingStore(join(dataDir, 'bindings.json'));
  const cards = [];
  const patches = [];
  const textReplies = [];
  let cardSeq = 0;

  const feishuChannel = {
    getStatus: () => ({ state: 'connected', botOpenId: 'ou_bot', botName: 'TestBot' }),
    replyCard: async (messageId, card) => {
      const id = `om_card_${++cardSeq}`;
      cards.push({ messageId, id, card });
      return { messageId: id };
    },
    sendCard: async (chatId, card) => {
      const id = `om_card_${++cardSeq}`;
      cards.push({ chatId, id, card });
      return { messageId: id };
    },
    patchCard: async (messageId, card) => {
      patches.push({ messageId, card });
    },
    replyText: async (messageId, text) => {
      textReplies.push({ messageId, text });
      return { messageId: `om_txt_${++cardSeq}` };
    },
  };

  const convId = 'conv-e2e-001';
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const transcriptFull = join(logsDir, 'transcript_full.jsonl');

  const createCalls = [];
  const sendCalls = [];

  const agyClient = {
    isLsAvailable: () => true,
    createConversation: async ({ prompt }) => {
      createCalls.push(prompt);
      writeFileSync(
        transcriptFull,
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: prompt }) + '\n',
        'utf8'
      );
      return { conversationId: convId, conversation: { id: convId } };
    },
    sendUserMessage: async ({ conversationId, content }) => {
      sendCalls.push({ conversationId, content });
      const prev = [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'first prompt' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'first answer' }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content }),
      ].join('\n');
      writeFileSync(transcriptFull, prev + '\n', 'utf8');
      return { ok: true };
    },
    getConversation: async () => ({ id: convId, state: { runState: 'RUN_STATE_RUNNING' } }),
  };

  const router = createRouter({
    getConfig: () => ({
      feishu: {
        enabled: true,
        groupRequireMention: true,
        threadMode: false,
        allowOpenIds: [],
        defaultModel: 'flash',
        turnTimeoutMs: 15000,
      },
    }),
    store,
    agyClient,
    feishuChannel,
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
    // 1. Start first turn (private chat)
    const turn1Promise = router.handleIncomingMessage({
      messageId: 'om_in_1',
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      content: JSON.stringify({ text: 'first prompt' }),
      mentions: [],
      senderOpenId: 'ou_user_1',
      senderType: 'user',
    });

    // Wait briefly until createConversation has run
    const createDeadline = Date.now() + 3000;
    while (createCalls.length === 0) {
      if (Date.now() > createDeadline) {
        throw new Error('Timed out waiting for createConversation');
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    // Queue a second message while turn 1 is still active
    const turn2Promise = router.handleIncomingMessage({
      messageId: 'om_in_2',
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      content: JSON.stringify({ text: 'second prompt' }),
      mentions: [],
      senderOpenId: 'ou_user_1',
      senderType: 'user',
    });

    // Emit PostToolUse hook via real hooks/on-event.mjs subprocess
    const toolHook = await runHookScript(
      {
        hookEventName: 'PostToolUse',
        conversationId: convId,
        toolCall: { name: 'read_file', args: {} },
      },
      dataDir
    );
    assert.equal(toolHook.code, 0);
    assert.equal(toolHook.stdout.trim(), '{}');

    // Write assistant answer and emit Stop hook
    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'first prompt' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: 'first answer',
          model: 'gemini-4-neon-high',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const stopHook1 = await runHookScript(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        transcriptPath: join(logsDir, 'transcript.jsonl'),
      },
      dataDir
    );
    assert.equal(stopHook1.code, 0);
    assert.equal(stopHook1.stdout.trim(), '{"decision":"allow"}');

    await turn1Promise;

    // Wait for queued turn 2 to dispatch sendUserMessage
    const sendDeadline = Date.now() + 3000;
    while (sendCalls.length === 0) {
      if (Date.now() > sendDeadline) {
        throw new Error('Timed out waiting for sendUserMessage');
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(sendCalls[0].conversationId, convId);
    assert.equal(sendCalls[0].content, 'second prompt');
    assert.equal(textReplies.length, 1);

    // Complete turn 2
    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'first prompt' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'first answer' }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: 'second prompt' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'second answer' }),
      ].join('\n') + '\n',
      'utf8'
    );

    const stopHook2 = await runHookScript(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        transcriptPath: transcriptFull,
      },
      dataDir
    );
    assert.equal(stopHook2.code, 0);

    await turn2Promise;

    assert.equal(cards.length, 2);
    assert.ok(patches.some((p) => p.card.header.template === 'blue' && p.card.body.elements[0].content.includes('read_file')));
    const doneCards = patches.filter((p) => p.card.header.template === 'green');
    assert.equal(doneCards.length, 2);
    assert.equal(doneCards[0].card.body.elements[0].content, 'first answer');
    assert.equal(doneCards[1].card.body.elements[0].content, 'second answer');
  } finally {
    await hookServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
