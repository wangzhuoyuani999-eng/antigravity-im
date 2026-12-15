import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgyClient } from './lib/agy-client.mjs';
import {
  loadConfig,
  maskConfigForUi,
  normalizeAllowOpenIds,
  normalizeConfig,
  resolveBindingsPath,
  resolveDataDir,
  saveConfig,
} from './lib/config.mjs';
import { createDingtalkChannel } from './lib/dingtalk-channel.mjs';
import { createDingtalkQrManager } from './lib/dingtalk-qr.mjs';
import { createDiscordChannel } from './lib/discord-channel.mjs';
import { createFeishuChannel } from './lib/feishu-channel.mjs';
import { createFeishuQrManager } from './lib/feishu-qr.mjs';
import { startHookServer } from './lib/hook-server.mjs';
import { createQqChannel } from './lib/qq-channel.mjs';
import { createQqQrManager } from './lib/qq-qr.mjs';
import { createRouter } from './lib/router.mjs';
import { createSlackChannel } from './lib/slack-channel.mjs';
import { BindingStore } from './lib/store.mjs';
import { createTelegramChannel } from './lib/telegram-channel.mjs';
import { createWechatChannel } from './lib/wechat-channel.mjs';
import { createWechatQrManager } from './lib/wechat-qr.mjs';
import { createWecomChannel } from './lib/wecom-channel.mjs';
import { createWecomQrManager } from './lib/wecom-qr.mjs';
import { createWhatsappChannel } from './lib/whatsapp-channel.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

function isDirectEntry(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const modPath = realpathSync(fileURLToPath(moduleUrl));
    const argPath = realpathSync(resolve(argv1));
    return process.platform === 'win32'
      ? modPath.toLowerCase() === argPath.toLowerCase()
      : modPath === argPath;
  } catch {
    return false;
  }
}

function readAsset(name) {
  const filePath = join(HERE, name);
  if (!existsSync(filePath)) return '';
  return readFileSync(filePath, 'utf8');
}

function isLocalRequest(req) {
  const host = String(req?.headers?.host || '').trim().toLowerCase();
  if (host && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) {
    return false;
  }
  const origin = String(req?.headers?.origin || '').trim().toLowerCase();
  if (
    origin &&
    origin !== 'null' &&
    !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin) &&
    !/^(vscode-webview|antigravity):\/\//.test(origin)
  ) {
    return false;
  }
  return true;
}

export async function createBridgeRuntime({
  dataDir = resolveDataDir(),
  env = process.env,
  logger = console,
} = {}) {
  let config = loadConfig(dataDir);
  const store = new BindingStore(resolveBindingsPath(dataDir));
  const agyClient = createAgyClient({ env });
  const feishuChannel = createFeishuChannel({ logger });
  const qqChannel = createQqChannel({ logger });
  const dingtalkChannel = createDingtalkChannel({ logger });
  const wechatChannel = createWechatChannel({ logger });
  const wecomChannel = createWecomChannel({ logger });
  const slackChannel = createSlackChannel({ logger });
  const telegramChannel = createTelegramChannel({ logger });
  const discordChannel = createDiscordChannel({ logger });
  const whatsappChannel = createWhatsappChannel({ dataDir, logger });
  const qrManager = createFeishuQrManager({
    logger,
    onComplete: async ({ appId, appSecret, domain, openId, addSelfToAllowlist }) => {
      let updatedAllowOpenIds;
      if (addSelfToAllowlist && openId) {
        updatedAllowOpenIds = normalizeAllowOpenIds([
          ...(config?.feishu?.allowOpenIds || []),
          openId,
        ]);
      }
      config = saveConfig(dataDir, {
        feishu: {
          enabled: true,
          domain,
          appId,
          appSecret,
          ...(updatedAllowOpenIds ? { allowOpenIds: updatedAllowOpenIds } : {}),
        },
      });
      const status = await feishuChannel.start(config, router.handleIncomingMessage);
      return { botName: status?.botName || '' };
    },
  });
  const qqQrManager = createQqQrManager({
    logger,
    onComplete: async ({ appId, appSecret, openId, addSelfToAllowlist }) => {
      let updatedAllowOpenIds;
      if (addSelfToAllowlist && openId) {
        updatedAllowOpenIds = normalizeAllowOpenIds([
          ...(config?.qq?.allowOpenIds || []),
          openId,
        ]);
      }
      config = saveConfig(dataDir, {
        qq: {
          enabled: true,
          appId,
          appSecret,
          ...(updatedAllowOpenIds ? { allowOpenIds: updatedAllowOpenIds } : {}),
        },
      });
      const status = await qqChannel.start(config, router.handleIncomingQqMessage);
      return { botName: status?.botName || '' };
    },
  });
  const dingtalkQrManager = createDingtalkQrManager({
    logger,
    onComplete: async ({ clientId, clientSecret }) => {
      config = saveConfig(dataDir, {
        dingtalk: {
          enabled: true,
          clientId,
          clientSecret,
        },
      });
      const status = await dingtalkChannel.start(config, router.handleIncomingDingtalkMessage);
      return { botName: status?.botName || '' };
    },
  });
  const wechatQrManager = createWechatQrManager({
    logger,
    onComplete: async ({ botToken, botId, userId, baseUrl, addSelfToAllowlist }) => {
      let updatedAllowUserIds;
      if (addSelfToAllowlist && userId) {
        updatedAllowUserIds = normalizeAllowOpenIds([
          ...(config?.wechat?.allowUserIds || []),
          userId,
        ]);
      }
      config = saveConfig(dataDir, {
        wechat: {
          enabled: true,
          botToken,
          botId,
          userId,
          baseUrl,
          ...(updatedAllowUserIds ? { allowUserIds: updatedAllowUserIds } : {}),
        },
      });
      const status = await wechatChannel.start(config, router.handleIncomingWechatMessage);
      return { botName: status?.botName || botId || '' };
    },
  });
  const wecomQrManager = createWecomQrManager({
    logger,
    onComplete: async ({ botId, secret }) => {
      config = saveConfig(dataDir, {
        wecom: {
          enabled: true,
          botId,
          secret,
        },
      });
      const status = await wecomChannel.start(config, router.handleIncomingWecomMessage);
      return { botName: status?.botName || botId || '' };
    },
  });

  let modelCatalogCache = { models: [], defaultModelId: '', fetchedAt: 0 };

  async function getModelCatalog({ force = false } = {}) {
    const now = Date.now();
    if (
      !force &&
      modelCatalogCache.models.length > 0 &&
      now - modelCatalogCache.fetchedAt < 30000
    ) {
      return {
        models: modelCatalogCache.models,
        defaultModelId: modelCatalogCache.defaultModelId,
      };
    }
    try {
      const fresh = await agyClient.listModels();
      if (Array.isArray(fresh?.models) && fresh.models.length > 0) {
        modelCatalogCache = {
          models: fresh.models,
          defaultModelId: fresh.defaultModelId || '',
          fetchedAt: now,
        };
      }
      return {
        models: fresh?.models?.length ? fresh.models : modelCatalogCache.models,
        defaultModelId: fresh?.defaultModelId || modelCatalogCache.defaultModelId || '',
      };
    } catch {
      return {
        models: modelCatalogCache.models,
        defaultModelId: modelCatalogCache.defaultModelId,
      };
    }
  }

  const router = createRouter({
    getConfig: () => config,
    store,
    agyClient,
    feishuChannel,
    qqChannel,
    dingtalkChannel,
    wechatChannel,
    wecomChannel,
    slackChannel,
    telegramChannel,
    discordChannel,
    whatsappChannel,
    getModelCatalog,
    appDataDir: env.ANTIGRAVITY_APP_DATA_DIR || '',
    logger,
  });

  const hookServer = await startHookServer({
    dataDir,
    onHookEvent: router.onHookEvent,
    logger,
  });

  async function buildStatePayload() {
    const catalog = await getModelCatalog();
    return {
      config: maskConfigForUi(config),
      status: feishuChannel.getStatus(),
      qqStatus: qqChannel.getStatus(),
      dingtalkStatus: dingtalkChannel.getStatus(),
      wechatStatus: wechatChannel.getStatus(),
      wecomStatus: wecomChannel.getStatus(),
      slackStatus: slackChannel.getStatus(),
      telegramStatus: telegramChannel.getStatus(),
      discordStatus: discordChannel.getStatus(),
      whatsappStatus: whatsappChannel.getStatus(),
      bindings: store.list(),
      logs: router.getLogs().slice(-50).reverse(),
      models: catalog.models,
      defaultModelId: catalog.defaultModelId,
      qr: qrManager.getState(),
      qqQr: qqQrManager.getState(),
      dingtalkQr: dingtalkQrManager.getState(),
      wechatQr: wechatQrManager.getState(),
      wecomQr: wecomQrManager.getState(),
      whatsappQr: whatsappChannel.getQrState(),
      runtime: {
        lsAvailable: agyClient.isLsAvailable(),
        dataDir,
        hookPort: hookServer.port,
        activeTurnCount: router.getActiveTurnCount(),
        pid: process.pid,
      },
    };
  }

  async function handleApi(pathname, method, data, req) {
    if (req && !isLocalRequest(req)) {
      return {
        status: 403,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: 'Forbidden host or origin' }),
      };
    }

    try {
      if (pathname === '/api/state' && method === 'GET') {
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/config' && method === 'POST') {
        config = saveConfig(dataDir, data || {});
        await feishuChannel.start(config, router.handleIncomingMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/feishu/test' && method === 'POST') {
        const candidate = normalizeConfig(data || {}, config);
        const info = await feishuChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/feishu/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await feishuChannel.start(config, router.handleIncomingMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/feishu/disconnect' && method === 'POST') {
        await feishuChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/feishu/qr/start' && method === 'POST') {
        await qrManager.start({
          domain: data?.domain,
          addSelfToAllowlist: Boolean(data?.addSelfToAllowlist),
        });
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/feishu/qr/cancel' && method === 'POST') {
        qrManager.cancel();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/qq/config' && method === 'POST') {
        const qqPayload = data?.qq && typeof data.qq === 'object' ? data.qq : data || {};
        config = saveConfig(dataDir, { qq: qqPayload });
        await qqChannel.start(config, router.handleIncomingQqMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/qq/test' && method === 'POST') {
        const qqPayload = data?.qq && typeof data.qq === 'object' ? data.qq : data || {};
        const candidate = normalizeConfig({ qq: qqPayload }, config);
        const info = await qqChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/qq/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await qqChannel.start(config, router.handleIncomingQqMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/qq/disconnect' && method === 'POST') {
        await qqChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/qq/qr/start' && method === 'POST') {
        await qqQrManager.start({
          addSelfToAllowlist: Boolean(data?.addSelfToAllowlist),
        });
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/qq/qr/cancel' && method === 'POST') {
        qqQrManager.cancel();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/dingtalk/config' && method === 'POST') {
        const dtPayload =
          data?.dingtalk && typeof data.dingtalk === 'object' ? data.dingtalk : data || {};
        config = saveConfig(dataDir, { dingtalk: dtPayload });
        await dingtalkChannel.start(config, router.handleIncomingDingtalkMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/dingtalk/test' && method === 'POST') {
        const dtPayload =
          data?.dingtalk && typeof data.dingtalk === 'object' ? data.dingtalk : data || {};
        const candidate = normalizeConfig({ dingtalk: dtPayload }, config);
        const info = await dingtalkChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/dingtalk/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await dingtalkChannel.start(config, router.handleIncomingDingtalkMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/dingtalk/disconnect' && method === 'POST') {
        await dingtalkChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/dingtalk/qr/start' && method === 'POST') {
        await dingtalkQrManager.start();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/dingtalk/qr/cancel' && method === 'POST') {
        dingtalkQrManager.cancel();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wechat/config' && method === 'POST') {
        const wxPayload =
          data?.wechat && typeof data.wechat === 'object' ? data.wechat : data || {};
        config = saveConfig(dataDir, { wechat: wxPayload });
        await wechatChannel.start(config, router.handleIncomingWechatMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wechat/test' && method === 'POST') {
        const wxPayload =
          data?.wechat && typeof data.wechat === 'object' ? data.wechat : data || {};
        const candidate = normalizeConfig({ wechat: wxPayload }, config);
        const info = await wechatChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/wechat/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await wechatChannel.start(config, router.handleIncomingWechatMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wechat/disconnect' && method === 'POST') {
        await wechatChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wechat/qr/start' && method === 'POST') {
        await wechatQrManager.start({
          addSelfToAllowlist: Boolean(data?.addSelfToAllowlist),
          localTokens: config?.wechat?.botToken ? [config.wechat.botToken] : [],
        });
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wechat/qr/cancel' && method === 'POST') {
        wechatQrManager.cancel();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wecom/config' && method === 'POST') {
        const wcPayload =
          data?.wecom && typeof data.wecom === 'object' ? data.wecom : data || {};
        config = saveConfig(dataDir, { wecom: wcPayload });
        await wecomChannel.start(config, router.handleIncomingWecomMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wecom/test' && method === 'POST') {
        const wcPayload =
          data?.wecom && typeof data.wecom === 'object' ? data.wecom : data || {};
        const candidate = normalizeConfig({ wecom: wcPayload }, config);
        const info = await wecomChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/wecom/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await wecomChannel.start(config, router.handleIncomingWecomMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wecom/disconnect' && method === 'POST') {
        await wecomChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wecom/qr/start' && method === 'POST') {
        await wecomQrManager.start();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/wecom/qr/cancel' && method === 'POST') {
        wecomQrManager.cancel();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/slack/config' && method === 'POST') {
        const slPayload =
          data?.slack && typeof data.slack === 'object' ? data.slack : data || {};
        config = saveConfig(dataDir, { slack: slPayload });
        await slackChannel.start(config, router.handleIncomingSlackMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/slack/test' && method === 'POST') {
        const slPayload =
          data?.slack && typeof data.slack === 'object' ? data.slack : data || {};
        const candidate = normalizeConfig({ slack: slPayload }, config);
        const info = await slackChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/slack/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await slackChannel.start(config, router.handleIncomingSlackMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/slack/disconnect' && method === 'POST') {
        await slackChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/telegram/config' && method === 'POST') {
        const tgPayload =
          data?.telegram && typeof data.telegram === 'object' ? data.telegram : data || {};
        config = saveConfig(dataDir, { telegram: tgPayload });
        await telegramChannel.start(config, router.handleIncomingTelegramMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/telegram/test' && method === 'POST') {
        const tgPayload =
          data?.telegram && typeof data.telegram === 'object' ? data.telegram : data || {};
        const candidate = normalizeConfig({ telegram: tgPayload }, config);
        const info = await telegramChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/telegram/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await telegramChannel.start(config, router.handleIncomingTelegramMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/telegram/disconnect' && method === 'POST') {
        await telegramChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/discord/config' && method === 'POST') {
        const dcPayload =
          data?.discord && typeof data.discord === 'object' ? data.discord : data || {};
        config = saveConfig(dataDir, { discord: dcPayload });
        await discordChannel.start(config, router.handleIncomingDiscordMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/discord/test' && method === 'POST') {
        const dcPayload =
          data?.discord && typeof data.discord === 'object' ? data.discord : data || {};
        const candidate = normalizeConfig({ discord: dcPayload }, config);
        const info = await discordChannel.testConnection(candidate);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(info),
        };
      }

      if (pathname === '/api/discord/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await discordChannel.start(config, router.handleIncomingDiscordMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/discord/disconnect' && method === 'POST') {
        await discordChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/whatsapp/config' && method === 'POST') {
        const waPayload =
          data?.whatsapp && typeof data.whatsapp === 'object' ? data.whatsapp : data || {};
        config = saveConfig(dataDir, { whatsapp: waPayload });
        await whatsappChannel.start(config, router.handleIncomingWhatsappMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/whatsapp/reconnect' && method === 'POST') {
        config = loadConfig(dataDir);
        await whatsappChannel.start(config, router.handleIncomingWhatsappMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/whatsapp/disconnect' && method === 'POST') {
        await whatsappChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/whatsapp/logout' && method === 'POST') {
        await whatsappChannel.logout();
        config = saveConfig(dataDir, { whatsapp: { enabled: false } });
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/whatsapp/qr/start' && method === 'POST') {
        await whatsappChannel.startQrLogin(config, router.handleIncomingWhatsappMessage, {
          onConnected: () => {
            config = saveConfig(dataDir, { whatsapp: { enabled: true } });
          },
        });
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/whatsapp/qr/cancel' && method === 'POST') {
        await whatsappChannel.cancelQrLogin();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      if (pathname === '/api/bindings/delete' && method === 'POST') {
        const chatKey = String(data?.chatKey || '').trim();
        if (!chatKey) {
          return {
            status: 400,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({ error: 'chatKey is required' }),
          };
        }
        store.delete(chatKey);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(await buildStatePayload()),
        };
      }

      return {
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: 'Not Found' }),
      };
    } catch (err) {
      return {
        status: 400,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      };
    }
  }

  async function bootChannel() {
    if (config?.feishu?.enabled && config?.feishu?.appId && config?.feishu?.appSecret) {
      await feishuChannel.start(config, router.handleIncomingMessage);
    }
    if (config?.qq?.enabled && config?.qq?.appId && config?.qq?.appSecret) {
      await qqChannel.start(config, router.handleIncomingQqMessage);
    }
    if (config?.dingtalk?.enabled && config?.dingtalk?.clientId && config?.dingtalk?.clientSecret) {
      await dingtalkChannel.start(config, router.handleIncomingDingtalkMessage);
    }
    if (config?.wechat?.enabled && config?.wechat?.botToken) {
      await wechatChannel.start(config, router.handleIncomingWechatMessage);
    }
    if (config?.wecom?.enabled && config?.wecom?.botId && config?.wecom?.secret) {
      await wecomChannel.start(config, router.handleIncomingWecomMessage);
    }
    if (config?.slack?.enabled && config?.slack?.botToken && config?.slack?.appToken) {
      await slackChannel.start(config, router.handleIncomingSlackMessage);
    }
    if (config?.telegram?.enabled && config?.telegram?.botToken) {
      await telegramChannel.start(config, router.handleIncomingTelegramMessage);
    }
    if (config?.discord?.enabled && config?.discord?.botToken) {
      await discordChannel.start(config, router.handleIncomingDiscordMessage);
    }
    if (config?.whatsapp?.enabled && whatsappChannel.getStatus().hasAuth) {
      await whatsappChannel.start(config, router.handleIncomingWhatsappMessage);
    }
  }

  async function shutdown() {
    qrManager.dispose();
    qqQrManager.dispose();
    dingtalkQrManager.dispose();
    wechatQrManager.dispose();
    wecomQrManager.dispose();
    whatsappChannel.dispose();
    await feishuChannel.stop();
    await qqChannel.stop();
    await dingtalkChannel.stop();
    await wechatChannel.stop();
    await wecomChannel.stop();
    await slackChannel.stop();
    await telegramChannel.stop();
    await discordChannel.stop();
    await whatsappChannel.stop();
    await hookServer.close();
  }

  return {
    handleApi,
    bootChannel,
    shutdown,
    buildStatePayload,
  };
}

function readHttpJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export async function startBridgeServer({ port = Number(process.env.PORT || 3849) } = {}) {
  const runtime = await createBridgeRuntime();
  const sdkMod = await import('sidecar_sdk').catch(() => null);

  if (sdkMod?.SidecarApp && sdkMod?.Response) {
    const { SidecarApp, Response } = sdkMod;
    const app = new SidecarApp();

    app.page('/', async () => new Response(readAsset('index.html'), {
      contentType: 'text/html; charset=utf-8',
      headers: NO_STORE_HEADERS,
    }));
    app.page('/app.js', async () => new Response(readAsset('app.js'), {
      contentType: 'application/javascript; charset=utf-8',
      headers: NO_STORE_HEADERS,
    }));
    app.page('/styles.css', async () => new Response(readAsset('styles.css'), {
      contentType: 'text/css; charset=utf-8',
      headers: NO_STORE_HEADERS,
    }));

    const routes = [
      ['/api/state', 'GET'],
      ['/api/config', 'POST'],
      ['/api/feishu/test', 'POST'],
      ['/api/feishu/reconnect', 'POST'],
      ['/api/feishu/disconnect', 'POST'],
      ['/api/feishu/qr/start', 'POST'],
      ['/api/feishu/qr/cancel', 'POST'],
      ['/api/qq/config', 'POST'],
      ['/api/qq/test', 'POST'],
      ['/api/qq/reconnect', 'POST'],
      ['/api/qq/disconnect', 'POST'],
      ['/api/qq/qr/start', 'POST'],
      ['/api/qq/qr/cancel', 'POST'],
      ['/api/dingtalk/config', 'POST'],
      ['/api/dingtalk/test', 'POST'],
      ['/api/dingtalk/reconnect', 'POST'],
      ['/api/dingtalk/disconnect', 'POST'],
      ['/api/dingtalk/qr/start', 'POST'],
      ['/api/dingtalk/qr/cancel', 'POST'],
      ['/api/wechat/config', 'POST'],
      ['/api/wechat/test', 'POST'],
      ['/api/wechat/reconnect', 'POST'],
      ['/api/wechat/disconnect', 'POST'],
      ['/api/wechat/qr/start', 'POST'],
      ['/api/wechat/qr/cancel', 'POST'],
      ['/api/wecom/config', 'POST'],
      ['/api/wecom/test', 'POST'],
      ['/api/wecom/reconnect', 'POST'],
      ['/api/wecom/disconnect', 'POST'],
      ['/api/wecom/qr/start', 'POST'],
      ['/api/wecom/qr/cancel', 'POST'],
      ['/api/slack/config', 'POST'],
      ['/api/slack/test', 'POST'],
      ['/api/slack/reconnect', 'POST'],
      ['/api/slack/disconnect', 'POST'],
      ['/api/telegram/config', 'POST'],
      ['/api/telegram/test', 'POST'],
      ['/api/telegram/reconnect', 'POST'],
      ['/api/telegram/disconnect', 'POST'],
      ['/api/discord/config', 'POST'],
      ['/api/discord/test', 'POST'],
      ['/api/discord/reconnect', 'POST'],
      ['/api/discord/disconnect', 'POST'],
      ['/api/whatsapp/config', 'POST'],
      ['/api/whatsapp/reconnect', 'POST'],
      ['/api/whatsapp/disconnect', 'POST'],
      ['/api/whatsapp/logout', 'POST'],
      ['/api/whatsapp/qr/start', 'POST'],
      ['/api/whatsapp/qr/cancel', 'POST'],
      ['/api/bindings/delete', 'POST'],
    ];

    for (const [path, method] of routes) {
      app.api(
        path,
        async (data, req) => {
          const out = await runtime.handleApi(path, method, data, req);
          return new Response(out.body, {
            status: out.status,
            contentType: out.contentType,
            headers: NO_STORE_HEADERS,
          });
        },
        method
      );
    }

    app.run();
    void runtime.bootChannel();

    const stop = async () => {
      await runtime.shutdown();
    };
    process.once('SIGTERM', () => void stop().finally(() => process.exit(0)));
    process.once('SIGINT', () => void stop().finally(() => process.exit(0)));

    return { mode: 'sidecar_sdk', runtime, stop };
  }

  // Standalone HTTP fallback for local development and smoke testing
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(readAsset('index.html'));
      return;
    }
    if (method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        ...NO_STORE_HEADERS,
      });
      res.end('// standalone mode\n');
      return;
    }
    if (method === 'GET' && pathname === '/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        ...NO_STORE_HEADERS,
      });
      res.end(readAsset('app.js'));
      return;
    }
    if (method === 'GET' && pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(readAsset('styles.css'));
      return;
    }

    if (pathname.startsWith('/api/')) {
      let data = {};
      if (method === 'POST') {
        try {
          data = await readHttpJsonBody(req);
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          return;
        }
      }
      const out = await runtime.handleApi(pathname, method, data, req);
      res.writeHead(out.status, {
        'Content-Type': out.contentType,
        ...NO_STORE_HEADERS,
      });
      res.end(out.body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end('{"error":"Not Found"}');
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`[antigravity-im] standalone dashboard listening at http://127.0.0.1:${actualPort}`);
  void runtime.bootChannel();

  const stop = async () => {
    await runtime.shutdown();
    await new Promise((resClose) => server.close(() => resClose()));
  };

  process.once('SIGTERM', () => void stop().finally(() => process.exit(0)));
  process.once('SIGINT', () => void stop().finally(() => process.exit(0)));

  return { mode: 'standalone', port: actualPort, runtime, stop };
}

if (isDirectEntry(import.meta.url)) {
  void startBridgeServer();
}
