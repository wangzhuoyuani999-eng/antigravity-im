import { randomBytes } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { atomicWriteJson, readJsonSafe, resolveRuntimePath } from './config.mjs';

export function startHookServer({ dataDir, onHookEvent, logger = console }) {
  const token = randomBytes(24).toString('hex');
  const runtimePath = resolveRuntimePath(dataDir);

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/hook') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"Not Found"}');
      return;
    }

    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"Unauthorized"}');
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 2 * 1024 * 1024) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end('{"error":"Payload too large"}');
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        const parsed = body ? JSON.parse(body) : {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');

        Promise.resolve(onHookEvent?.(parsed)).catch((err) => {
          logger?.error?.('[hook-server] onHookEvent error:', err);
        });
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"error":"Invalid JSON"}');
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      atomicWriteJson(
        runtimePath,
        {
          port,
          token,
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        },
        { mode: 0o600 }
      );

      resolve({
        port,
        token,
        runtimePath,
        close() {
          return new Promise((resClose) => {
            try {
              const current = readJsonSafe(runtimePath, null);
              if (current?.pid === process.pid && existsSync(runtimePath)) {
                unlinkSync(runtimePath);
              }
            } catch {
              // Ignore cleanup errors
            }
            server.close(() => resClose());
          });
        },
      });
    });
  });
}
