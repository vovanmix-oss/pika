/**
 * Tests for src/workspace.ts - provisionWorkspace path sanitization, commitAndPush.
 * Black-box: mock child_process.spawn to verify orchestration flow.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { ChildProcess } from 'child_process';

let mockSpawn: ReturnType<typeof vi.fn>;
let spawnInvocations: Array<{ cmd: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = [];

function createProc(stdout: string = '', _stderr: string = '', exitCode: number = 0): ChildProcess {
  const stdoutHandlers: Array<(d: Buffer | string) => void> = [];
  const stderrHandlers: Array<(d: Buffer | string) => void> = [];
  let closeHandler: (code: number | null) => void = () => {};
  return {
    pid: 77777,
    stdout: {
      on: (e: string, fn: (d: Buffer | string) => void) => {
        if (e === 'data') {
          stdoutHandlers.push(fn);
          setImmediate(() => {
            stdoutHandlers.forEach((h) => h(Buffer.from(stdout)));
            closeHandler(exitCode);
          });
        }
      },
    },
    stderr: {
      on: (e: string, fn: (d: Buffer | string) => void) => {
        if (e === 'data') stderrHandlers.push(fn);
      },
    },
    on: (e: string, fn: (code?: number | null) => void) => {
      if (e === 'close') closeHandler = fn as (c: number | null) => void;
    },
    kill: () => true,
  } as unknown as ChildProcess;
}

vi.mock('child_process', () => ({ spawn: vi.fn() }));

beforeEach(async () => {
  vi.resetModules();
  vi.unstubAllEnvs();
  const cp = await import('child_process');
  mockSpawn = vi.mocked(cp.spawn);
  spawnInvocations = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provisionWorkspace', () => {
  it('sanitizes repo and branch in path, runs clone when .git absent', async () => {
    const wsRoot = join(tmpdir(), 'pika-ws-' + Date.now());
    mkdirSync(wsRoot, { recursive: true });
    vi.stubEnv('AGENT_WORKSPACES_ROOT', wsRoot);

    mockSpawn.mockImplementation((cmd: string, args: string[], opts?: { cwd?: string; allowFailure?: boolean; env?: NodeJS.ProcessEnv }) => {
      spawnInvocations.push({ cmd, args: [...args], cwd: opts?.cwd, env: opts?.env });
      const allowFail = (opts as { allowFailure?: boolean })?.allowFailure;
      return createProc('', '', allowFail ? 1 : 0);
    });

    const { provisionWorkspace } = await import('../src/workspace.js');
    const result = await provisionWorkspace('owner/sub/repo', 'feat/my-branch', 'tok');

    expect(result).toBe(join(wsRoot, 'owner-sub-repo', 'feat-my-branch'));
    expect(spawnInvocations.some((s) => s.cmd === 'git' && s.args.includes('clone'))).toBe(true);
    expect(spawnInvocations.some((s) => s.cmd === 'git' && s.args.includes('checkout'))).toBe(true);
    expect(spawnInvocations.some((s) => s.cmd === 'git' && s.args.includes('config'))).toBe(true);

    rmSync(wsRoot, { recursive: true, force: true });
  });

  it('passes token via transient git env header instead of clone URL argv', async () => {
    const wsRoot = join(tmpdir(), 'pika-ws-' + Date.now());
    mkdirSync(wsRoot, { recursive: true });
    vi.stubEnv('AGENT_WORKSPACES_ROOT', wsRoot);

    mockSpawn.mockImplementation((cmd: string, args: string[], opts?: { cwd?: string; allowFailure?: boolean; env?: NodeJS.ProcessEnv }) => {
      spawnInvocations.push({ cmd, args: [...args], cwd: opts?.cwd, env: opts?.env });
      const allowFail = (opts as { allowFailure?: boolean })?.allowFailure;
      return createProc('', '', allowFail ? 1 : 0);
    });

    const { provisionWorkspace } = await import('../src/workspace.js');
    await provisionWorkspace('a/b', 'main', 'secret-token');

    const cloneCall = spawnInvocations.find((s) => s.args.includes('clone'));
    expect(cloneCall?.args).toBeDefined();
    expect(cloneCall?.args).toContain('--filter=blob:none');
    expect(cloneCall?.args?.some((a) => a.includes('secret-token') || a.includes('x-access-token'))).toBe(false);
    expect(cloneCall?.args?.some((a) => a.includes('a/b.git'))).toBe(true);
    expect(cloneCall?.env?.GIT_CONFIG_COUNT).toBe('1');
    expect(cloneCall?.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    expect(cloneCall?.env?.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${Buffer.from('x-access-token:secret-token').toString('base64')}`);

    rmSync(wsRoot, { recursive: true, force: true });
  });
});

describe('truncateDiffByFiles', () => {
  it('appends omitted files when diff exceeds limit', async () => {
    const { truncateDiffByFiles } = await import('../src/workspace.js');
    const chunk1 = 'diff --git a/src/a.ts b/src/a.ts\nindex 1..2\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n';
    const chunk2 = 'diff --git a/src/b.ts b/src/b.ts\nindex 1..2\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-a\n+b\n';
    const raw = chunk1 + chunk2;
    const result = truncateDiffByFiles(raw, chunk1.length + 50);
    expect(result).toContain('...[DIFF TRUNCATED');
    expect(result).toContain('Files omitted for length');
    expect(result).toContain('src/b.ts');
  });
});

describe('commitAndPush', () => {
  it('returns false when working tree clean', async () => {
    const wsRoot = join(tmpdir(), 'pika-commit-' + Date.now());
    const wsPath = join(wsRoot, 'repo', 'branch');
    mkdirSync(wsPath, { recursive: true });
    vi.stubEnv('AGENT_WORKSPACES_ROOT', wsRoot);

    mockSpawn.mockImplementation((cmd: string, args: string[], opts?: { cwd?: string; allowFailure?: boolean; env?: NodeJS.ProcessEnv }) => {
      spawnInvocations.push({ cmd, args: [...args], cwd: opts?.cwd, env: opts?.env });
      if (cmd === 'git' && args[0] === 'status' && args[1] === '--porcelain') {
        return createProc('', '', 0);
      }
      return createProc('', '', 0);
    });

    const { commitAndPush } = await import('../src/workspace.js');
    const res = await commitAndPush(wsPath, 'branch', 'msg');
    expect(res).toBe(false);

    rmSync(wsRoot, { recursive: true, force: true });
  });
});
