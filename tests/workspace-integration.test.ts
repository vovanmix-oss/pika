/**
 * Integration tests for src/workspace.ts - real git, no mocks.
 * Creates a local bare repo, clones via provisionWorkspace, commits via commitAndPush.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { spawnSync } from 'child_process';

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('workspace integration (real git)', () => {
  let rootDir: string;
  let barePath: string;
  let cloneUrl: string;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'pika-ws-int-'));
    barePath = join(rootDir, 'bare', 'repo.git');
    mkdirSync(join(rootDir, 'bare'), { recursive: true });

    git(rootDir, ['init', '--bare', 'bare/repo.git']);
    const srcDir = join(rootDir, 'source');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'README'), 'initial');
    git(srcDir, ['init']);
    git(srcDir, ['config', 'user.name', 'Test']);
    git(srcDir, ['config', 'user.email', 'test@test.local']);
    git(srcDir, ['add', 'README']);
    const commitRes = git(srcDir, ['commit', '-m', 'init']);
    if (commitRes.status !== 0) {
      throw new Error(`git commit failed: ${commitRes.stderr || commitRes.stdout}`);
    }
    git(srcDir, ['branch', '-M', 'main']);
    git(srcDir, ['remote', 'add', 'origin', join(rootDir, 'bare', 'repo.git')]);
    const pushRes = git(srcDir, ['push', '-u', 'origin', 'main']);
    if (pushRes.status !== 0) {
      throw new Error(`git push failed: ${pushRes.stderr || pushRes.stdout}`);
    }

    cloneUrl = pathToFileURL(barePath).href;
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('provisionWorkspace clones real repo and creates workspace', async () => {
    const wsRoot = join(rootDir, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    vi.stubEnv('AGENT_WORKSPACES_ROOT', wsRoot);
    vi.stubEnv('PIKA_GIT_REPO_OVERRIDE', cloneUrl);
    vi.resetModules();

    const { provisionWorkspace } = await import('../src/workspace.js');
    const wsPath = await provisionWorkspace('test/repo', 'main', 'unused');

    expect(wsPath).toBe(join(wsRoot, 'test-repo', 'main'));
    expect(existsSync(join(wsPath, '.git'))).toBe(true);
    expect(existsSync(join(wsPath, 'README'))).toBe(true);
    expect(readFileSync(join(wsPath, 'README'), 'utf8')).toBe('initial');
    const branchOut = git(wsPath, ['branch', '--show-current']);
    expect(branchOut.stdout.trim()).toBe('main');
  });

  it('commitAndPush commits and updates real git history', async () => {
    const wsRoot = join(rootDir, 'workspaces');
    const wsPath = join(wsRoot, 'test-repo', 'main');

    writeFileSync(join(wsPath, 'newfile'), 'content');
    writeFileSync(join(wsPath, 'README'), 'updated');

    const { commitAndPush } = await import('../src/workspace.js');
    const pushed = await commitAndPush(wsPath, 'main', 'Integration test commit');

    expect(pushed).toBe(true);

    const log = git(wsPath, ['log', '-1', '--oneline']);
    expect(log.stdout).toContain('Integration test commit');
    expect(readFileSync(join(wsPath, 'newfile'), 'utf8')).toBe('content');
    expect(readFileSync(join(wsPath, 'README'), 'utf8')).toBe('updated');
  });
});
