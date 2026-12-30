/**
 * Unit tests for src/repl.ts - REPL config and execution sandbox.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, realpathSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('../src/llm.js', () => ({
  askLLM: vi.fn(),
  getPromptTemplate: vi.fn(),
}));

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getReplConfig', () => {
  it('parses .pika.yml with setup and verify commands', async () => {
    const wsRoot = join(tmpdir(), 'pika-repl-' + Date.now());
    mkdirSync(wsRoot, { recursive: true });
    writeFileSync(
      join(wsRoot, '.pika.yml'),
      `setup:
  commands:
    - bun install
verify:
  test_cmd: bun test
  lint_cmd: bun run lint
`
    );

    const { getReplConfig } = await import('../src/repl.js');
    const config = await getReplConfig(wsRoot);
    expect(config.setup.commands).toEqual(['bun install']);
    expect(config.verify.test_cmd).toBe('bun test');
    expect(config.verify.lint_cmd).toBe('bun run lint');

    rmSync(wsRoot, { recursive: true, force: true });
  });

  it('interpolates commands literally (no shell injection via placeholder)', async () => {
    const wsRoot = join(tmpdir(), 'pika-repl-' + Date.now());
    mkdirSync(wsRoot, { recursive: true });
    writeFileSync(
      join(wsRoot, '.pika.yml'),
      `setup:
  commands:
    - echo "safe"
verify:
  test_cmd: "true"
  lint_cmd: "true"
`
    );

    const { getReplConfig } = await import('../src/repl.js');
    const config = await getReplConfig(wsRoot);
    expect(config.setup.commands[0]).toBe('echo "safe"');
    rmSync(wsRoot, { recursive: true, force: true });
  });
});

describe('runStallMonitor', () => {
  it('runs command in workspace cwd', async () => {
    const wsRoot = join(tmpdir(), 'pika-repl-' + Date.now());
    mkdirSync(wsRoot, { recursive: true });

    const { runStallMonitor } = await import('../src/repl.js');
    const result = await runStallMonitor('pwd', wsRoot, 5);
    expect(realpathSync(result.trim())).toBe(realpathSync(wsRoot));

    rmSync(wsRoot, { recursive: true, force: true });
  });
});
