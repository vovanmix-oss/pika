import { existsSync, lstatSync, readdirSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { WORKSPACES_ROOT } from './config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PIKA_PROJECT_ROOT = resolve(__dirname, '..');

function escapeSbplString(value: string): string {
  return value.replace(/[\0\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function expandCanonicalPaths(targetPath: string): string[] {
  const abs = resolve(targetPath);
  const paths = new Set<string>([abs]);
  try {
    if (existsSync(abs)) {
      paths.add(realpathSync(abs));
    } else if (existsSync(dirname(abs))) {
      paths.add(join(realpathSync(dirname(abs)), basename(abs)));
    }
  } catch {
    /* ignore */
  }
  return [...paths];
}

function getLocalAnthropicPort(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
      return null;
    }
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function collectWorkspaceSiblingPaths(
  wsPath: string,
  wsRoot: string
): { subpaths: string[]; literals: string[]; wsInsideRoot: boolean } {
  const subpaths = new Set<string>();
  const literals = new Set<string>();
  const realWs = existsSync(wsPath) ? realpathSync(wsPath) : resolve(wsPath);
  const realRoot = existsSync(wsRoot) ? realpathSync(wsRoot) : resolve(wsRoot);
  const rel = relative(realRoot, realWs);

  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    for (const p of expandCanonicalPaths(wsRoot)) subpaths.add(p);
    return { subpaths: [...subpaths], literals: [...literals], wsInsideRoot: false };
  }

  const segments = rel.split(/[\/\\]/).filter(Boolean);
  let curDir = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const keepName = segments[i]!;
    try {
      for (const entry of readdirSync(curDir)) {
        if (entry === keepName) continue;
        const entryPath = join(curDir, entry);
        const st = lstatSync(entryPath, { throwIfNoEntry: false });
        if (st && st.isDirectory()) {
          for (const p of expandCanonicalPaths(entryPath)) subpaths.add(p);
        } else {
          for (const p of expandCanonicalPaths(entryPath)) literals.add(p);
        }
      }
    } catch {
      /* ignore unreadable directory */
    }
    curDir = join(curDir, keepName);
  }
  return { subpaths: [...subpaths], literals: [...literals], wsInsideRoot: true };
}

export interface ClaudeSeatbeltOptions {
  readonly claudeConfigDir?: string;
}

/**
 * Build a macOS Seatbelt (sandbox-exec) profile confining `claude -p` and setup commands:
 * - Denies hardlinks, job creation, signaling other processes, LaunchServices/AppleEvents, pasteboard
 * - Denies outbound Unix domain sockets and localhost TCP (pinning only ANTHROPIC_BASE_URL's exact localhost port when configured)
 * - Denies signaling any process outside this sandbox (children inside the sandbox remain signalable)
 * - Denies Keychain Mach services by default (opt in with PIKA_ALLOW_KEYCHAIN=1; prefer CLAUDE_CODE_OAUTH_TOKEN)
 * - Unconditionally denies reading/writing personal ~/.claude and ~/.claude.json
 * - When opts.claudeConfigDir is set, grants access only to that isolated directory while blocking persistence files/dirs
 * - Makes workspace .git read-only (git status/diff/log work; config/hooks writes, renames, and deletes are blocked)
 * - Confines /Users reads to wsPath, optional isolated claudeConfigDir, and narrow developer toolchains/caches
 * - Denies file writes outside wsPath, /dev, /tmp, /var/folders, and optional isolated claudeConfigDir
 * - Unconditionally denies reading/writing sensitive credential paths, AI framework dirs (.gemini, .codex, .cursor, .antigravity, opencode, cursor-agent), and sibling WORKSPACES_ROOT subdirectories
 */
export function buildClaudeSeatbeltProfile(
  wsPath: string,
  homeDir: string = homedir(),
  opts: ClaudeSeatbeltOptions = {}
): string {
  const home = homeDir;
  const realHome = existsSync(home) ? realpathSync(home) : resolve(home);
  const wsRoot = process.env.AGENT_WORKSPACES_ROOT || WORKSPACES_ROOT;
  const usersSubpaths = new Set<string>(expandCanonicalPaths('/Users'));
  const siblingPaths = collectWorkspaceSiblingPaths(wsPath, wsRoot);
  const claudeConfigDir = opts.claudeConfigDir?.trim() ? resolve(opts.claudeConfigDir.trim()) : undefined;

  const allowReadLiterals = new Set<string>([
    ...usersSubpaths,
    ...expandCanonicalPaths(home),
  ]);
  const readToolchainDirs = [
    '.bun',
    join('.local', 'bin'),
    join('.local', 'share', 'claude'),
    join('.local', 'pipx'),
    join('.local', 'lib'),
    '.nvm',
    '.fnm',
    '.volta',
    '.cargo',
    '.rustup',
    '.pyenv',
    '.asdf',
    join('Library', 'Caches', 'Homebrew'),
    join('Library', 'Caches', 'pip'),
    join('Library', 'Caches', 'go-build'),
    join('Library', 'Caches', 'Yarn'),
    join('Library', 'Caches', 'pnpm'),
    join('Library', 'Caches', 'node-gyp'),
    join('Library', 'Caches', 'typescript'),
  ];
  const allowReadSubpaths = new Set<string>([
    ...expandCanonicalPaths(wsPath),
    ...(claudeConfigDir ? expandCanonicalPaths(claudeConfigDir) : []),
    ...readToolchainDirs.flatMap((rel) => expandCanonicalPaths(join(home, rel))),
  ]);

  const denyReadSubpaths = new Set<string>(usersSubpaths);
  if (siblingPaths.wsInsideRoot) {
    for (const p of expandCanonicalPaths(wsRoot)) denyReadSubpaths.add(p);
  }

  const writeSubpaths = new Set<string>([
    '/dev',
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    ...expandCanonicalPaths(wsPath),
    ...(claudeConfigDir ? expandCanonicalPaths(claudeConfigDir) : []),
  ]);

  const resolvedWs = existsSync(wsPath) ? realpathSync(wsPath) : resolve(wsPath);
  const denyWorkspaceGitPaths = new Set<string>([
    ...expandCanonicalPaths(join(wsPath, '.git')),
    ...expandCanonicalPaths(join(resolvedWs, '.git')),
  ]);

  const denyClaudeWriteLiterals = new Set<string>(
    claudeConfigDir
      ? [
          ...expandCanonicalPaths(join(claudeConfigDir, 'settings.json')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'settings.local.json')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'CLAUDE.md')),
          ...expandCanonicalPaths(join(claudeConfigDir, '.mcp.json')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'mcp.json')),
        ]
      : []
  );
  const denyClaudeWriteSubpaths = new Set<string>(
    claudeConfigDir
      ? [
          ...expandCanonicalPaths(join(claudeConfigDir, 'commands')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'agents')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'plugins')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'hooks')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'skills')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'output-styles')),
          ...expandCanonicalPaths(join(claudeConfigDir, 'rules')),
        ]
      : []
  );

  const denyReadWriteLiterals = new Set<string>([
    ...expandCanonicalPaths(join(home, '.claude.json')),
    ...expandCanonicalPaths(join(realHome, '.claude.json')),
    ...expandCanonicalPaths(join(home, '.pika.env')),
    ...expandCanonicalPaths(join(PIKA_PROJECT_ROOT, '.env')),
    ...expandCanonicalPaths(join(home, '.netrc')),
    ...expandCanonicalPaths(join(home, '.git-credentials')),
    ...expandCanonicalPaths(join(home, '.npmrc')),
    ...expandCanonicalPaths(join(home, '.pypirc')),
    ...siblingPaths.literals,
  ]);
  const resolvedCwd = existsSync(process.cwd()) ? realpathSync(process.cwd()) : resolve(process.cwd());
  if (!isPathInsideOrEqual(resolvedCwd, resolvedWs)) {
    for (const p of expandCanonicalPaths(join(process.cwd(), '.env'))) {
      denyReadWriteLiterals.add(p);
    }
  }

  const denyAiFrameworkSubpaths = [
    '.claude',
    '.gemini',
    '.codex',
    '.cursor',
    '.antigravity',
    join('.local', 'share', 'opencode'),
    join('.local', 'share', 'cursor-agent'),
    join('.local', 'state'),
  ];
  const denyReadWriteSubpaths = new Set<string>([
    ...denyAiFrameworkSubpaths.flatMap((rel) => [
      ...expandCanonicalPaths(join(home, rel)),
      ...expandCanonicalPaths(join(realHome, rel)),
    ]),
    ...expandCanonicalPaths(join(home, '.pika')),
    ...expandCanonicalPaths(join(home, '.ssh')),
    ...expandCanonicalPaths(join(home, '.cloudflared')),
    ...expandCanonicalPaths(join(home, '.aws')),
    ...expandCanonicalPaths(join(home, '.gnupg')),
    ...expandCanonicalPaths(join(home, '.config')),
    ...expandCanonicalPaths(join(home, '.kube')),
    ...expandCanonicalPaths(join(home, '.docker')),
    ...expandCanonicalPaths(join(home, 'Library', 'Keychains')),
    ...expandCanonicalPaths(join(realHome, '.pika')),
    ...siblingPaths.subpaths,
  ]);

  const denyMachNames = new Set<string>([
    'com.apple.pasteboard.1',
    'com.apple.coreservices.appleevents',
    'com.apple.coreservices.launchservicesd',
  ]);
  if (process.env.PIKA_ALLOW_KEYCHAIN !== '1') {
    denyMachNames.add('com.apple.securityd.xpc');
    denyMachNames.add('com.apple.secd');
    denyMachNames.add('com.apple.SecurityServer');
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-link)',
    '(deny job-creation)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    '(deny lsopen)',
    '(deny appleevent-send)',
    '(deny network-outbound (remote unix-socket))',
  ];

  lines.push('(deny network-outbound (remote ip "localhost:*"))');
  const localAnthropicPort = getLocalAnthropicPort(process.env.ANTHROPIC_BASE_URL);
  if (localAnthropicPort !== null) {
    lines.push(`(allow network-outbound (remote ip "localhost:${localAnthropicPort}"))`);
  }

  lines.push(
    '(deny mach-lookup',
    ...[...denyMachNames].map((name) => `  (global-name "${escapeSbplString(name)}")`),
    ')',
    '(deny file-read*',
    ...[...denyReadSubpaths].map((p) => `  (subpath "${escapeSbplString(p)}")`),
    ')',
    '(allow file-read*',
    ...[...allowReadLiterals].map((p) => `  (literal "${escapeSbplString(p)}")`),
    ...[...allowReadSubpaths].map((p) => `  (subpath "${escapeSbplString(p)}")`),
    ')',
    '(deny file-write* (subpath "/"))',
    '(allow file-write*',
    ...[...writeSubpaths].map((p) => `  (subpath "${escapeSbplString(p)}")`),
    ')',
    '(deny file-write*',
    ...[...denyWorkspaceGitPaths].flatMap((p) => [
      `  (literal "${escapeSbplString(p)}")`,
      `  (subpath "${escapeSbplString(p)}")`,
    ]),
    ...[...denyClaudeWriteLiterals].map((p) => `  (literal "${escapeSbplString(p)}")`),
    ...[...denyClaudeWriteSubpaths].map((p) => `  (subpath "${escapeSbplString(p)}")`),
    ')',
    '(deny file-read* file-write*',
    ...[...denyReadWriteLiterals].map((p) => `  (literal "${escapeSbplString(p)}")`),
    ...[...denyReadWriteSubpaths].map((p) => `  (subpath "${escapeSbplString(p)}")`),
    ')'
  );

  return lines.join('\n');
}
