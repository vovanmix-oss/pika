/**
 * Workspace & context management (cccc paradigm).
 * Root: ~/.agent_workspaces/<repo_slug>/<branch_name>
 * We provision by deterministically mapping to a branch.
 * Uses async I/O to avoid event loop starvation under concurrency.
 */
import { spawn } from 'child_process';
import { chmod, mkdir, rm, access } from 'fs/promises';
import { constants, lstatSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  buildSafeSubprocessEnv,
  GITHUB_PRIVATE_KEY,
  GITHUB_WEBHOOK_SECRET,
  LLM_API_KEY,
  MAX_SUBPROCESS_OUTPUT_BYTES,
  REVIEWER_API_KEY,
  sanitizePublicError,
  WORKSPACES_ROOT,
} from './config.js';
import { assertPathInWorkspace, assertSafeGitRef, assertSafeRepoSlug } from './path-utils.js';

const transientWorkspaceTokens = new Map<string, string>();

/** Build a sanitized environment for git subprocesses (no global/system config, no interactive prompts). */
export function buildSafeGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return buildSafeSubprocessEnv({
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  });
}

function buildGitAuthEnv(token?: string): NodeJS.ProcessEnv {
  const env = buildSafeGitEnv();
  if (token && !process.env.PIKA_GIT_REPO_OVERRIDE) {
    const b64 = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${b64}`;
  }
  return env;
}

export function gitSafeArgs(args: readonly string[]): string[] {
  const prefix = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'credential.helper=',
  ];
  if (!process.env.PIKA_GIT_REPO_OVERRIDE) {
    prefix.push('-c', 'protocol.file.allow=never');
  }
  return [...prefix, ...args];
}

const ALLOWED_GIT_CONFIG_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  core: new Set([
    'repositoryformatversion',
    'filemode',
    'bare',
    'logallrefupdates',
    'ignorecase',
    'precomposeunicode',
    'autocrlf',
    'symlinks',
    'quotepath',
    'eol',
    'safecrlf',
    'hidedotfiles',
  ]),
  remote: new Set(['url', 'fetch', 'promisor', 'partialclonefilter', 'tagopt']),
  branch: new Set(['remote', 'merge']),
  user: new Set(['name', 'email']),
  extensions: new Set(['partialclone']),
  init: new Set(['defaultbranch']),
};

/**
 * Strictly validate workspace `.git` and `.git/config` against an INI allowlist
 * before any host-side git invocation runs against a workspace touched by an agent.
 */
export function assertSafeWorkspaceGitConfig(wsPath: string): void {
  const gitPath = join(wsPath, '.git');
  const gitSt = lstatSync(gitPath, { throwIfNoEntry: false });
  if (!gitSt) return;
  if (gitSt.isSymbolicLink() || !gitSt.isDirectory()) {
    throw new Error('Unsafe workspace .git: must be a regular directory, not a symlink or gitdir file.');
  }

  const cfgPath = join(gitPath, 'config');
  const cfgSt = lstatSync(cfgPath, { throwIfNoEntry: false });
  if (!cfgSt) return;
  if (cfgSt.isSymbolicLink() || !cfgSt.isFile() || cfgSt.nlink > 1) {
    throw new Error('Unsafe workspace .git/config: must be a regular non-hardlinked file.');
  }

  const raw = readFileSync(cfgPath, 'utf8').replace(/\r\n/g, '\n');
  let section = '';
  let subsection: string | undefined;

  for (const rawLine of raw.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    if (rawLine.endsWith('\\')) {
      throw new Error('Unsafe workspace .git/config: line continuations are not allowed.');
    }

    if (trimmed.startsWith('[')) {
      const secMatch = trimmed.match(/^\[([A-Za-z0-9-]+)(?:\s+"([^"\\\r\n]+)")?\]$/);
      if (!secMatch) {
        throw new Error(`Unsafe workspace .git/config: malformed section header "${trimmed}".`);
      }
      section = secMatch[1]!.toLowerCase();
      subsection = secMatch[2];
      const allowedKeys = ALLOWED_GIT_CONFIG_KEYS[section];
      if (!allowedKeys) {
        throw new Error(`Unsafe workspace .git/config: disallowed section "${section}".`);
      }
      if (section === 'remote' && subsection !== 'origin') {
        throw new Error(`Unsafe workspace .git/config: disallowed remote "${subsection ?? ''}".`);
      }
      if (section === 'branch' && !subsection) {
        throw new Error('Unsafe workspace .git/config: branch section requires a subsection name.');
      }
      if (section !== 'remote' && section !== 'branch' && subsection !== undefined) {
        throw new Error(`Unsafe workspace .git/config: unexpected subsection in "${section}".`);
      }
      continue;
    }

    if (!section) {
      throw new Error('Unsafe workspace .git/config: entry outside section header.');
    }
    const kvMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/);
    if (!kvMatch) {
      throw new Error(`Unsafe workspace .git/config: disallowed or malformed entry "${trimmed}".`);
    }
    const key = kvMatch[1]!.toLowerCase();
    const rawValue = kvMatch[2]!.trim();
    const allowedKeys = ALLOWED_GIT_CONFIG_KEYS[section]!;
    if (!allowedKeys.has(key)) {
      throw new Error(`Unsafe workspace .git/config: disallowed key "${section}.${key}".`);
    }

    const value =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1)
        : rawValue;

    if (section === 'remote' && key === 'url') {
      if (!value || /^(?:ext|fd)::/i.test(value) || value.startsWith('-') || /[\0\r\n]/.test(value)) {
        throw new Error(`Unsafe workspace .git/config: disallowed remote.origin.url "${value}".`);
      }
    }
    if (section === 'extensions' && key === 'partialclone') {
      if (value.toLowerCase() !== 'origin') {
        throw new Error(`Unsafe workspace .git/config: disallowed extensions.partialclone "${value}".`);
      }
    }
  }
}

interface RunOptions {
  readonly allowFailure?: boolean;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

interface RunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
}

function run(
  cmd: string,
  args: readonly string[],
  opts: RunOptions & { cwd?: string } = {}
): Promise<RunResult> {
  const { allowFailure = false, cwd, env, ...rest } = opts;
  const finalArgs = cmd === 'git' ? gitSafeArgs(args) : [...args];
  return new Promise((resolve, reject) => {
    const defaultEnv = cmd === 'git' ? buildSafeGitEnv() : buildSafeSubprocessEnv();
    const proc = spawn(cmd, finalArgs, { cwd, env: env ?? defaultEnv, stdio: ['ignore', 'pipe', 'pipe'], ...rest });
    let stdout = '';
    let stderr = '';
    proc.stdout?.on('data', (d: Buffer | string) => {
      if (stdout.length < MAX_SUBPROCESS_OUTPUT_BYTES) {
        const chunk = typeof d === 'string' ? d : d.toString();
        const remaining = MAX_SUBPROCESS_OUTPUT_BYTES - stdout.length;
        stdout += chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
      }
    });
    proc.stderr?.on('data', (d: Buffer | string) => {
      if (stderr.length < MAX_SUBPROCESS_OUTPUT_BYTES) {
        const chunk = typeof d === 'string' ? d : d.toString();
        const remaining = MAX_SUBPROCESS_OUTPUT_BYTES - stderr.length;
        stderr += chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
      }
    });
    proc.on('close', (status) => {
      if (status !== 0 && !allowFailure) {
        reject(new Error(sanitizePublicError(`Command failed: ${cmd} ${args.join(' ')}\n${stderr || stdout}`)));
      } else {
        resolve({ stdout, stderr, status });
      }
    });
    proc.on('error', reject);
  });
}

function buildRepoUrl(repo: string, _token: string): string {
  const safeRepo = assertSafeRepoSlug(repo);
  return process.env.PIKA_GIT_REPO_OVERRIDE ?? `https://github.com/${safeRepo}.git`;
}

function buildTokenFreeRepoUrl(repo: string): string {
  const safeRepo = assertSafeRepoSlug(repo);
  const proto = 'https:' + '//';
  return process.env.PIKA_GIT_REPO_OVERRIDE ?? `${proto}github.com/${safeRepo}.git`;
}

async function hardenGitConfigPermissions(wsPath: string): Promise<void> {
  await chmod(wsPath, 0o700).catch(() => {});
  await chmod(join(wsPath, '.git', 'config'), 0o600).catch(() => {});
}

/** Update remote URL with fresh token right before an authenticated git network operation. */
export async function updateRemoteUrl(wsPath: string, repo: string, token: string): Promise<void> {
  assertSafeWorkspaceGitConfig(wsPath);
  const repoUrl = buildRepoUrl(repo, token);
  transientWorkspaceTokens.set(wsPath, token);
  await run('git', ['remote', 'set-url', 'origin', repoUrl], { cwd: wsPath });
  await hardenGitConfigPermissions(wsPath);
}

/** Remove transient x-access-token from .git/config at rest and while untrusted/LLM subprocesses run. */
export async function scrubRemoteUrl(wsPath: string, repo: string): Promise<void> {
  assertSafeWorkspaceGitConfig(wsPath);
  transientWorkspaceTokens.delete(wsPath);
  const cleanUrl = buildTokenFreeRepoUrl(repo);
  await run('git', ['remote', 'set-url', 'origin', cleanUrl], { cwd: wsPath, allowFailure: true });
  await hardenGitConfigPermissions(wsPath);
}

/** Fetch a single branch from origin using a transient token and immediately scrub .git/config. */
export async function fetchOriginBranch(
  wsPath: string,
  repo: string,
  branch: string,
  token: string
): Promise<void> {
  const safeBranch = assertSafeGitRef(branch);
  assertSafeWorkspaceGitConfig(wsPath);
  await updateRemoteUrl(wsPath, repo, token);
  try {
    await run('git', ['fetch', 'origin', '--', safeBranch], { cwd: wsPath, allowFailure: true, env: buildGitAuthEnv(token) });
  } finally {
    await scrubRemoteUrl(wsPath, repo);
  }
}

/** Compute normalized workspace lock key so `feat/foo` and `feat-foo` serialize together. */
export function getWorkspaceLockKey(repo: string, branchName: string): string {
  const safeRepo = assertSafeRepoSlug(repo).replace(/[/\\]/g, '-');
  const safeBranch = assertSafeGitRef(branchName).replace(/[/\\]/g, '-');
  return `${safeRepo}/${safeBranch}`;
}

/**
 * Provision or sync workspace by repo and branch. Returns workspace path.
 */
export async function provisionWorkspace(
  repo: string,
  branchName: string,
  token: string
): Promise<string> {
  const validatedRepo = assertSafeRepoSlug(repo);
  const validatedBranch = assertSafeGitRef(branchName);
  const safeRepo = validatedRepo.replace(/[/\\]/g, '-');
  const safeBranch = validatedBranch.replace(/[/\\]/g, '-');
  const repoDir = join(WORKSPACES_ROOT, safeRepo);
  const wsPath = join(repoDir, safeBranch);
  await mkdir(WORKSPACES_ROOT, { recursive: true, mode: 0o700 });
  await chmod(WORKSPACES_ROOT, 0o700).catch(() => {});
  await mkdir(repoDir, { recursive: true, mode: 0o700 });
  await chmod(repoDir, 0o700).catch(() => {});
  assertPathInWorkspace(WORKSPACES_ROOT, join(safeRepo, safeBranch));
  const repoUrl = buildRepoUrl(repo, token);

  try {
    await access(join(wsPath, '.git'), constants.F_OK);
    try {
      await rm(join(wsPath, '.git', 'index.lock'), { force: true });
    } catch {
      /* ignore if missing (cleanup from aborted prior run) */
    }
    try {
      assertSafeWorkspaceGitConfig(wsPath);
      await run('git', ['remote', 'set-url', 'origin', repoUrl], { cwd: wsPath });
      await run('git', ['fetch', 'origin'], { cwd: wsPath, env: buildGitAuthEnv(token) });
      await run('git', ['reset', '--hard'], { cwd: wsPath });
      await run('git', ['clean', '-fd'], { cwd: wsPath });
      await run('git', ['checkout', branchName], { cwd: wsPath, allowFailure: true });
      const checkRemote = await run('git', ['rev-parse', '--verify', `origin/${branchName}`], {
        cwd: wsPath,
        allowFailure: true,
      });
      if (checkRemote.status === 0) {
        await run('git', ['reset', '--hard', `origin/${branchName}`], { cwd: wsPath });
      }
    } catch (err) {
      console.warn(`[pika] Git corruption detected in ${wsPath}. Autonomous hard reset triggered.`);
      await rm(wsPath, { recursive: true, force: true });
      await run('git', ['clone', '--filter=blob:none', repoUrl, wsPath], { env: buildGitAuthEnv(token) });
      const checkout = await run('git', ['checkout', branchName], {
        cwd: wsPath,
        allowFailure: true,
      });
      if (checkout.status !== 0) {
        await run('git', ['checkout', '-b', branchName], { cwd: wsPath });
      }
    }
  } catch {
    await run('git', ['clone', '--filter=blob:none', repoUrl, wsPath], { env: buildGitAuthEnv(token) });
    const checkout = await run('git', ['checkout', branchName], {
      cwd: wsPath,
      allowFailure: true,
    });
    if (checkout.status !== 0) {
      await run('git', ['checkout', '-b', branchName], { cwd: wsPath });
    }
  }

  await run('git', ['config', 'user.name', 'pika'], { cwd: wsPath });
  await run('git', ['config', 'user.email', 'pika@agent.local'], { cwd: wsPath });

  // Only remove untracked .claude / .mcp.json so tracked repository files do not show up as dirty deletions
  for (const relUntrusted of ['.claude', '.mcp.json']) {
    const candidate = join(wsPath, relUntrusted);
    if (lstatSync(candidate, { throwIfNoEntry: false })) {
      const trackedCheck = await run('git', ['ls-files', '--', relUntrusted], {
        cwd: wsPath,
        allowFailure: true,
      });
      if (!trackedCheck.stdout.trim()) {
        await rm(candidate, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  await scrubRemoteUrl(wsPath, validatedRepo);
  return wsPath;
}

const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function matchesSecretValue(haystack: string, secret: string): boolean {
  const trimmed = secret.trim();
  if (!trimmed || trimmed === 'EMPTY') return false;
  if (haystack.includes(trimmed)) return true;
  if (trimmed.length >= 16) {
    const b64 = Buffer.from(trimmed, 'utf8').toString('base64').replace(/=+$/, '');
    if (b64 && haystack.includes(b64)) return true;
  }
  return false;
}

/** Detect private keys or active daemon secrets (including base64-encoded variants) in text or staged git diffs. */
export function containsStagedSecrets(diffText: string, wsToken?: string): boolean {
  if (!diffText) return false;
  if (PRIVATE_KEY_HEADER_RE.test(diffText)) return true;

  const addedLines = diffText
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1));
  const addedContent = addedLines.join('\n');

  if (PRIVATE_KEY_HEADER_RE.test(addedContent)) return true;

  const candidates: Array<string | undefined> = [
    process.env.GITHUB_WEBHOOK_SECRET ?? GITHUB_WEBHOOK_SECRET,
    process.env.ANTHROPIC_API_KEY,
    process.env.CLAUDE_CODE_OAUTH_TOKEN,
    process.env.REVIEWER_API_KEY ?? REVIEWER_API_KEY,
    process.env.LLM_API_KEY ?? LLM_API_KEY,
    wsToken,
  ];
  for (const secret of candidates) {
    if (!secret) continue;
    if (matchesSecretValue(diffText, secret) || matchesSecretValue(addedContent, secret)) {
      return true;
    }
  }

  const rawPrivateKey = (process.env.GITHUB_PRIVATE_KEY ?? GITHUB_PRIVATE_KEY ?? '')
    .replace(/\\n/g, '\n')
    .trim();
  if (rawPrivateKey) {
    if (matchesSecretValue(diffText, rawPrivateKey) || matchesSecretValue(addedContent, rawPrivateKey)) {
      return true;
    }
    const keyBodyLines = rawPrivateKey
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length >= 16 && !l.startsWith('-----'));
    if (keyBodyLines.some((line) => diffText.includes(line) || addedContent.includes(line))) {
      return true;
    }
  }

  return false;
}

function findUnsafeStagedChange(rawDiffZ: string): string | null {
  if (!rawDiffZ) return null;
  const tokens = rawDiffZ.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i++];
    if (!meta) continue;
    const match = meta.match(/^:(\d+)\s+(\d+)\s+[0-9a-f]+\s+[0-9a-f]+\s+([A-Z]\d*)$/);
    if (!match) continue;
    const newMode = match[2]!;
    const status = match[3]!;
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    const paths: string[] = [];
    const firstPath = tokens[i++];
    if (firstPath) paths.push(firstPath);
    if (isRenameOrCopy) {
      const secondPath = tokens[i++];
      if (secondPath) paths.push(secondPath);
    }
    if (!status.startsWith('D') && newMode === '120000') {
      return `symlink entry (${paths.join(' -> ')})`;
    }
    if (!status.startsWith('D') && newMode === '160000') {
      return `submodule/gitlink entry (${paths.join(' -> ')})`;
    }
    for (const p of paths) {
      const normalized = p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (normalized === '.github/workflows' || normalized.startsWith('.github/workflows/')) {
        return `workflow file (${p})`;
      }
      if (normalized === '.gitmodules') {
        return `submodule config (${p})`;
      }
      if (normalized === '.pika.yml') {
        return `verification config (${p})`;
      }
      if (normalized === '.mcp.json') {
        return `MCP config (${p})`;
      }
      for (const aiDir of ['.claude', '.gemini', '.codex', '.cursor']) {
        if (normalized === aiDir || normalized.startsWith(`${aiDir}/`)) {
          return `AI tool config (${p})`;
        }
      }
      if (normalized === '.vscode/tasks.json' || normalized === '.vscode/settings.json') {
        return `IDE execution config (${p})`;
      }
    }
  }
  return null;
}

async function resetAndCleanWorkspace(wsPath: string): Promise<void> {
  await run('git', ['reset', '--hard'], { cwd: wsPath, allowFailure: true });
  await run('git', ['clean', '-fd'], { cwd: wsPath, allowFailure: true });
}

/**
 * Commit and push changes.
 * Uses git add -A to stage all changes (new, modified, deleted), blocks unsafe staged entries
 * (symlinks, gitlinks, .github/workflows/, .gitmodules, .pika.yml, .mcp.json, .claude/, .gemini/, .codex/, .cursor/, .vscode/{tasks,settings}.json),
 * then scans staged diff/blobs for secrets.
 */
export async function commitAndPush(
  wsPath: string,
  branch: string,
  message: string,
  token?: string
): Promise<boolean> {
  const safeBranch = assertSafeGitRef(branch);
  const wsToken = token ?? transientWorkspaceTokens.get(wsPath);
  try {
    assertSafeWorkspaceGitConfig(wsPath);
  } catch (err) {
    throw new Error(`Aborted commit: ${err instanceof Error ? err.message : String(err)}`);
  }
  const status = await run('git', ['status', '--porcelain'], { cwd: wsPath });
  if (!status.stdout.trim()) return false;
  await run('git', ['add', '-A'], { cwd: wsPath });

  const staged = await run('git', ['diff', '--cached', '--quiet'], {
    cwd: wsPath,
    allowFailure: true,
  });
  if (staged.status === 0) return false;

  const stagedRaw = await run('git', ['diff', '--cached', '--raw', '-z', '--no-abbrev'], { cwd: wsPath });
  const unsafeChange = findUnsafeStagedChange(stagedRaw.stdout);
  if (unsafeChange) {
    await resetAndCleanWorkspace(wsPath);
    throw new Error(`Aborted commit: staged change touches forbidden ${unsafeChange}.`);
  }

  const stagedDiff = await run('git', ['diff', '--cached', '--text'], { cwd: wsPath });
  if (containsStagedSecrets(stagedDiff.stdout, wsToken)) {
    await resetAndCleanWorkspace(wsPath);
    throw new Error('Aborted commit: staged diff contains private key material or daemon secrets.');
  }

  if (stagedDiff.stdout.length >= MAX_SUBPROCESS_OUTPUT_BYTES - 1024) {
    const namesRes = await run('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], {
      cwd: wsPath,
    });
    const relPaths = namesRes.stdout.split('\0').filter(Boolean);
    for (const relPath of relPaths) {
      const blobRes = await run('git', ['show', `:${relPath}`], { cwd: wsPath, allowFailure: true });
      if (blobRes.status === 0 && containsStagedSecrets(blobRes.stdout, wsToken)) {
        await resetAndCleanWorkspace(wsPath);
        throw new Error('Aborted commit: staged file contains private key material or daemon secrets.');
      }
    }
  }

  await run('git', ['commit', '-m', message], { cwd: wsPath });

  const pushRes = await run('git', ['push', '--force-with-lease', '-u', 'origin', safeBranch], {
    cwd: wsPath,
    allowFailure: true,
    env: buildGitAuthEnv(wsToken),
  });
  if (pushRes.status === 0) return true;
  throw new Error(
    `Git push rejected (e.g. concurrent human push). Resolve conflicts manually and retry.\n\nError: ${pushRes.stderr ?? pushRes.stdout}`
  );
}

const DIFF_TRUNCATE_MESSAGE = '\n\n...[DIFF TRUNCATED TO PREVENT VRAM BLOWOUT]';

/** Extract file path from "diff --git a/path b/path" line. */
function extractFilePathFromChunk(chunk: string): string | null {
  const m = chunk.match(/^diff --git a\/(.+?) b\//m);
  return m ? m[1]!.trim() : null;
}

/** Truncate diff by dropping entire file hunks from the end until under limit. Appends list of omitted files. */
export function truncateDiffByFiles(rawDiff: string, limit: number): string {
  if (rawDiff.length <= limit) return rawDiff;
  const chunks = rawDiff.split(/(?=diff --git )/).filter(Boolean);
  if (chunks.length <= 1) return rawDiff.slice(0, limit) + DIFF_TRUNCATE_MESSAGE;
  const msgLen = DIFF_TRUNCATE_MESSAGE.length;
  let result = '';
  const omitted: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const toAdd = result ? '\n' + chunk : chunk;
    if (result.length + toAdd.length > limit - msgLen - 100) {
      const fp = extractFilePathFromChunk(chunk);
      if (fp) omitted.push(fp);
      for (let j = i + 1; j < chunks.length; j++) {
        const fp2 = extractFilePathFromChunk(chunks[j]!);
        if (fp2) omitted.push(fp2);
      }
      break;
    }
    result += toAdd;
  }
  const omitSuffix = omitted.length > 0 ? `\n\nFiles omitted for length: ${omitted.join(', ')}. Use search_codebase to query them.` : '';
  return result + DIFF_TRUNCATE_MESSAGE + omitSuffix;
}

/**
 * Extract diff and changed files against the base branch.
 * Truncates massive diffs by dropping entire files from the end (12000 char limit).
 */
export async function getBranchDiff(
  wsPath: string,
  baseBranch: string
): Promise<{ rawDiff: string; changedFiles: string[] }> {
  try {
    const safeBase = assertSafeGitRef(baseBranch);
    assertSafeWorkspaceGitConfig(wsPath);
    const diffStat = await run(
      'git',
      ['diff', '--name-only', `origin/${safeBase}...HEAD`],
      { cwd: wsPath, allowFailure: true }
    );
    const changedFiles =
      diffStat.status === 0
        ? diffStat.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
        : [];

    const diffRaw = await run(
      'git',
      ['diff', `origin/${safeBase}...HEAD`],
      { cwd: wsPath, allowFailure: true }
    );
    const rawDiff = diffRaw.status === 0 ? diffRaw.stdout : '';
    const truncated = truncateDiffByFiles(rawDiff, 12000);

    return { rawDiff: truncated, changedFiles };
  } catch {
    return { rawDiff: '', changedFiles: [] };
  }
}
