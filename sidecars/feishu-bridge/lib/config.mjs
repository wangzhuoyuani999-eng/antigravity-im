import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const MASKED_SECRET_SENTINEL = '••••••••';

export const DEFAULT_CONFIG = Object.freeze({
  feishu: {
    enabled: false,
    domain: 'feishu',
    appId: '',
    appSecret: '',
    groupRequireMention: true,
    threadMode: false,
    allowOpenIds: [],
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
  qq: {
    enabled: false,
    appId: '',
    appSecret: '',
    allowOpenIds: [],
    markdownSupport: false,
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
});

export function resolveDataDir(env = process.env, homeDir = homedir()) {
  const explicit = String(env?.ANTIGRAVITY_IM_DATA_DIR || '').trim();
  if (explicit) return explicit;
  const appDataDir =
    String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim() || join(homeDir, '.gemini', 'antigravity');
  return join(appDataDir, 'antigravity-im');
}

export function resolveConfigPath(dataDir) {
  return join(dataDir, 'config.json');
}

export function resolveBindingsPath(dataDir) {
  return join(dataDir, 'bindings.json');
}

export function resolveRuntimePath(dataDir) {
  return join(dataDir, 'runtime.json');
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function atomicWriteJson(filePath, data, { mode = 0o600 } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode });
  renameSync(tmpPath, filePath);
}

export function normalizeAllowOpenIds(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,;]+/)
      : [];
  const deduped = [];
  const seen = new Set();
  for (const item of items) {
    const clean = String(item || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      deduped.push(clean);
    }
  }
  return deduped;
}

function normalizeFeishuSection(raw = {}, base = DEFAULT_CONFIG.feishu) {
  const rawDomain = String(raw?.domain ?? base.domain ?? 'feishu').trim().toLowerCase();
  const domain = rawDomain === 'lark' ? 'lark' : 'feishu';

  let appSecret = base.appSecret || '';
  if (raw?.clearAppSecret === true) {
    appSecret = '';
  } else if (typeof raw?.appSecret === 'string') {
    const candidate = raw.appSecret.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      appSecret = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    domain,
    appId:
      typeof raw?.appId === 'string' ? raw.appId.trim() : String(base.appId || '').trim(),
    appSecret,
    groupRequireMention:
      typeof raw?.groupRequireMention === 'boolean'
        ? raw.groupRequireMention
        : base.groupRequireMention !== false,
    threadMode:
      typeof raw?.threadMode === 'boolean' ? raw.threadMode : Boolean(base.threadMode),
    allowOpenIds:
      raw?.allowOpenIds !== undefined
        ? normalizeAllowOpenIds(raw.allowOpenIds)
        : normalizeAllowOpenIds(base.allowOpenIds),
    defaultModel:
      typeof raw?.defaultModel === 'string'
        ? raw.defaultModel.trim()
        : String(base.defaultModel || '').trim(),
    defaultProjectId:
      typeof raw?.defaultProjectId === 'string'
        ? raw.defaultProjectId.trim()
        : String(base.defaultProjectId || '').trim(),
    turnTimeoutMs,
  };
}

function normalizeQqSection(raw = {}, base = DEFAULT_CONFIG.qq) {
  let appSecret = base.appSecret || '';
  if (raw?.clearAppSecret === true) {
    appSecret = '';
  } else if (typeof raw?.appSecret === 'string') {
    const candidate = raw.appSecret.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      appSecret = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    appId:
      typeof raw?.appId === 'string' ? raw.appId.trim() : String(base.appId || '').trim(),
    appSecret,
    allowOpenIds:
      raw?.allowOpenIds !== undefined
        ? normalizeAllowOpenIds(raw.allowOpenIds)
        : normalizeAllowOpenIds(base.allowOpenIds),
    markdownSupport:
      typeof raw?.markdownSupport === 'boolean'
        ? raw.markdownSupport
        : Boolean(base.markdownSupport),
    defaultModel:
      typeof raw?.defaultModel === 'string'
        ? raw.defaultModel.trim()
        : String(base.defaultModel || '').trim(),
    defaultProjectId:
      typeof raw?.defaultProjectId === 'string'
        ? raw.defaultProjectId.trim()
        : String(base.defaultProjectId || '').trim(),
    turnTimeoutMs,
  };
}

export function normalizeConfig(incoming = {}, existing = DEFAULT_CONFIG) {
  const baseFeishu = existing?.feishu ?? DEFAULT_CONFIG.feishu;
  const baseQq = existing?.qq ?? DEFAULT_CONFIG.qq;
  const hasFeishuKey = Boolean(incoming?.feishu && typeof incoming.feishu === 'object');
  const hasQqKey = Boolean(incoming?.qq && typeof incoming.qq === 'object');
  const isFlatFeishu = !hasFeishuKey && !hasQqKey;

  const rawFeishu = hasFeishuKey ? incoming.feishu : isFlatFeishu ? incoming : {};
  const rawQq = hasQqKey ? incoming.qq : {};

  return {
    feishu: normalizeFeishuSection(rawFeishu, baseFeishu),
    qq: normalizeQqSection(rawQq, baseQq),
  };
}

export function loadConfig(dataDir) {
  const raw = readJsonSafe(resolveConfigPath(dataDir), null);
  return normalizeConfig(raw || {}, DEFAULT_CONFIG);
}

export function saveConfig(dataDir, nextIncoming) {
  const existing = loadConfig(dataDir);
  const normalized = normalizeConfig(nextIncoming, existing);
  atomicWriteJson(resolveConfigPath(dataDir), normalized, { mode: 0o600 });
  return normalized;
}

export function maskSecret(secret) {
  const clean = String(secret || '');
  if (!clean) return '';
  if (clean.length <= 6) return MASKED_SECRET_SENTINEL;
  return `${clean.slice(0, 3)}${MASKED_SECRET_SENTINEL}${clean.slice(-3)}`;
}

export function maskConfigForUi(config) {
  const feishu = config?.feishu ?? DEFAULT_CONFIG.feishu;
  const qq = config?.qq ?? DEFAULT_CONFIG.qq;
  return {
    feishu: {
      ...feishu,
      appSecret: '',
      hasAppSecret: Boolean(feishu.appSecret),
      appSecretMasked: maskSecret(feishu.appSecret),
    },
    qq: {
      ...qq,
      appSecret: '',
      hasAppSecret: Boolean(qq.appSecret),
      appSecretMasked: maskSecret(qq.appSecret),
    },
  };
}
