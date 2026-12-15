import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgyClient } from './lib/agy-client.mjs';
import {
  loadConfig,
  maskConfigForUi,
  normalizeConfig,
  resolveBindingsPath,
  resolveDataDir,
  saveConfig,
} from './lib/config.mjs';
import { createFeishuChannel } from './lib/feishu-channel.mjs';
import { startHookServer } from './lib/hook-server.mjs';
import { createRouter } from './lib/router.mjs';
import { BindingStore } from './lib/store.mjs';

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

  const router = createRouter({
    getConfig: () => config,
    store,
    agyClient,
    feishuChannel,
    appDataDir: env.ANTIGRAVITY_APP_DATA_DIR || '',
    logger,
  });

  const hookServer = await startHookServer({
    dataDir,
    onHookEvent: router.onHookEvent,
    logger,
  });

  function buildStatePayload() {
    return {
      config: maskConfigForUi(config),
      status: feishuChannel.getStatus(),
      bindings: store.list(),
      logs: router.getLogs().slice(-50).reverse(),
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
          body: JSON.stringify(buildStatePayload()),
        };
      }

      if (pathname === '/api/config' && method === 'POST') {
        config = saveConfig(dataDir, data || {});
        await feishuChannel.start(config, router.handleIncomingMessage);
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(buildStatePayload()),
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
          body: JSON.stringify(buildStatePayload()),
        };
      }

      if (pathname === '/api/feishu/disconnect' && method === 'POST') {
        await feishuChannel.stop();
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(buildStatePayload()),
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
          body: JSON.stringify(buildStatePayload()),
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
  }

  async function shutdown() {
    await feishuChannel.stop();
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
