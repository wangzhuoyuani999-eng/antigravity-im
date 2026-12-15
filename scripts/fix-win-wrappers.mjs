import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function parseArgs(argv) {
  let junctionDir = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--junction' && i + 1 < argv.length) {
      junctionDir = argv[++i];
    } else if (arg.startsWith('--junction=')) {
      junctionDir = arg.slice('--junction='.length);
    }
  }
  return { junctionDir: String(junctionDir || '').trim() };
}

function resolveAppDataDir(env = process.env) {
  const explicit = String(env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (explicit) return explicit;
  return join(homedir(), '.gemini', 'antigravity');
}

function writeAsciiCrlf(filePath, lines) {
  const content = `${lines.join('\r\n')}\r\n`;
  writeFileSync(filePath, content, { encoding: 'ascii' });
}

function repairWrapper(filePath, lines) {
  const parentDir = dirname(filePath);
  if (!existsSync(filePath) && !existsSync(parentDir)) {
    return false;
  }
  mkdirSync(parentDir, { recursive: true });
  writeAsciiCrlf(filePath, lines);
  return true;
}

function ensureJunctionAndShortcuts(junctionDir, localAppData) {
  if (/[^\x00-\x7F]/.test(junctionDir)) {
    throw new Error(`Junction path must be pure ASCII: ${junctionDir}`);
  }
  const absJunction = resolve(junctionDir);
  const targetDir = join(localAppData, 'Programs', 'antigravity');
  if (!existsSync(join(targetDir, 'Antigravity.exe'))) {
    throw new Error(`Antigravity installation not found at ${targetDir}`);
  }

  if (existsSync(absJunction)) {
    const stat = lstatSync(absJunction);
    if (!stat.isSymbolicLink()) {
      throw new Error(`Junction path already exists and is not a link: ${absJunction}`);
    }
    console.log(`Junction already exists: ${absJunction} -> ${readlinkSync(absJunction)}`);
  } else {
    mkdirSync(dirname(absJunction), { recursive: true });
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'New-Item -ItemType Junction -Path $env:AGY_JUNCTION_PATH -Target $env:AGY_TARGET_PATH | Out-Null',
      ],
      {
        env: {
          ...process.env,
          AGY_JUNCTION_PATH: absJunction,
          AGY_TARGET_PATH: targetDir,
        },
        stdio: 'inherit',
      }
    );
    console.log(`Created junction: ${absJunction} -> ${targetDir}`);
  }

  const psUpdateShortcuts = [
    '$shell = New-Object -ComObject WScript.Shell',
    '$junction = $env:AGY_JUNCTION_PATH',
    '$exePath = Join-Path $junction "Antigravity.exe"',
    '$shortcuts = @(',
    '  (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs\\Antigravity.lnk"),',
    '  (Join-Path $env:USERPROFILE "Desktop\\Antigravity.lnk")',
    ')',
    'foreach ($lnk in $shortcuts) {',
    '  if (Test-Path $lnk) {',
    '    $sc = $shell.CreateShortcut($lnk)',
    '    $sc.TargetPath = $exePath',
    '    $sc.WorkingDirectory = $junction',
    '    $sc.Save()',
    '    Write-Output "Updated shortcut: $lnk -> $exePath"',
    '  }',
    '}',
  ].join('\n');

  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psUpdateShortcuts],
    {
      env: { ...process.env, AGY_JUNCTION_PATH: absJunction },
      stdio: 'inherit',
    }
  );
}

function main() {
  if (process.platform !== 'win32') {
    console.log('fix-win-wrappers: only needed on Windows; nothing to do.');
    return;
  }

  const { junctionDir } = parseArgs(process.argv.slice(2));
  const appData = String(process.env.APPDATA || '').trim();
  const localAppData = String(process.env.LOCALAPPDATA || '').trim();
  const agyAppDataDir = resolveAppDataDir();

  if (!appData || !localAppData) {
    throw new Error('APPDATA and LOCALAPPDATA environment variables are required on Windows.');
  }

  const agyNodePath = join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
  const agentApiPath = join(agyAppDataDir, 'bin', 'agentapi.bat');

  const fixedAgyNode = repairWrapper(agyNodePath, [
    '@echo off',
    'set ELECTRON_RUN_AS_NODE=1',
    '"%LOCALAPPDATA%\\Programs\\antigravity\\Antigravity.exe" %*',
  ]);
  if (fixedAgyNode) {
    console.log(`Repaired wrapper: ${agyNodePath}`);
  }

  const fixedAgentApi = repairWrapper(agentApiPath, [
    '@echo off',
    '"%LOCALAPPDATA%\\Programs\\antigravity\\resources\\bin\\language_server.exe" agentapi %*',
  ]);
  if (fixedAgentApi) {
    console.log(`Repaired wrapper: ${agentApiPath}`);
  }

  if (junctionDir) {
    ensureJunctionAndShortcuts(junctionDir, localAppData);
  }

  console.log('\nDone. Restart Antigravity if sidecars previously exceeded max retries.');
}

main();
