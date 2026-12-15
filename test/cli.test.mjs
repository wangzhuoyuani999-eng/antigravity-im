import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const CLI_PATH = join(REPO_ROOT, 'bin', 'cli.mjs');

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('CLI --version and --help output expected version and subcommands', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

  const verRes = runCli(['--version']);
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout.trim(), pkg.version);

  const helpRes = runCli(['--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /\binstall\b/);
  assert.match(helpRes.stdout, /\buninstall\b/);
  assert.match(helpRes.stdout, /\bdev\b/);
  assert.match(helpRes.stdout, /\bfix-win-wrappers\b/);
});

test('CLI install --force --no-deps copies plugin files without test/ and uninstall --force removes them', () => {
  const tempGeminiDir = mkdtempSync(join(tmpdir(), 'agy-im-cli-test-'));
  const targetDir = join(tempGeminiDir, 'config', 'plugins', 'antigravity-im');

  try {
    const installRes = runCli(['install', '--force', '--no-deps'], {
      ANTIGRAVITY_GEMINI_DIR: tempGeminiDir,
    });
    assert.equal(installRes.status, 0, installRes.stderr);

    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);
    assert.equal(existsSync(join(targetDir, 'hooks.json')), true);
    assert.equal(existsSync(join(targetDir, 'sidecars', 'feishu-bridge', 'main.mjs')), true);
    assert.equal(existsSync(join(targetDir, 'test')), false);

    const uninstallRes = runCli(['uninstall', '--force'], {
      ANTIGRAVITY_GEMINI_DIR: tempGeminiDir,
    });
    assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
    assert.equal(existsSync(targetDir), false);
  } finally {
    rmSync(tempGeminiDir, { recursive: true, force: true });
  }
});
