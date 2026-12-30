#!/usr/bin/env bun
/**
 * pika-service - Manage the Pika agent as a macOS launchd service
 * Commands: install, uninstall, restart, update, reset <workspace-name>
 */
import {
  existsSync,
  lstatSync,
  realpathSync,
  chmodSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
  rmSync,
  readdirSync,
  readFileSync,
} from 'fs';
import { createHash } from 'crypto';
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { assertPathInWorkspace, assertSafeGitRef, assertSafeRepoSlug } from './path-utils.js';
import { WORKSPACES_ROOT, PORT } from './config.js';
import { fileURLToPath } from 'url';
import { spawnSync, type StdioOptions } from 'child_process';
import { PikaServiceCommand } from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..');
const LABEL = 'com.pika.agent';
const PLIST_NAME = 'com.pika.agent.plist';
const AGENT_ENTRY = 'src/agent.ts';

function which(cmd: string): string | null {
  const r = spawnSync('which', [cmd], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function run(cmd: string, args: readonly string[], opts: { cwd?: string; allowFailure?: boolean; stdio?: StdioOptions } = {}): void {
  const { allowFailure = false, cwd, stdio } = opts;
  const r = spawnSync(cmd, [...args], { encoding: 'utf8', cwd, stdio });
  if (r.status !== 0 && !allowFailure) {
    throw new Error(`Failed: ${cmd} ${args.join(' ')}\n${r.stderr ?? r.stdout}`);
  }
}

function getLaunchAgentsDir(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (!home) throw new Error('HOME not set');
  return join(home, 'Library', 'LaunchAgents');
}

function getPlistPath(): string {
  return join(getLaunchAgentsDir(), PLIST_NAME);
}

function getLaunchdPath(): string {
  const home = homedir();
  const parts: string[] = [];

  if (home) {
    parts.push(join(home, '.pika', 'bin'));
    parts.push(join(home, '.bun', 'bin'));
    parts.push(join(home, '.local', 'bin'));
  }

  const bunBinR = spawnSync('bun', ['pm', 'bin', '-g'], { encoding: 'utf8', env: { ...process.env, PATH: process.env.PATH } });
  if (bunBinR.status === 0 && bunBinR.stdout.trim()) {
    parts.push(bunBinR.stdout.trim());
  }

  const base = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'];
  for (const p of base) {
    if (!parts.includes(p)) parts.push(p);
  }

  return parts.join(':');
}

/** XML-escape strings interpolated into macOS LaunchAgent .plist documents. */
export function escapePlistXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Return true iff binaryPath is a regular file strictly inside ~/.pika/bin (never /opt/homebrew, /usr/local, etc.). */
export function isManagedPikaBinary(binaryPath: string, homeDir: string = homedir()): boolean {
  try {
    const pikaBinDir = resolve(homeDir, '.pika', 'bin');
    const resolvedBinDir = existsSync(pikaBinDir) ? realpathSync(pikaBinDir) : pikaBinDir;
    const candidate = resolve(binaryPath);
    const rel = relative(resolvedBinDir, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      const realCandidate = existsSync(candidate) ? realpathSync(candidate) : candidate;
      const realRel = relative(resolvedBinDir, realCandidate);
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) return false;
    }
    const st = lstatSync(candidate, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return false;
    const realTarget = realpathSync(candidate);
    const binWithSep = resolvedBinDir.endsWith(sep) ? resolvedBinDir : resolvedBinDir + sep;
    return realTarget.startsWith(binWithSep);
  } catch {
    return false;
  }
}

export function generatePlist(): string {
  const bunPath = which('bun') ?? join(homedir(), '.bun', 'bin', 'bun');
  const agentPath = join(PROJECT_ROOT, AGENT_ENTRY);
  const pathEnv = getLaunchdPath();
  const outLog = join(homedir(), '.pika', 'logs', 'pika-agent.log');
  const errLog = join(homedir(), '.pika', 'logs', 'pika-agent.err');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapePlistXml(LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapePlistXml(bunPath)}</string>
    <string>${escapePlistXml(agentPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapePlistXml(PROJECT_ROOT)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapePlistXml(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapePlistXml(errLog)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapePlistXml(pathEnv)}</string>
  </dict>
</dict>
</plist>
`;
}

const TUNNEL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TUNNEL_HOSTNAME_RE = /^[A-Za-z0-9.-]{1,253}$/;

/** Validate Cloudflare tunnel name to prevent CLI flag injection or path traversal. */
export function validateTunnelName(name: string): string {
  const trimmed = name.trim();
  if (!TUNNEL_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid tunnel name "${name}": must match /^[A-Za-z0-9_-]{1,64}$/.`);
  }
  return trimmed;
}

/** Validate Cloudflare tunnel hostname to prevent YAML/CLI injection. */
export function validateTunnelHostname(hostname: string): string {
  const trimmed = hostname.trim();
  if (
    !TUNNEL_HOSTNAME_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.startsWith('-') ||
    trimmed.endsWith('-') ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.')
  ) {
    throw new Error(
      `Invalid hostname "${hostname}": must match /^[A-Za-z0-9.-]{1,253}$/ with no ".." or leading/trailing "-"/".`
    );
  }
  return trimmed;
}

function getTunnelId(tunnelName: string): string | null {
  const cfDir = join(homedir(), '.cloudflared');
  if (!existsSync(cfDir)) return null;
  const files = readdirSync(cfDir);
  for (const file of files) {
    if (file.endsWith('.json')) {
      try {
        const data = JSON.parse(readFileSync(join(cfDir, file), 'utf8')) as { TunnelID?: string; TunnelName?: string };
        if (data.TunnelID && (data.TunnelName === tunnelName || file === `${tunnelName}.json`)) return data.TunnelID;
      } catch {
        /* ignore parsing errors for unrelated json files */
      }
    }
  }
  return null;
}

function setupCloudflared(): { cloudflared: string; tunnelName: string; configPath: string } {
  const managedBinDir = join(homedir(), '.pika', 'bin');
  const managedDest = join(managedBinDir, 'cloudflared');
  let cloudflared = which('cloudflared') ?? (existsSync(managedDest) ? managedDest : null);
  if (cloudflared) {
    try {
      if (spawnSync(cloudflared, ['--version'], { stdio: 'ignore' }).status !== 0) {
        throw new Error('non-zero');
      }
    } catch {
      if (isManagedPikaBinary(cloudflared)) {
        console.log('🗑️ Corrupted managed cloudflared binary detected in ~/.pika/bin. Purging...');
        unlinkSync(cloudflared);
      } else {
        console.warn(`⚠️ cloudflared at ${cloudflared} failed --version check; refusing to delete binary outside ~/.pika/bin.`);
      }
      cloudflared = null;
    }
  }
  if (!cloudflared) {
    console.log('☁️  Downloading cloudflared into ~/.pika/bin...');
    mkdirSync(managedBinDir, { recursive: true, mode: 0o700 });
    const dest = managedDest;
    const architecture = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${architecture}.tgz`;
    const expectedSha = (process.env.PIKA_CLOUDFLARED_SHA256 ?? '').trim().toLowerCase();
    if (!expectedSha || !/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new Error(
        'Refusing unverified cloudflared binary download. Install cloudflared via Homebrew (brew install cloudflared) or set PIKA_CLOUDFLARED_SHA256 to the official 64-char SHA-256 digest.'
      );
    }
    run('curl', ['-fsSL', url, '-o', `${dest}.tgz`]);
    const actualSha = createHash('sha256').update(readFileSync(`${dest}.tgz`)).digest('hex').toLowerCase();
    if (actualSha !== expectedSha) {
      unlinkSync(`${dest}.tgz`);
      throw new Error(`cloudflared SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
    }
    run('tar', ['-xzf', `${dest}.tgz`, '-C', managedBinDir]);
    unlinkSync(`${dest}.tgz`);
    chmodSync(dest, 0o755);
    cloudflared = dest;
  }

  const cfDir = join(homedir(), '.cloudflared');
  if (!existsSync(cfDir)) mkdirSync(cfDir, { recursive: true, mode: 0o700 });

  const certPath = join(cfDir, 'cert.pem');
  if (!existsSync(certPath)) {
    console.log('🔒 First-time Cloudflare setup. Generating headless authentication link...');
    console.log('⚠️  CRITICAL: Copy the URL printed below and open it in your LOCAL web browser.');
    spawnSync(cloudflared, ['tunnel', 'login'], { stdio: 'inherit' });
  }

  const tunnelName = validateTunnelName(process.env.PIKA_TUNNEL_NAME || 'pika-tunnel');
  let tunnelId = getTunnelId(tunnelName);
  const configPath = join(cfDir, `${tunnelName}.yml`);

  if (!tunnelId || !existsSync(configPath)) {
    const rawHostname = prompt('\n🌐 Enter the domain or subdomain for your webhook URL (e.g., pika.yourdomain.com): ');
    if (!rawHostname) throw new Error('Hostname is required to create a permanent tunnel.');
    const hostname = validateTunnelHostname(rawHostname);

    console.log(`\n☁️  Purging phantom tunnels to guarantee pristine state...`);
    try { spawnSync(cloudflared, ['tunnel', 'delete', '-f', tunnelName], { stdio: 'ignore' }); } catch { /* ignore */ }
    if (tunnelId && existsSync(join(cfDir, `${tunnelId}.json`))) {
      unlinkSync(join(cfDir, `${tunnelId}.json`));
    }

    console.log(`☁️  Creating permanent tunnel "${tunnelName}"...`);
    run(cloudflared, ['tunnel', 'create', tunnelName]);

    tunnelId = getTunnelId(tunnelName);
    if (!tunnelId) throw new Error('Failed to retrieve Tunnel ID after creation.');

    console.log(`☁️  Routing DNS for ${hostname}...`);
    run(cloudflared, ['tunnel', 'route', 'dns', tunnelName, hostname]);

    const configContent = `tunnel: ${tunnelId}\ncredentials-file: ${join(cfDir, tunnelId + '.json')}\ningress:\n  - hostname: ${hostname}\n    service: http://localhost:${PORT}\n  - service: http_status:404\n`;
    writeFileSync(configPath, configContent, { encoding: 'utf8', mode: 0o600 });

    console.log(`\n✅ Tunnel mapped! Your GitHub App Webhook URL is: https://${hostname}`);
  }

  return { cloudflared, tunnelName, configPath };
}

export function buildTunnelPlist(
  cloudflared: string,
  configPath: string,
  tunnelName: string,
  logDir: string
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.pika.tunnel</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapePlistXml(cloudflared)}</string>
    <string>tunnel</string>
    <string>--config</string>
    <string>${escapePlistXml(configPath)}</string>
    <string>run</string>
    <string>${escapePlistXml(tunnelName)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapePlistXml(join(logDir, 'pika-tunnel.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapePlistXml(join(logDir, 'pika-tunnel.err'))}</string>
</dict>
</plist>`;
}

function cmdInstall(): void {
  if (process.platform !== 'darwin') {
    console.error('pika-service install is only supported on macOS');
    process.exit(1);
  }
  const destPath = getPlistPath();
  const tunnelPlistPath = join(getLaunchAgentsDir(), 'com.pika.tunnel.plist');

  mkdirSync(getLaunchAgentsDir(), { recursive: true });
  const logDir = join(homedir(), '.pika', 'logs');
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  writeFileSync(destPath, generatePlist(), { encoding: 'utf8', mode: 0o600 });
  // Unload silently first to guarantee idempotency on updates
  run('launchctl', ['unload', destPath], { allowFailure: true });
  run('launchctl', ['load', destPath]);

  if (process.env.PIKA_ENABLE_CLOUDFLARED === '1') {
    const { cloudflared, tunnelName, configPath } = setupCloudflared();

    const tunnelPlist = buildTunnelPlist(cloudflared, configPath, tunnelName, logDir);
    writeFileSync(tunnelPlistPath, tunnelPlist, { encoding: 'utf8', mode: 0o600 });

    run('launchctl', ['unload', tunnelPlistPath], { allowFailure: true });
    run('launchctl', ['load', tunnelPlistPath]);

    console.log('\n🚀 Success! Both Pika Agent and Cloudflare Tunnel are now running 24/7 in the background.');
    console.log('   They will automatically start together whenever your Mac reboots.');
  } else {
    console.log('\n🚀 Success! Pika Agent is now running on 127.0.0.1 in the background.');
    console.log('   Expose it with any reverse proxy or tunnel (set PIKA_ENABLE_CLOUDFLARED=1 to configure optional cloudflared).');
    console.log('   It will automatically start whenever your Mac reboots.');
  }
}

function cmdUninstall(): void {
  if (process.platform !== 'darwin') {
    console.error('pika-service uninstall is only supported on macOS');
    process.exit(1);
  }
  const destPath = getPlistPath();
  const tunnelPlistPath = join(getLaunchAgentsDir(), 'com.pika.tunnel.plist');

  if (existsSync(destPath)) {
    run('launchctl', ['unload', destPath], { allowFailure: true });
    unlinkSync(destPath);
  }
  if (existsSync(tunnelPlistPath)) {
    run('launchctl', ['unload', tunnelPlistPath], { allowFailure: true });
    unlinkSync(tunnelPlistPath);
  }
  console.log('Uninstalled and stopped both background services.');
}

function cmdRestart(): void {
  if (process.platform !== 'darwin') {
    console.error('pika-service restart is only supported on macOS');
    process.exit(1);
  }
  const destPath = getPlistPath();
  if (!existsSync(destPath)) {
    console.error('Service not installed. Run: pika-service install');
    process.exit(1);
  }
  run('launchctl', ['unload', destPath], { allowFailure: true });
  run('launchctl', ['load', destPath]);

  const tunnelPlistPath = join(getLaunchAgentsDir(), 'com.pika.tunnel.plist');
  if (existsSync(tunnelPlistPath)) {
    run('launchctl', ['unload', tunnelPlistPath], { allowFailure: true });
    run('launchctl', ['load', tunnelPlistPath]);
  }
  console.log('Services restarted.');
}

function cmdUpdate(): void {
  run('git', ['fetch', 'origin'], { cwd: PROJECT_ROOT });
  run('git', ['reset', '--hard', 'origin/main'], { cwd: PROJECT_ROOT });
  run('git', ['clean', '-fd'], { cwd: PROJECT_ROOT });
  console.log('Updated. Restarting...');
  cmdRestart();
}

function cmdReset(): void {
  const target = process.argv[3];
  const parts = target ? target.split('/') : [];

  if (parts.length < 3) {
    console.error(
      'Usage: pika-service reset <owner>/<repo>/<branch> (e.g., octocat/hello-world/feature-branch)'
    );
    process.exit(1);
  }

  const repo = assertSafeRepoSlug(`${parts[0]}/${parts[1]}`);
  const branch = assertSafeGitRef(parts.slice(2).join('/'));

  const safeRepo = repo.replace(/[/\\]/g, '-');
  const safeBranch = branch.replace(/[/\\]/g, '-');

  const wsPath = assertPathInWorkspace(WORKSPACES_ROOT, join(safeRepo, safeBranch));
  rmSync(wsPath, { recursive: true, force: true });
  console.log(`✅ Wiped workspace: ${wsPath}`);
}

const HANDLERS: Record<PikaServiceCommand, () => void> = {
  [PikaServiceCommand.Install]: cmdInstall,
  [PikaServiceCommand.Uninstall]: cmdUninstall,
  [PikaServiceCommand.Restart]: cmdRestart,
  [PikaServiceCommand.Update]: cmdUpdate,
  [PikaServiceCommand.Reset]: cmdReset,
};

const VALID_COMMANDS: readonly string[] = Object.values(PikaServiceCommand);

function main(): void {
  const cmd = process.argv[2];
  if (!cmd || !VALID_COMMANDS.includes(cmd)) {
    console.error(
      'Usage: pika-service <install|uninstall|restart|update|reset <owner>/<repo>/<branch>>'
    );
    process.exit(1);
  }

  try {
    HANDLERS[cmd as PikaServiceCommand]();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
