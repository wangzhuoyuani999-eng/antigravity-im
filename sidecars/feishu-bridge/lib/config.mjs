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
  dingtalk: {
    enabled: false,
    clientId: '',
    clientSecret: '',
    allowUserIds: [],
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
  wechat: {
    enabled: false,
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    botToken: '',
    botId: '',
    userId: '',
    allowUserIds: [],
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
  wecom: {
    enabled: false,
    botId: '',
    secret: '',
    allowUserIds: [],
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
  slack: {
    enabled: false,
    botToken: '',
    appToken: '',
    groupRequireMention: true,
    threadMode: true,
    allowUserIds: [],
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
  telegram: {
    enabled: false,
    botToken: '',
    apiBaseUrl: 'https://api.telegram.org',
    groupRequireMention: true,
    allowUserIds: [],
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
  discord: {
    enabled: false,
    botToken: '',
    groupRequireMention: true,
    allowUserIds: [],
    defaultModel: '',
    defaultProjectId: '',
    turnTimeoutMs: 600000,
  },
  whatsapp: {
    enabled: false,
    selfOnly: true,
    allowNumbers: [],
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

function normalizeDingtalkSection(raw = {}, base = DEFAULT_CONFIG.dingtalk) {
  let clientSecret = base.clientSecret || '';
  if (raw?.clearClientSecret === true) {
    clientSecret = '';
  } else if (typeof raw?.clientSecret === 'string') {
    const candidate = raw.clientSecret.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      clientSecret = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    clientId:
      typeof raw?.clientId === 'string'
        ? raw.clientId.trim()
        : String(base.clientId || '').trim(),
    clientSecret,
    allowUserIds:
      raw?.allowUserIds !== undefined
        ? normalizeAllowOpenIds(raw.allowUserIds)
        : normalizeAllowOpenIds(base.allowUserIds),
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

function normalizeWechatBaseUrlConfig(rawUrl, fallback = 'https://ilinkai.weixin.qq.com/') {
  const clean = String(rawUrl ?? '').trim();
  const baseFallback = String(fallback || 'https://ilinkai.weixin.qq.com/').trim() || 'https://ilinkai.weixin.qq.com/';
  if (!clean) {
    return baseFallback.endsWith('/') ? baseFallback : `${baseFallback}/`;
  }
  const withScheme = /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
  return withScheme.endsWith('/') ? withScheme : `${withScheme}/`;
}

function normalizeWechatSection(raw = {}, base = DEFAULT_CONFIG.wechat) {
  let botToken = base.botToken || '';
  if (raw?.clearBotToken === true) {
    botToken = '';
  } else if (typeof raw?.botToken === 'string') {
    const candidate = raw.botToken.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      botToken = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    baseUrl: normalizeWechatBaseUrlConfig(
      raw?.baseUrl !== undefined ? raw.baseUrl : base.baseUrl,
      base.baseUrl || DEFAULT_CONFIG.wechat.baseUrl
    ),
    botToken,
    botId: typeof raw?.botId === 'string' ? raw.botId.trim() : String(base.botId || '').trim(),
    userId: typeof raw?.userId === 'string' ? raw.userId.trim() : String(base.userId || '').trim(),
    allowUserIds:
      raw?.allowUserIds !== undefined
        ? normalizeAllowOpenIds(raw.allowUserIds)
        : normalizeAllowOpenIds(base.allowUserIds),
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

function normalizeWecomSection(raw = {}, base = DEFAULT_CONFIG.wecom) {
  let secret = base.secret || '';
  if (raw?.clearSecret === true) {
    secret = '';
  } else if (typeof raw?.secret === 'string') {
    const candidate = raw.secret.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      secret = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    botId: typeof raw?.botId === 'string' ? raw.botId.trim() : String(base.botId || '').trim(),
    secret,
    allowUserIds:
      raw?.allowUserIds !== undefined
        ? normalizeAllowOpenIds(raw.allowUserIds)
        : normalizeAllowOpenIds(base.allowUserIds),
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

function normalizeSlackSection(raw = {}, base = DEFAULT_CONFIG.slack) {
  let botToken = base.botToken || '';
  if (raw?.clearBotToken === true) {
    botToken = '';
  } else if (typeof raw?.botToken === 'string') {
    const candidate = raw.botToken.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      botToken = candidate;
    }
  }

  let appToken = base.appToken || '';
  if (raw?.clearAppToken === true) {
    appToken = '';
  } else if (typeof raw?.appToken === 'string') {
    const candidate = raw.appToken.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      appToken = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    botToken,
    appToken,
    groupRequireMention:
      typeof raw?.groupRequireMention === 'boolean'
        ? raw.groupRequireMention
        : base.groupRequireMention !== false,
    threadMode:
      typeof raw?.threadMode === 'boolean' ? raw.threadMode : base.threadMode !== false,
    allowUserIds:
      raw?.allowUserIds !== undefined
        ? normalizeAllowOpenIds(raw.allowUserIds)
        : normalizeAllowOpenIds(base.allowUserIds),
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

function normalizeTelegramApiBaseUrl(rawUrl, fallback = 'https://api.telegram.org') {
  const clean = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!clean) return String(fallback || 'https://api.telegram.org').replace(/\/+$/, '');
  return /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
}

function normalizeTelegramSection(raw = {}, base = DEFAULT_CONFIG.telegram) {
  let botToken = base.botToken || '';
  if (raw?.clearBotToken === true) {
    botToken = '';
  } else if (typeof raw?.botToken === 'string') {
    const candidate = raw.botToken.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      botToken = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    botToken,
    apiBaseUrl: normalizeTelegramApiBaseUrl(
      raw?.apiBaseUrl !== undefined ? raw.apiBaseUrl : base.apiBaseUrl,
      base.apiBaseUrl || DEFAULT_CONFIG.telegram.apiBaseUrl
    ),
    groupRequireMention:
      typeof raw?.groupRequireMention === 'boolean'
        ? raw.groupRequireMention
        : base.groupRequireMention !== false,
    allowUserIds:
      raw?.allowUserIds !== undefined
        ? normalizeAllowOpenIds(raw.allowUserIds)
        : normalizeAllowOpenIds(base.allowUserIds),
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

function normalizeDiscordSection(raw = {}, base = DEFAULT_CONFIG.discord) {
  let botToken = base.botToken || '';
  if (raw?.clearBotToken === true) {
    botToken = '';
  } else if (typeof raw?.botToken === 'string') {
    const candidate = raw.botToken.trim();
    if (candidate && candidate !== MASKED_SECRET_SENTINEL) {
      botToken = candidate;
    }
  }

  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    botToken,
    groupRequireMention:
      typeof raw?.groupRequireMention === 'boolean'
        ? raw.groupRequireMention
        : base.groupRequireMention !== false,
    allowUserIds:
      raw?.allowUserIds !== undefined
        ? normalizeAllowOpenIds(raw.allowUserIds)
        : normalizeAllowOpenIds(base.allowUserIds),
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

function normalizeWhatsappSection(raw = {}, base = DEFAULT_CONFIG.whatsapp) {
  const parsedTimeout = Number(raw?.turnTimeoutMs ?? base.turnTimeoutMs ?? 600000);
  const turnTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.min(3600000, Math.max(10000, Math.round(parsedTimeout)))
    : 600000;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    selfOnly:
      typeof raw?.selfOnly === 'boolean' ? raw.selfOnly : base.selfOnly !== false,
    allowNumbers:
      raw?.allowNumbers !== undefined
        ? normalizeAllowOpenIds(raw.allowNumbers)
        : normalizeAllowOpenIds(base.allowNumbers),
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
  const baseDingtalk = existing?.dingtalk ?? DEFAULT_CONFIG.dingtalk;
  const baseWechat = existing?.wechat ?? DEFAULT_CONFIG.wechat;
  const baseWecom = existing?.wecom ?? DEFAULT_CONFIG.wecom;
  const baseSlack = existing?.slack ?? DEFAULT_CONFIG.slack;
  const baseTelegram = existing?.telegram ?? DEFAULT_CONFIG.telegram;
  const baseDiscord = existing?.discord ?? DEFAULT_CONFIG.discord;
  const baseWhatsapp = existing?.whatsapp ?? DEFAULT_CONFIG.whatsapp;
  const hasFeishuKey = Boolean(incoming?.feishu && typeof incoming.feishu === 'object');
  const hasQqKey = Boolean(incoming?.qq && typeof incoming.qq === 'object');
  const hasDingtalkKey = Boolean(incoming?.dingtalk && typeof incoming.dingtalk === 'object');
  const hasWechatKey = Boolean(incoming?.wechat && typeof incoming.wechat === 'object');
  const hasWecomKey = Boolean(incoming?.wecom && typeof incoming.wecom === 'object');
  const hasSlackKey = Boolean(incoming?.slack && typeof incoming.slack === 'object');
  const hasTelegramKey = Boolean(incoming?.telegram && typeof incoming.telegram === 'object');
  const hasDiscordKey = Boolean(incoming?.discord && typeof incoming.discord === 'object');
  const hasWhatsappKey = Boolean(incoming?.whatsapp && typeof incoming.whatsapp === 'object');
  const isFlatFeishu =
    !hasFeishuKey &&
    !hasQqKey &&
    !hasDingtalkKey &&
    !hasWechatKey &&
    !hasWecomKey &&
    !hasSlackKey &&
    !hasTelegramKey &&
    !hasDiscordKey &&
    !hasWhatsappKey;

  const rawFeishu = hasFeishuKey ? incoming.feishu : isFlatFeishu ? incoming : {};
  const rawQq = hasQqKey ? incoming.qq : {};
  const rawDingtalk = hasDingtalkKey ? incoming.dingtalk : {};
  const rawWechat = hasWechatKey ? incoming.wechat : {};
  const rawWecom = hasWecomKey ? incoming.wecom : {};
  const rawSlack = hasSlackKey ? incoming.slack : {};
  const rawTelegram = hasTelegramKey ? incoming.telegram : {};
  const rawDiscord = hasDiscordKey ? incoming.discord : {};
  const rawWhatsapp = hasWhatsappKey ? incoming.whatsapp : {};

  return {
    feishu: normalizeFeishuSection(rawFeishu, baseFeishu),
    qq: normalizeQqSection(rawQq, baseQq),
    dingtalk: normalizeDingtalkSection(rawDingtalk, baseDingtalk),
    wechat: normalizeWechatSection(rawWechat, baseWechat),
    wecom: normalizeWecomSection(rawWecom, baseWecom),
    slack: normalizeSlackSection(rawSlack, baseSlack),
    telegram: normalizeTelegramSection(rawTelegram, baseTelegram),
    discord: normalizeDiscordSection(rawDiscord, baseDiscord),
    whatsapp: normalizeWhatsappSection(rawWhatsapp, baseWhatsapp),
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
  const dingtalk = config?.dingtalk ?? DEFAULT_CONFIG.dingtalk;
  const wechat = config?.wechat ?? DEFAULT_CONFIG.wechat;
  const wecom = config?.wecom ?? DEFAULT_CONFIG.wecom;
  const slack = config?.slack ?? DEFAULT_CONFIG.slack;
  const telegram = config?.telegram ?? DEFAULT_CONFIG.telegram;
  const discord = config?.discord ?? DEFAULT_CONFIG.discord;
  const whatsapp = config?.whatsapp ?? DEFAULT_CONFIG.whatsapp;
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
    dingtalk: {
      ...dingtalk,
      clientSecret: '',
      hasClientSecret: Boolean(dingtalk.clientSecret),
      clientSecretMasked: maskSecret(dingtalk.clientSecret),
    },
    wechat: {
      ...wechat,
      botToken: '',
      hasBotToken: Boolean(wechat.botToken),
      botTokenMasked: maskSecret(wechat.botToken),
    },
    wecom: {
      ...wecom,
      secret: '',
      hasSecret: Boolean(wecom.secret),
      secretMasked: maskSecret(wecom.secret),
    },
    slack: {
      ...slack,
      botToken: '',
      hasBotToken: Boolean(slack.botToken),
      botTokenMasked: maskSecret(slack.botToken),
      appToken: '',
      hasAppToken: Boolean(slack.appToken),
      appTokenMasked: maskSecret(slack.appToken),
    },
    telegram: {
      ...telegram,
      botToken: '',
      hasBotToken: Boolean(telegram.botToken),
      botTokenMasked: maskSecret(telegram.botToken),
    },
    discord: {
      ...discord,
      botToken: '',
      hasBotToken: Boolean(discord.botToken),
      botTokenMasked: maskSecret(discord.botToken),
    },
    whatsapp: {
      ...whatsapp,
    },
  };
}
