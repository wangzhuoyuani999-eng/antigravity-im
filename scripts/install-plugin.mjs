import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

function resolvePluginTarget() {
  const geminiBase =
    String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  return join(geminiBase, 'config', 'plugins', 'antigravity-im');
}

function removeExistingLink(targetPath) {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    if (process.platform === 'win32') {
      rmSync(targetPath, { recursive: true, force: true });
    } else {
      unlinkSync(targetPath);
    }
    return true;
  }
  return false;
}

function shouldCopyEntry(src) {
  const rel = src.slice(REPO_ROOT.length).replace(/\\/g, '/');
  if (
    rel === '/.git' ||
    rel.startsWith('/.git/') ||
    rel === '/tmp' ||
    rel.startsWith('/tmp/') ||
    rel === '/test' ||
    rel.startsWith('/test/')
  ) {
    return false;
  }
  if (/^\/[^/]+\.tgz$/i.test(rel)) {
    return false;
  }
  return true;
}

function installRuntimeDeps(target) {
  const probePkg = join(target, 'node_modules', '@larksuiteoapi', 'node-sdk');
  if (existsSync(probePkg)) {
    return;
  }
  console.log(`Installing runtime dependencies in ${target}...`);
  const isWin = process.platform === 'win32';
  const npmCmd = isWin ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: target,
    stdio: 'inherit',
    shell: isWin,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`npm install exited with status ${res.status ?? 1}`);
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const uninstall = args.has('--uninstall');
  const force = args.has('--force');
  const linkMode = args.has('--link');
  const copyMode = args.has('--copy') && !linkMode;
  const noDeps = args.has('--no-deps');

  const target = resolvePluginTarget();

  if (uninstall) {
    if (!existsSync(target)) {
      console.log(`Plugin not installed at ${target}`);
      return;
    }
    const stat = lstatSync(target);
    if (!stat.isSymbolicLink() && !force) {
      console.error(
        `Refusing to remove non-symlink directory ${target} without --force.`
      );
      process.exitCode = 1;
      return;
    }
    rmSync(target, { recursive: true, force: true });
    console.log(`Uninstalled plugin from ${target}`);
    return;
  }

  mkdirSync(dirname(target), { recursive: true });

  if (existsSync(target)) {
    const removedLink = removeExistingLink(target);
    if (!removedLink) {
      if (!force) {
        console.error(
          `Target already exists and is not a symlink: ${target}\nPass --force to replace it.`
        );
        process.exitCode = 1;
        return;
      }
      rmSync(target, { recursive: true, force: true });
    }
  }

  if (copyMode) {
    cpSync(REPO_ROOT, target, {
      recursive: true,
      filter: shouldCopyEntry,
    });
    console.log(`Copied plugin to ${target}`);
    if (!noDeps) {
      installRuntimeDeps(target);
    }
  } else {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(REPO_ROOT, target, linkType);
    console.log(`Linked plugin (${linkType}): ${target} -> ${REPO_ROOT}`);
  }

  console.log('\nNext steps:');
  console.log('1. Open Antigravity and enable/open the "Antigravity IM" plugin panel.');
  console.log(
    '2. Choose Feishu/Lark, QQ, DingTalk, WeChat, WeCom, Slack, Telegram, Discord, or WhatsApp and scan the QR code or enter bot credentials to connect.'
  );
}

main();
