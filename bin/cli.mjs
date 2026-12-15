#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function readPackageVersion() {
  const raw = readFileSync(join(ROOT, 'package.json'), 'utf8');
  return JSON.parse(raw).version;
}

function printHelp() {
  console.log(`antigravity-im v${readPackageVersion()}

Usage:
  antigravity-im <command> [options]

Commands:
  install [--force] [--copy] [--link] [--no-deps]
      Install plugin into ~/.gemini/config/plugins/antigravity-im (defaults to --copy)
  uninstall [--force]
      Remove installed plugin from ~/.gemini/config/plugins/antigravity-im
  dev
      Start standalone sidecar dashboard & IM bridge (PORT env overrides 3849)
  fix-win-wrappers [--junction <dir>]
      Fix Windows non-ASCII username sidecar wrapper scripts and Antigravity shortcuts
  --help, -h, help
      Show this help message
  --version, -v, version
      Show package version`);
}

function runScript(scriptRelPath, args = []) {
  const scriptPath = join(ROOT, scriptRelPath);
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    stdio: 'inherit',
  });
  if (res.error) {
    console.error(res.error.message || res.error);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

const [, , rawCommand, ...rest] = process.argv;
const command = String(rawCommand || '').trim();

if (!command || command === '--help' || command === '-h' || command === 'help') {
  printHelp();
  process.exit(0);
}

if (command === '--version' || command === '-v' || command === 'version') {
  console.log(readPackageVersion());
  process.exit(0);
}

if (command === 'install') {
  const hasCopy = rest.includes('--copy');
  const hasLink = rest.includes('--link');
  const forwarded = !hasCopy && !hasLink ? ['--copy', ...rest] : rest;
  runScript('scripts/install-plugin.mjs', forwarded);
} else if (command === 'uninstall') {
  runScript('scripts/install-plugin.mjs', ['--uninstall', ...rest]);
} else if (command === 'dev') {
  runScript('sidecars/feishu-bridge/main.mjs', rest);
} else if (command === 'fix-win-wrappers') {
  runScript('scripts/fix-win-wrappers.mjs', rest);
} else {
  console.error(`Unknown command: ${command}\n`);
  printHelp();
  process.exit(1);
}
