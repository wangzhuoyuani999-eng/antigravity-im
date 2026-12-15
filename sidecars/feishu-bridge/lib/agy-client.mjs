import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * Resolves the Antigravity `agentapi` binary directly, avoiding `.bat` wrappers
 * on Windows that fail when `%USERPROFILE%` contains non-ASCII characters under GBK `cmd.exe`.
 */
export function resolveAgentApiCommand(
  env = process.env,
  platform = process.platform,
  existsFn = existsSync
) {
  const candidates = [];
  const fromEnv = String(env?.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  if (fromEnv) candidates.push(fromEnv);

  if (platform === 'win32') {
    const localAppData = String(env?.LOCALAPPDATA || '').trim();
    if (localAppData) {
      candidates.push(join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'));
    }
  }

  for (const candidate of candidates) {
    if (candidate && existsFn(candidate)) {
      const base = basename(candidate).toLowerCase();
      return {
        command: candidate,
        prefixArgs: base.startsWith('language_server') ? ['agentapi'] : [],
      };
    }
  }

  // Fallback for POSIX or custom PATH installations (if ANTIGRAVITY_AGENTAPI_EXE was unset)
  return {
    command: fromEnv || 'agentapi',
    prefixArgs: fromEnv && basename(fromEnv).toLowerCase().startsWith('language_server') ? ['agentapi'] : [],
  };
}

function defaultRunProcess(command, args, { env = process.env, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`agentapi timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        reject(new Error(`agentapi failed (${code}): ${detail}`));
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function parseConversationIdFromOutput(stdout) {
  if (!stdout) return '';
  try {
    const parsed = JSON.parse(stdout);
    if (parsed?.conversation?.id) return String(parsed.conversation.id);
    if (parsed?.conversationId) return String(parsed.conversationId);
    if (parsed?.id) return String(parsed.id);
  } catch {
    // Plain text fallback
  }
  const match = stdout.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
  return match ? match[0] : '';
}

export function createAgyClient({
  env = process.env,
  platform = process.platform,
  fetchFn = globalThis.fetch,
  runProcessFn = defaultRunProcess,
  existsFn = existsSync,
} = {}) {
  function getLsConnection() {
    const address = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    const projectId = String(env?.ANTIGRAVITY_PROJECT_ID || '').trim();
    return { address, csrfToken, projectId };
  }

  async function callConversationService(method, body = {}) {
    const { address, csrfToken } = getLsConnection();
    if (!address || !csrfToken) {
      throw new Error('ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unavailable');
    }
    const url = `http://${address}/product.v1.ConversationService/${method}`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(body),
    });

    const text = await res.text();
    let json = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
    }
    if (!res.ok) {
      const msg = json?.message || json?.raw || `HTTP ${res.status}`;
      throw new Error(`ConversationService/${method} failed: ${msg}`);
    }
    return json;
  }

  async function createConversation({
    prompt,
    title = '',
    model = 'flash',
    projectId = '',
    tags = ['antigravity-im', 'feishu'],
  } = {}) {
    const { address, csrfToken, projectId: envProjectId } = getLsConnection();
    const effectiveProjectId = String(projectId || envProjectId || '').trim();

    if (address && csrfToken) {
      const payload = {
        tags,
      };
      if (model) payload.model = model;
      if (effectiveProjectId) payload.projectId = effectiveProjectId;
      if (title) payload.title = title;
      if (prompt) payload.prompt = [{ text: prompt }];

      const data = await callConversationService('CreateConversation', payload);
      const conversation = data?.conversation || {};
      return {
        conversationId: String(conversation.id || ''),
        conversation,
      };
    }

    // Fallback to agentapi CLI when Language Server HTTP env vars are not present
    const { command, prefixArgs } = resolveAgentApiCommand(env, platform, existsFn);
    const args = [...prefixArgs, 'new-conversation'];
    if (model) args.push(`--model=${model}`);
    if (title) args.push(`--title=${title}`);
    args.push(prompt || '');

    const { stdout } = await runProcessFn(command, args, { env });
    const conversationId = parseConversationIdFromOutput(stdout);
    if (!conversationId) {
      throw new Error('Could not determine conversationId from agentapi new-conversation output');
    }
    return {
      conversationId,
      conversation: { id: conversationId, annotations: { title } },
    };
  }

  async function sendUserMessage({ conversationId, content, model = '' }) {
    if (!conversationId) throw new Error('conversationId is required');
    const { command, prefixArgs } = resolveAgentApiCommand(env, platform, existsFn);
    const args = [...prefixArgs, 'send-message', '--as-user'];
    if (model) args.push(`--model=${model}`);
    args.push(conversationId, content);

    await runProcessFn(command, args, { env });
    return { ok: true };
  }

  async function getConversation(conversationId) {
    if (!conversationId) throw new Error('conversationId is required');
    const data = await callConversationService('GetConversation', { conversationId });
    return data?.conversation || data;
  }

  async function listConversations({
    pageSize = 20,
    projectId = '',
    tags = undefined,
    includeArchived = false,
  } = {}) {
    const { projectId: envProjectId } = getLsConnection();
    const payload = {
      pageSize,
      includeArchived,
    };
    const effectiveProjectId = String(projectId || envProjectId || '').trim();
    if (effectiveProjectId) payload.projectId = effectiveProjectId;
    if (Array.isArray(tags) && tags.length > 0) payload.tags = tags;

    const data = await callConversationService('ListConversations', payload);
    return Array.isArray(data?.conversations) ? data.conversations : [];
  }

  async function listModels() {
    const { address, csrfToken } = getLsConnection();
    if (!address || !csrfToken) {
      return { models: [], defaultModelId: '' };
    }
    try {
      const res = await fetchFn(
        `http://${address}/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': csrfToken,
          },
          body: '{}',
        }
      );
      if (!res.ok) {
        return { models: [], defaultModelId: '' };
      }
      const data = await res.json().catch(() => ({}));
      const defaultPlaceholder = String(
        data?.defaultOverrideModelConfig?.modelOrAlias?.model || ''
      ).trim();
      const rawConfigs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
      const seen = new Set();
      const models = [];
      for (const item of rawConfigs) {
        const id = String(item?.modelId || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({
          id,
          label: String(item?.label || id).trim(),
          tag: String(item?.tagTitle || '').trim(),
          isDefault: Boolean(
            defaultPlaceholder && item?.modelOrAlias?.model === defaultPlaceholder
          ),
        });
      }
      const defaultModelId = models.find((m) => m.isDefault)?.id || models[0]?.id || '';
      return { models, defaultModelId };
    } catch {
      return { models: [], defaultModelId: '' };
    }
  }

  return {
    createConversation,
    sendUserMessage,
    getConversation,
    listConversations,
    listModels,
    isLsAvailable() {
      const { address, csrfToken } = getLsConnection();
      return Boolean(address && csrfToken);
    },
  };
}
