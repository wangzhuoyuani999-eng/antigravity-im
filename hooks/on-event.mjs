import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function resolveDataDir() {
  const explicit = String(process.env.ANTIGRAVITY_IM_DATA_DIR || '').trim();
  if (explicit) return explicit;
  const appDataDir =
    String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() ||
    join(homedir(), '.gemini', 'antigravity');
  return join(appDataDir, 'antigravity-im');
}

function readStdinAll() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

async function main() {
  let payload = {};
  let hookEventName = '';

  try {
    const raw = await readStdinAll();
    if (raw.trim()) {
      payload = JSON.parse(raw);
      hookEventName = String(payload?.hookEventName || '');
    }
  } catch {
    payload = {};
  }

  try {
    const runtimePath = join(resolveDataDir(), 'runtime.json');
    if (existsSync(runtimePath)) {
      const runtime = JSON.parse(readFileSync(runtimePath, 'utf8'));
      if (runtime?.port && runtime?.token) {
        await fetch(`http://127.0.0.1:${runtime.port}/hook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${runtime.token}`,
          },
          body: JSON.stringify({
            event: hookEventName,
            payload,
          }),
          signal: AbortSignal.timeout(1500),
        });
      }
    }
  } catch {
    // Fail-open: never block Antigravity agent loop if sidecar isn't running
  }

  if (hookEventName === 'Stop') {
    process.stdout.write('{"decision":"allow"}\n');
  } else {
    process.stdout.write('{}\n');
  }
}

await main();
