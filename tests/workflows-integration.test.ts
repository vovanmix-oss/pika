/**
 * Tests for src/workflows.ts - prepareTaskFromWebhook orchestration.
 * Black-box: mock github, workspace, spawn to verify task structure and execute flow.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { GitHubIssueOrPR, GitHubPullRequest, PikaWebhookContext, PikaCommand } from '../src/types.js';
import { PikaCommandType } from '../src/types.js';

vi.mock('../src/github.js', () => ({
  getIssueOrPR: vi.fn(),
  getLinkedPR: vi.fn(),
  getDefaultBranch: vi.fn(),
  getInstallationToken: vi.fn(),
  postComment: vi.fn(),
  createPR: vi.fn(),
  getLinkedIssueNumber: vi.fn(),
}));

vi.mock('../src/workspace.js', () => ({
  provisionWorkspace: vi.fn(),
  commitAndPush: vi.fn(),
  updateRemoteUrl: vi.fn(),
  scrubRemoteUrl: vi.fn(),
  fetchOriginBranch: vi.fn(),
  getBranchDiff: vi.fn().mockResolvedValue({ rawDiff: '', changedFiles: [] }),
  truncateDiffByFiles: vi.fn((s: string) => s),
  getWorkspaceLockKey: vi.fn(
    (repo: string, branch: string) => `${repo.replace(/[/\\]/g, '-')}/${branch.replace(/[/\\]/g, '-')}`
  ),
  containsStagedSecrets: vi.fn(() => false),
}));

vi.mock('../src/review-architect.js', () => ({
  runReviewArchitectWithTools: vi.fn(),
}));

vi.mock('../src/repl.js', () => ({
  getReplConfig: vi.fn(),
  runStallMonitor: vi.fn(),
}));

vi.mock('../src/spawn.js', () => ({
  spawnBash: vi.fn(),
  spawnRipgrep: vi.fn(),
  spawnAsync: vi.fn(),
}));

beforeEach(async () => {
  vi.resetModules();
  const github = await import('../src/github.js');
  const workspace = await import('../src/workspace.js');
  const reviewArchitect = await import('../src/review-architect.js');
  const repl = await import('../src/repl.js');
  const spawn = await import('../src/spawn.js');
  vi.mocked(github.getIssueOrPR).mockResolvedValue({
    title: 'Test',
    body: 'Body',
    pull_request: null,
  } as GitHubIssueOrPR);
  vi.mocked(github.getLinkedPR).mockResolvedValue(null);
  vi.mocked(github.getDefaultBranch).mockResolvedValue('main');
  vi.mocked(github.getInstallationToken).mockResolvedValue('token');
  vi.mocked(github.getLinkedIssueNumber).mockReturnValue(null);
  vi.mocked(github.createPR).mockResolvedValue({ html_url: 'https://github.com/o/r/pull/1' } as GitHubPullRequest);
  vi.mocked(workspace.provisionWorkspace).mockResolvedValue('/tmp/ws');
  vi.mocked(workspace.commitAndPush).mockResolvedValue(false);
  vi.mocked(workspace.updateRemoteUrl).mockResolvedValue(undefined);
  vi.mocked(workspace.scrubRemoteUrl).mockResolvedValue(undefined);
  vi.mocked(workspace.fetchOriginBranch).mockResolvedValue(undefined);
  vi.mocked(reviewArchitect.runReviewArchitectWithTools).mockResolvedValue({ plan: 'Plan' });
  vi.mocked(repl.getReplConfig).mockResolvedValue({
    setup: { commands: [] },
    verify: { test_cmd: 'true', lint_cmd: 'true' },
  });
  vi.mocked(repl.runStallMonitor).mockResolvedValue('');
  vi.mocked(spawn.spawnBash).mockResolvedValue({
    stdout: 'Claude Code output',
    stderr: '',
    status: 0,
    timedOut: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('prepareTaskFromWebhook', () => {
  it('returns lockKey as repo/branch for issue without linked PR', async () => {
    const github = await import('../src/github.js');
    vi.mocked(github.getLinkedPR).mockResolvedValue(null);

    const { prepareTaskFromWebhook } = await import('../src/workflows.js');
    const ctx: PikaWebhookContext = {
      bodyText: '#pika code',
      issueNumber: 42,
      repo: 'owner/repo',
      senderLogin: 'alice',
      senderId: 100,
      installationId: 1,
    };
    const cmd: PikaCommand = { type: PikaCommandType.Code, prompt: 'do it' };

    const task = await prepareTaskFromWebhook(ctx, 'token', cmd);

    expect(task.lockKey).toBe('owner-repo/pika-issue-42');
    expect(task.installationId).toBe(1);
    expect(typeof task.execute).toBe('function');
  });

  it('returns lockKey with PR branch when PR linked', async () => {
    const github = await import('../src/github.js');
    vi.mocked(github.getLinkedPR).mockResolvedValue({
      head: { ref: 'feature-branch' },
      base: { ref: 'main' },
    } as unknown as GitHubPullRequest);

    const { prepareTaskFromWebhook } = await import('../src/workflows.js');
    const ctx: PikaWebhookContext = {
      bodyText: '#pika review',
      issueNumber: 42,
      repo: 'owner/repo',
      senderLogin: 'alice',
      senderId: 100,
      installationId: 1,
    };
    const cmd: PikaCommand = { type: PikaCommandType.Review, prompt: 'review', roles: [] };

    const task = await prepareTaskFromWebhook(ctx, 'token', cmd);

    expect(task.lockKey).toBe('owner-repo/feature-branch');
  });

  it('execute runs Claude Code for Code command', async () => {
    const { prepareTaskFromWebhook } = await import('../src/workflows.js');
    const workspace = await import('../src/workspace.js');
    const spawn = await import('../src/spawn.js');
    const ctx: PikaWebhookContext = {
      bodyText: '#pika code',
      issueNumber: 1,
      repo: 'o/r',
      senderLogin: 'u',
      senderId: 1,
      installationId: 1,
    };
    const cmd: PikaCommand = { type: PikaCommandType.Code, prompt: 'x' };
    const task = await prepareTaskFromWebhook(ctx, 'token', cmd);

    await task.execute();

    expect(workspace.provisionWorkspace).toHaveBeenCalledWith('o/r', 'pika/issue-1', expect.any(String));
    expect(spawn.spawnBash).toHaveBeenCalledWith(
      expect.stringContaining('claude -p'),
      expect.objectContaining({ cwd: '/tmp/ws' })
    );
  });

  it('execute posts error when Claude Code fails', async () => {
    const spawn = await import('../src/spawn.js');
    vi.mocked(spawn.spawnBash).mockResolvedValue({
      stdout: '',
      stderr: 'some error',
      status: 1,
      timedOut: false,
    });

    const { prepareTaskFromWebhook } = await import('../src/workflows.js');
    const github = await import('../src/github.js');
    const ctx: PikaWebhookContext = {
      bodyText: '#pika code',
      issueNumber: 1,
      repo: 'o/r',
      senderLogin: 'u',
      senderId: 1,
      installationId: 1,
    };
    const cmd: PikaCommand = { type: PikaCommandType.Code, prompt: 'x' };
    const task = await prepareTaskFromWebhook(ctx, 'token', cmd);

    await task.execute();

    expect(github.postComment).toHaveBeenCalledWith(
      'o/r',
      1,
      expect.stringContaining('Agent failed'),
      expect.any(String)
    );
  });

  it('execute posts error when Claude Code times out', async () => {
    const spawn = await import('../src/spawn.js');
    vi.mocked(spawn.spawnBash).mockResolvedValue({
      stdout: '',
      stderr: '',
      status: null,
      timedOut: true,
    });

    const { prepareTaskFromWebhook } = await import('../src/workflows.js');
    const github = await import('../src/github.js');
    const ctx: PikaWebhookContext = {
      bodyText: '#pika code',
      issueNumber: 1,
      repo: 'o/r',
      senderLogin: 'u',
      senderId: 1,
      installationId: 1,
    };
    const cmd: PikaCommand = { type: PikaCommandType.Code, prompt: 'x' };
    const task = await prepareTaskFromWebhook(ctx, 'token', cmd);

    await task.execute();

    expect(github.postComment).toHaveBeenCalledWith(
      'o/r',
      1,
      expect.stringContaining('Agent failed'),
      expect.any(String)
    );
  });

  it('execute commits and creates PR when Claude Code succeeds on issue', async () => {
    const workspace = await import('../src/workspace.js');
    vi.mocked(workspace.commitAndPush).mockResolvedValue(true);

    const { prepareTaskFromWebhook } = await import('../src/workflows.js');
    const github = await import('../src/github.js');
    const ctx: PikaWebhookContext = {
      bodyText: '#pika code',
      issueNumber: 1,
      repo: 'o/r',
      senderLogin: 'u',
      senderId: 1,
      installationId: 1,
    };
    const cmd: PikaCommand = { type: PikaCommandType.Code, prompt: 'x' };
    const task = await prepareTaskFromWebhook(ctx, 'token', cmd);

    await task.execute();

    expect(workspace.commitAndPush).toHaveBeenCalledWith(
      '/tmp/ws',
      'pika/issue-1',
      expect.stringContaining('Agent updates for #1'),
      expect.any(String)
    );
    expect(github.createPR).toHaveBeenCalled();
    expect(github.postComment).toHaveBeenCalledWith(
      'o/r',
      1,
      expect.stringContaining('PR created'),
      expect.any(String)
    );
  });

  it('execute posts "no PR" message for Review on issue without linked PR', async () => {
    const github = await import('../src/github.js');
    vi.mocked(github.getLinkedPR).mockResolvedValue(null);

    const { prepareTaskFromWebhook } = await import('../src/workflows.js');
    const ctx: PikaWebhookContext = {
      bodyText: '#pika review',
      issueNumber: 1,
      repo: 'o/r',
      senderLogin: 'u',
      senderId: 1,
      installationId: 1,
    };
    const cmd: PikaCommand = { type: PikaCommandType.Review, prompt: 'x' };
    const task = await prepareTaskFromWebhook(ctx, 'token', cmd);

    await task.execute();

    expect(github.postComment).toHaveBeenCalledWith(
      'o/r',
      1,
      '⚠️ I cannot review this issue because there is no Pull Request linked to it.',
      expect.any(String)
    );
    const reviewArchitect = await import('../src/review-architect.js');
    expect(reviewArchitect.runReviewArchitectWithTools).not.toHaveBeenCalled();
  });
});
