/**
 * Core workflows: #pika code and #pika review
 *
 * Code workflow: provisions workspace, builds prompt, delegates all coding to
 * Claude Code CLI, then commits & pushes the result.
 *
 * Review workflow: runs parallel multi-role review via LLM tool-calling agents.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import * as github from './github.js';
import * as workspace from './workspace.js';
import type { GitHubIssueOrPR, GitHubPullRequest, PikaCommand } from './types.js';
import type { PikaWebhookContext } from './types.js';
import { PikaCommandType, PIKA_CLEAN, ReviewRole } from './types.js';
import { getReplConfig, runStallMonitor } from './repl.js';
import type { PikaYml } from './repl.js';
import { runReviewArchitectWithTools } from './review-architect.js';
import { spawnBash } from './spawn.js';
import { CLAUDE_CODE_TIMEOUT_MS, PIKA_ALLOWLIST, sanitizePublicError } from './config.js';
import { assertPathInWorkspace, assertSafeGitRef, assertSafeRepoSlug } from './path-utils.js';
import { buildClaudeSeatbeltProfile } from './seatbelt.js';

export { buildClaudeSeatbeltProfile };

const __dirname = dirname(fileURLToPath(import.meta.url));
const PIKA_PROJECT_ROOT = resolve(__dirname, '..');

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(canonicalizePath(parent), basename(abs));
}

/**
 * Resolve an isolated CLAUDE_CONFIG_DIR for `#pika code`.
 * Defaults to a fresh ephemeral 0o700 temp directory removed after the run.
 * If PIKA_CLAUDE_CONFIG_DIR is set, rejects ~/.claude, $HOME, /, or paths inside wsPath.
 */
export function resolveClaudeConfigDir(
  wsPath: string,
  homeDir: string = homedir()
): { dir: string; ephemeral: boolean } {
  const raw = process.env.PIKA_CLAUDE_CONFIG_DIR?.trim();
  if (!raw) {
    const dir = mkdtempSync(join(tmpdir(), 'pika-claude-'));
    chmodSync(dir, 0o700);
    return { dir, ephemeral: true };
  }

  let expanded = raw;
  if (raw === '~') {
    expanded = homeDir;
  } else if (raw.startsWith('~/')) {
    expanded = join(homeDir, raw.slice(2));
  }

  const absDir = resolve(expanded);
  const canonDir = canonicalizePath(absDir);
  const absHome = resolve(homeDir);
  const canonHome = canonicalizePath(absHome);
  const absPersonalClaude = join(absHome, '.claude');
  const canonPersonalClaude = canonicalizePath(absPersonalClaude);
  const absWs = resolve(wsPath);
  const canonWs = canonicalizePath(absWs);

  const forbiddenExact = new Set(['/', absHome, canonHome]);
  const isInvalid =
    forbiddenExact.has(absDir) ||
    forbiddenExact.has(canonDir) ||
    isPathInsideOrEqual(absDir, absPersonalClaude) ||
    isPathInsideOrEqual(canonDir, absPersonalClaude) ||
    isPathInsideOrEqual(absDir, canonPersonalClaude) ||
    isPathInsideOrEqual(canonDir, canonPersonalClaude) ||
    isPathInsideOrEqual(absDir, absWs) ||
    isPathInsideOrEqual(canonDir, canonWs);

  if (isInvalid) {
    throw new Error(
      'PIKA_CLAUDE_CONFIG_DIR must be a dedicated directory separate from ~/.claude, $HOME, and the workspace.'
    );
  }

  mkdirSync(absDir, { recursive: true, mode: 0o700 });
  chmodSync(absDir, 0o700);
  return { dir: absDir, ephemeral: false };
}

/** Safely read AGENTS.md inside wsPath while blocking symlinks and workspace escapes. */
export function readSafeAgentsMd(wsPath: string, fallback: string = ''): string {
  const candidate = join(wsPath, 'AGENTS.md');
  const st = lstatSync(candidate, { throwIfNoEntry: false });
  if (!st) return fallback;
  const safePath = assertPathInWorkspace(wsPath, 'AGENTS.md');
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Symlink escape blocked: AGENTS.md must be a regular file inside workspace.');
  }
  return readFileSync(safePath, 'utf8');
}

/** Build prompt from template. Exported for testing. */
export function buildPrompt(
  _cmdOrRole: 'code' | ReviewRole,
  specTitle: string,
  specDesc: string,
  prTitle: string,
  prDesc: string,
  prBaseBranch: string | null,
  prDiff: string | null,
  message: string,
  repoContext: string = ''
): string {
  const rawBase = prBaseBranch || 'main';
  const specBlock =
    specTitle || specDesc
      ? `# Specification\n**Title:** ${specTitle}\n**Description:** ${specDesc}\n`
      : '';
  let prBlock =
    prTitle || prDesc || prBaseBranch || prDiff
      ? `# Current PR\n**Title:** ${prTitle}\n**Base:** origin/${rawBase}\n**Description:** ${prDesc}\n`
      : '';
  if (prDiff) prBlock += `**Changes:**\n\`\`\`diff\n${prDiff}\n\`\`\`\n`;
  return `${specBlock}\n${prBlock}\n**Message:**\n${message}\n\n**Context:**\n${repoContext}`.trim();
}

/** Load immutable system prompt for a review role from prompts/review/<role>.md. */
export function buildReviewSystemPrompt(role: ReviewRole): string {
  const validRoles = Object.values(ReviewRole) as readonly string[];
  if (!validRoles.includes(role)) {
    throw new Error(`Invalid review role: ${String(role)}`);
  }
  const promptPath = join(PIKA_PROJECT_ROOT, 'prompts', 'review', `${role}.md`);
  const raw = readFileSync(promptPath, 'utf8');
  return raw
    .replace(/\{\{(?:SPEC_BLOCK|PR_BLOCK|REPO_CONTEXT|MESSAGE)\}\}/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ReviewUserContextInput {
  readonly specTitle: string;
  readonly specDesc: string;
  readonly prTitle: string;
  readonly prDesc: string;
  readonly prBaseBranch: string | null;
  readonly changedFiles: readonly string[];
  readonly diff: string;
  readonly userMessage: string;
  readonly agentsMd: string;
}

/** Build the untrusted user-role message containing PR/issue/diff/AGENTS.md context. */
export function buildReviewUserPrompt(input: ReviewUserContextInput): string {
  const contextBody = buildPrompt(
    ReviewRole.Security,
    input.specTitle,
    input.specDesc,
    input.prTitle,
    input.prDesc,
    input.prBaseBranch,
    input.diff || 'No diff',
    input.userMessage,
    input.agentsMd
  );
  return `Changed files: ${input.changedFiles.join(', ') || 'none'}\n\n${contextBody}`.trim();
}

/**
 * Spawn Claude Code CLI with a prompt, piped via temp file to avoid arg-length limits.
 * Ignores untrusted workspace MCP/hook configs via --strict-mcp-config and --setting-sources user,
 * and wraps execution in a macOS Seatbelt sandbox when /usr/bin/sandbox-exec is available.
 * Returns stdout on success; throws on timeout or non-zero exit.
 */
export async function runClaudeCode(
  wsPath: string,
  prompt: string,
  signal?: AbortSignal
): Promise<string> {
  const tmpDir = join(wsPath, '.pika_workspace_tmp');
  mkdirSync(tmpDir, { recursive: true });
  const promptFile = join(tmpDir, 'prompt.txt');
  writeFileSync(promptFile, prompt, 'utf8');

  const claudeConfig = resolveClaudeConfigDir(wsPath);
  const useSeatbelt = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
  if (useSeatbelt && !process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    if (process.env.PIKA_ALLOW_KEYCHAIN !== '1') {
      console.warn(
        '[pika] Keychain is blocked inside the Claude Code sandbox. Set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY, or opt in with PIKA_ALLOW_KEYCHAIN=1 + PIKA_CLAUDE_CONFIG_DIR=~/.pika-claude.'
      );
    } else if (claudeConfig.ephemeral) {
      console.warn(
        '[pika] PIKA_ALLOW_KEYCHAIN=1 with an ephemeral CLAUDE_CONFIG_DIR has no persisted login. Set PIKA_CLAUDE_CONFIG_DIR=~/.pika-claude and run `CLAUDE_CONFIG_DIR=~/.pika-claude claude login` once.'
      );
    }
  }
  const seatbeltProfile = useSeatbelt
    ? buildClaudeSeatbeltProfile(wsPath, homedir(), { claudeConfigDir: claudeConfig.dir })
    : undefined;
  const claudeCmd = useSeatbelt
    ? 'cat "$PIKA_PROMPT_FILE" | /usr/bin/sandbox-exec -p "$PIKA_SEATBELT_PROFILE" claude -p --strict-mcp-config --setting-sources user --no-session-persistence --disable-slash-commands --allowedTools "Read,Edit,Write,Glob,Grep,Bash" --output-format text'
    : 'cat "$PIKA_PROMPT_FILE" | claude -p --strict-mcp-config --setting-sources user --no-session-persistence --disable-slash-commands --allowedTools "Read,Edit,Write,Glob,Grep,Bash" --output-format text';

  try {
    const result = await spawnBash(
      claudeCmd,
      {
        cwd: wsPath,
        env: {
          PIKA_PROMPT_FILE: promptFile,
          CLAUDE_CONFIG_DIR: claudeConfig.dir,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          ...(seatbeltProfile ? { PIKA_SEATBELT_PROFILE: seatbeltProfile } : {}),
          ...(process.env.ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL } : {}),
          ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}),
          ...(process.env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
        },
        timeoutMs: CLAUDE_CODE_TIMEOUT_MS,
        signal,
      }
    );

    if (result.timedOut) {
      throw new Error('Claude Code timed out.');
    }
    if (result.status !== 0) {
      const output = (result.stderr || result.stdout).slice(-2000);
      throw new Error(`Claude Code failed (exit ${result.status}): ${output}`);
    }

    return result.stdout;
  } finally {
    try { unlinkSync(promptFile); } catch { /* cleanup best-effort */ }
    if (claudeConfig.ephemeral) {
      try { rmSync(claudeConfig.dir, { recursive: true, force: true }); } catch { /* cleanup best-effort */ }
    }
  }
}

/** Build the full prompt sent to Claude Code, including verification info from .pika.yml. */
function buildCodePrompt(
  issueBody: string,
  replConfig: PikaYml
): string {
  const parts = [issueBody];

  if (replConfig.verify?.test_cmd || replConfig.verify?.lint_cmd) {
    const lines = ['\n\n## Verification Commands'];
    if (replConfig.verify.test_cmd) lines.push(`- **Test:** \`${replConfig.verify.test_cmd}\``);
    if (replConfig.verify.lint_cmd) lines.push(`- **Lint:** \`${replConfig.verify.lint_cmd}\``);
    if (replConfig.verify.test_file_cmd) lines.push(`- **Test (single file):** \`${replConfig.verify.test_file_cmd}\``);
    if (replConfig.verify.lint_file_cmd) lines.push(`- **Lint (single file):** \`${replConfig.verify.lint_file_cmd}\``);
    lines.push('\nRun verification after making changes to ensure correctness.');
    parts.push(lines.join('\n'));
  }

  return parts.join('');
}

async function runCode(
  repo: string,
  issueOrPRNumber: number,
  branchName: string,
  isPR: boolean,
  linkedPR: GitHubPullRequest | null,
  specTitle: string,
  specDesc: string,
  prTitle: string,
  prDesc: string,
  prBaseBranch: string | null,
  promptMessage: string,
  installationId: number,
  commitMessage: string,
  signal?: AbortSignal
): Promise<void> {
  const getWriteToken = () => github.getInstallationToken(installationId, { repo, readOnly: false });
  const token = await getWriteToken();
  const wsPath = await workspace.provisionWorkspace(repo, branchName, token);

  const effectiveBaseBranch = prBaseBranch || (await github.getDefaultBranch(repo, token));
  const replConfig = await getReplConfig(wsPath, signal, effectiveBaseBranch);
  for (const cmd of replConfig.setup.commands) {
    if (cmd.trim()) await runStallMonitor(cmd, wsPath, 60, signal);
  }

  const agentsMd = readSafeAgentsMd(wsPath, '');
  const issueBody = buildPrompt(
    'code',
    specTitle,
    specDesc,
    prTitle,
    prDesc,
    prBaseBranch,
    null,
    promptMessage,
    agentsMd
  );

  const fullPrompt = buildCodePrompt(issueBody, replConfig);

  try {
    await runClaudeCode(wsPath, fullPrompt, signal);
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || (/aborted/i.test(err.message) && signal?.aborted))) {
      throw err;
    }
    console.error('[pika] Claude Code failed:', sanitizePublicError(err));
    await github.postComment(
      repo,
      issueOrPRNumber,
      '⚠️ Agent failed while running Claude Code. Check local daemon logs for details.',
      await getWriteToken()
    );
    return;
  }

  const pikaTmp = join(wsPath, '.pika_workspace_tmp');
  if (existsSync(pikaTmp)) {
    rmSync(pikaTmp, { recursive: true, force: true });
  }

  const getToken = getWriteToken;
  let pushed = false;
  try {
    const pushToken = await getToken();
    await workspace.updateRemoteUrl(wsPath, repo, pushToken);
    pushed = await workspace.commitAndPush(wsPath, branchName, commitMessage, pushToken);
  } catch (pushErr) {
    const pushMsg = sanitizePublicError(pushErr);
    await github.postComment(
      repo,
      issueOrPRNumber,
      `⚠️ **Git push failed** (e.g. concurrent human push). Code was committed locally.\n\n~~~text\n${stripAnsi(pushMsg.slice(-1500))}\n~~~`,
      await getToken()
    );
    return;
  } finally {
    await workspace.scrubRemoteUrl(wsPath, repo);
  }

  if (!isPR && !linkedPR && pushed) {
    const defaultBranch = await github.getDefaultBranch(repo, await getToken());
    const pr = await github.createPR(
      repo,
      branchName,
      defaultBranch,
      `Agent changes for #${issueOrPRNumber}`,
      `Closes #${issueOrPRNumber}`,
      await getToken()
    );
    await github.postComment(
      repo,
      issueOrPRNumber,
      `✅ Agent completed. PR created: ${pr.html_url}`,
      await getToken()
    );
  } else {
    const msg = pushed
      ? `✅ Agent completed. Changes pushed to \`${branchName}\`.`
      : `⚠️ Agent completed but made no file changes.`;
    await github.postComment(repo, issueOrPRNumber, msg, await getToken());
  }
}

async function runReview(
  repo: string,
  issueOrPRNumber: number,
  _isPR: boolean,
  wsPath: string,
  roles: ReviewRole[],
  specTitle: string,
  specDesc: string,
  prTitle: string,
  prDesc: string,
  prBaseBranch: string | null,
  userMessage: string,
  installationId: number,
  _signal?: AbortSignal
): Promise<void> {
  let rawDiff = '';
  let changedFiles: string[] = [];
  if (prBaseBranch) {
    const diffData = await workspace.getBranchDiff(wsPath, prBaseBranch);
    rawDiff = diffData.rawDiff;
    changedFiles = diffData.changedFiles;
  }

  const agentsMd = readSafeAgentsMd(wsPath, 'No AGENTS.md rules defined.');

  const getToken = () => github.getInstallationToken(installationId, { repo, readOnly: true });
  const defaultBranch = await github.getDefaultBranch(repo, await getToken());
  const diffBase = assertSafeGitRef(prBaseBranch || defaultBranch);
  let prDiff = '';
  await workspace.fetchOriginBranch(wsPath, repo, diffBase, await getToken());
  workspace.assertSafeWorkspaceGitConfig(wsPath);
  const diffRes = spawnSync('git', workspace.gitSafeArgs(['diff', `origin/${diffBase}...HEAD`]), {
    cwd: wsPath,
    encoding: 'utf8',
    env: workspace.buildSafeGitEnv(),
  });
  if (diffRes.status === 0 && diffRes.stdout) {
    prDiff = workspace.truncateDiffByFiles(diffRes.stdout, 16000);
  }

  const userContent = buildReviewUserPrompt({
    specTitle,
    specDesc,
    prTitle,
    prDesc,
    prBaseBranch,
    changedFiles,
    diff: rawDiff || prDiff || 'No diff',
    userMessage,
    agentsMd,
  });

  const scrubReview = (raw: string): string => {
    let cleaned = raw.replace(new RegExp(PIKA_CLEAN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').trim();
    cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
    return cleaned;
  };

  const reviewPromises = roles.map(async (role) => {
    const systemPrompt = buildReviewSystemPrompt(role);
    const { plan: review } = await runReviewArchitectWithTools(
      wsPath,
      systemPrompt,
      userContent,
      _signal
    );
    const cleaned = scrubReview(review);
    return { role, cleaned };
  });

  const results = await Promise.all(reviewPromises);
  const roleBlocks = results
    .filter((r) => r.cleaned)
    .map((r) => `## ${r.role.toUpperCase()} Review\n\n${r.cleaned}`);

  const body =
    roleBlocks.length === 0
      ? '✅ No issues found. The automated reviewers did not identify any problems in this Pull Request.'
      : `${roleBlocks.join('\n\n---\n\n')}\n`;

  const reviewToken = await getToken();
  if (workspace.containsStagedSecrets(body, reviewToken)) {
    console.error('[pika] Blocked outgoing review comment: detected secret material.');
    await github.postComment(
      repo,
      issueOrPRNumber,
      '⚠️ Automated review output was withheld because it appeared to contain sensitive secret material. Check local daemon logs.',
      reviewToken
    );
    return;
  }
  await github.postComment(repo, issueOrPRNumber, body, reviewToken);
}

/** Remove ANSI escape sequences (CSI, OSC hyperlinks). Exported for testing. */
export function stripAnsi(str: string): string {
  return str
    .replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '')
    .replace(/[\u001b\u009b]]8;[^;\u001b\u0007]*(?:;[^\u001b\u0007]*)?[\u001b\\\u0007]/g, '');
}

export interface PreparedTask {
  lockKey: string;
  installationId: number;
  execute: (signal?: AbortSignal) => Promise<void>;
}

/**
 * Resolve branch from webhook context and return task with workspace-based lock key.
 * Uses initialToken for metadata fetch; execute() fetches a fresh token to avoid 1-hour expiry for queued tasks.
 * Caller must parse cmd before invoking; token is only generated when a valid command exists.
 */
export function isTrustedAuthorLogin(
  login: string | null | undefined,
  senderLogin: string,
  allowlist: readonly string[] = PIKA_ALLOWLIST
): boolean {
  if (allowlist.length > 0) {
    if (!login) return false;
    return allowlist.includes(login.trim().toLowerCase());
  }
  if (login == null) return true;
  return login.trim().toLowerCase() === senderLogin.trim().toLowerCase();
}

function isSameRepoPR(pr: GitHubPullRequest, expectedRepo: string): boolean {
  if (!pr.head || pr.head.repo === undefined) return true;
  const fullName = pr.head.repo?.full_name?.trim().toLowerCase() ?? '';
  return fullName === expectedRepo.trim().toLowerCase();
}

export async function prepareTaskFromWebhook(
  ctx: PikaWebhookContext,
  initialToken: string,
  cmd: PikaCommand
): Promise<PreparedTask> {
  const safeRepo = assertSafeRepoSlug(ctx.repo);
  const target = (await github.getIssueOrPR(safeRepo, ctx.issueNumber, initialToken, false)) as GitHubIssueOrPR;
  if (target.user !== undefined && !isTrustedAuthorLogin(target.user?.login, ctx.senderLogin)) {
    throw new Error('Untrusted issue or PR author.');
  }

  const isPR = !!target.pull_request;
  let branchName: string;
  let linkedPR: GitHubPullRequest | null = null;
  let prBaseBranch: string | null = null;

  let specTitle = '';
  let specDesc = '';
  let prTitle = '';
  let prDesc = '';

  if (isPR) {
    linkedPR = (await github.getIssueOrPR(safeRepo, ctx.issueNumber, initialToken, true)) as GitHubPullRequest;
    if (linkedPR.user !== undefined && !isTrustedAuthorLogin(linkedPR.user?.login, ctx.senderLogin)) {
      throw new Error('Untrusted Pull Request author.');
    }
    if (!isSameRepoPR(linkedPR, safeRepo)) {
      throw new Error('Cross-repository fork Pull Requests are blocked.');
    }
    branchName = assertSafeGitRef(linkedPR.head?.ref ?? `pika/pr-${ctx.issueNumber}`);
    prTitle = linkedPR.title ?? '';
    prDesc = linkedPR.body ?? '';
    prBaseBranch = linkedPR.base?.ref ? assertSafeGitRef(linkedPR.base.ref) : null;

    if (!cmd.skipSpec) {
      const linkedIssueNum = github.getLinkedIssueNumber(linkedPR.body);
      if (linkedIssueNum) {
        try {
          const linkedIssue = await github.getIssueOrPR(
            safeRepo,
            linkedIssueNum,
            initialToken,
            false
          );
          if (linkedIssue.user === undefined || isTrustedAuthorLogin(linkedIssue.user?.login, ctx.senderLogin)) {
            specTitle = linkedIssue.title ?? '';
            specDesc = linkedIssue.body ?? '';
          }
        } catch (err) {
          throw new Error(
            `Could not fetch linked issue #${linkedIssueNum} to retrieve specification. (${err instanceof Error ? err.message : String(err)})`
          );
        }
      }
    }
  } else {
    const candidatePR = await github.getLinkedPR(safeRepo, ctx.issueNumber, initialToken);
    if (
      candidatePR &&
      (candidatePR.user === undefined || isTrustedAuthorLogin(candidatePR.user?.login, ctx.senderLogin)) &&
      isSameRepoPR(candidatePR, safeRepo)
    ) {
      linkedPR = candidatePR;
    }
    branchName = assertSafeGitRef(
      linkedPR ? (linkedPR.head?.ref ?? `pika/issue-${ctx.issueNumber}`) : `pika/issue-${ctx.issueNumber}`
    );

    if (!cmd.skipSpec) {
      specTitle = target.title ?? '';
      specDesc = target.body ?? '';
    }

    if (linkedPR) {
      prTitle = linkedPR.title ?? '';
      prDesc = linkedPR.body ?? '';
      prBaseBranch = linkedPR.base?.ref ? assertSafeGitRef(linkedPR.base.ref) : null;
    }
  }

  const lockKey = workspace.getWorkspaceLockKey(safeRepo, branchName);

  return {
    lockKey,
    installationId: ctx.installationId,
    execute: async (signal?: AbortSignal) => {
      const commitMsg = `Agent updates for #${ctx.issueNumber}\n\nCo-authored-by: ${ctx.senderLogin} <${ctx.senderId}+${ctx.senderLogin}@users.noreply.github.com>`;
      if (cmd.type === PikaCommandType.Code) {
        await runCode(
          ctx.repo,
          ctx.issueNumber,
          branchName,
          isPR,
          linkedPR,
          specTitle,
          specDesc,
          prTitle,
          prDesc,
          prBaseBranch,
          cmd.prompt,
          ctx.installationId,
          commitMsg,
          signal
        );
      } else {
        const freshReviewToken = await github.getInstallationToken(ctx.installationId, {
          repo: ctx.repo,
          readOnly: true,
        });
        if (!isPR && !linkedPR) {
          await github.postComment(
            ctx.repo,
            ctx.issueNumber,
            '⚠️ I cannot review this issue because there is no Pull Request linked to it.',
            freshReviewToken
          );
          return;
        }
        const wsPath = await workspace.provisionWorkspace(ctx.repo, branchName, freshReviewToken);
        await runReview(
          ctx.repo,
          ctx.issueNumber,
          isPR,
          wsPath,
          cmd.roles ?? Object.values(ReviewRole),
          specTitle,
          specDesc,
          prTitle,
          prDesc,
          prBaseBranch,
          cmd.prompt,
          ctx.installationId,
          signal
        );
      }
    },
  };
}
