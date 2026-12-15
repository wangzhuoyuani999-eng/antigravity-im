import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgyClient, resolveAgentApiCommand } from '../sidecars/feishu-bridge/lib/agy-client.mjs';

test('resolveAgentApiCommand prepends agentapi when targeting language_server.exe on Windows', () => {
  const res = resolveAgentApiCommand(
    {
      ANTIGRAVITY_AGENTAPI_EXE: 'C:\\Users\\王卓圆\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe',
    },
    'win32',
    () => true
  );
  assert.match(res.command, /language_server\.exe$/i);
  assert.deepEqual(res.prefixArgs, ['agentapi']);
  assert.equal(res.command.endsWith('.bat'), false);
});

test('resolveAgentApiCommand detects Windows LOCALAPPDATA language_server.exe when env var unset', () => {
  const res = resolveAgentApiCommand(
    { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
    'win32',
    (p) => p.endsWith('language_server.exe')
  );
  assert.match(res.command, /language_server\.exe$/i);
  assert.deepEqual(res.prefixArgs, ['agentapi']);
});

test('createConversation calls ConversationService/CreateConversation with Connect headers', async () => {
  let capturedUrl = '';
  let capturedOptions = null;

  const client = createAgyClient({
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50301',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
      ANTIGRAVITY_PROJECT_ID: 'proj-abc',
    },
    fetchFn: async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return new Response(
        JSON.stringify({ conversation: { id: 'conv-created-1' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  const out = await client.createConversation({
    prompt: 'hello world',
    title: 'Test Conv',
    model: 'pro',
  });

  assert.equal(out.conversationId, 'conv-created-1');
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:50301/product.v1.ConversationService/CreateConversation'
  );
  assert.equal(capturedOptions.headers['Connect-Protocol-Version'], '1');
  assert.equal(capturedOptions.headers['x-antigravity-csrf-token'], 'csrf-secret');
  const body = JSON.parse(capturedOptions.body);
  assert.equal(body.projectId, 'proj-abc');
  assert.equal(body.model, 'pro');
  assert.deepEqual(body.prompt, [{ text: 'hello world' }]);
});

test('sendUserMessage invokes language_server.exe agentapi send-message --as-user without .bat', async () => {
  const calls = [];
  const client = createAgyClient({
    env: {
      ANTIGRAVITY_AGENTAPI_EXE: 'C:\\Program Files\\antigravity\\language_server.exe',
    },
    platform: 'win32',
    existsFn: () => true,
    runProcessFn: async (cmd, args) => {
      calls.push({ cmd, args });
      return { stdout: '', stderr: '' };
    },
  });

  await client.sendUserMessage({
    conversationId: 'conv-99',
    content: 'follow up question',
    model: 'flash',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'C:\\Program Files\\antigravity\\language_server.exe');
  assert.deepEqual(calls[0].args, [
    'agentapi',
    'send-message',
    '--as-user',
    '--model=flash',
    'conv-99',
    'follow up question',
  ]);
});

test('listModels fetches GetCascadeModelConfigData and resolves defaultModelId', async () => {
  let capturedUrl = '';
  let capturedHeaders = null;

  const client = createAgyClient({
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50301',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
    },
    fetchFn: async (url, options) => {
      capturedUrl = url;
      capturedHeaders = options.headers;
      return new Response(
        JSON.stringify({
          defaultOverrideModelConfig: {
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
          },
          clientModelConfigs: [
            {
              label: 'Gemini 4 Neon (High)',
              modelId: 'gemini-4-neon-high',
              tagTitle: 'New',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
            },
            {
              label: 'Claude Opus 5.5 (High)',
              modelId: 'claude-opus-5-5-high',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M402' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  const catalog = await client.listModels();
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:50301/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData'
  );
  assert.equal(capturedHeaders['x-codeium-csrf-token'], 'csrf-secret');
  assert.equal(catalog.defaultModelId, 'gemini-4-neon-high');
  assert.equal(catalog.models.length, 2);
  assert.equal(catalog.models[0].isDefault, true);
  assert.equal(catalog.models[1].isDefault, false);
});
