/**
 * Tests for src/config.ts - environment loading and exports.
 * Config runs loadEnv at import; we use vi.stubEnv + dynamic import to control env.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

describe('config', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    // Restore a clean env so stubs take effect
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env = { ...originalEnv };
  });

  it('PORT defaults to 3000 when unset', async () => {
    delete process.env.PORT;
    vi.stubEnv('PORT', '');
    const config = await import('../src/config.js');
    expect(config.PORT).toBe(3000);
  });

  it('PORT parses integer from env', async () => {
    vi.stubEnv('PORT', '4567');
    const config = await import('../src/config.js');
    expect(config.PORT).toBe(4567);
  });

  it('PORT handles invalid value by parsing (NaN becomes NaN or parseInt returns)', async () => {
    vi.stubEnv('PORT', 'not-a-number');
    const config = await import('../src/config.js');
    // parseInt('not-a-number', 10) => NaN
    expect(Number.isNaN(config.PORT)).toBe(true);
  });

  it('PIKA_ALLOWLIST returns empty array when unset', async () => {
    vi.stubEnv('PIKA_ALLOWLIST', '');
    const config = await import('../src/config.js');
    expect(config.PIKA_ALLOWLIST).toEqual([]);
  });

  it('PIKA_ALLOWLIST parses comma-separated usernames lowercased', async () => {
    vi.stubEnv('PIKA_ALLOWLIST', 'Alice,Bob, CHARLIE ');
    const config = await import('../src/config.js');
    expect(config.PIKA_ALLOWLIST).toEqual(['alice', 'bob', 'charlie']);
  });

  it('PIKA_ALLOWLIST filters empty entries', async () => {
    vi.stubEnv('PIKA_ALLOWLIST', 'a,,b,  ,c');
    const config = await import('../src/config.js');
    expect(config.PIKA_ALLOWLIST).toEqual(['a', 'b', 'c']);
  });

  it('GITHUB_APP_ID is undefined when unset', async () => {
    vi.stubEnv('GITHUB_APP_ID', '');
    delete process.env.GITHUB_APP_ID;
    const config = await import('../src/config.js');
    expect(config.GITHUB_APP_ID).toBeUndefined();
  });

  it('GITHUB_APP_ID is set when provided', async () => {
    vi.stubEnv('GITHUB_APP_ID', '12345');
    const config = await import('../src/config.js');
    expect(config.GITHUB_APP_ID).toBe('12345');
  });

  it('WORKSPACES_ROOT defaults to ~/.agent_workspaces when AGENT_WORKSPACES_ROOT unset', async () => {
    vi.stubEnv('AGENT_WORKSPACES_ROOT', '');
    delete process.env.AGENT_WORKSPACES_ROOT;
    const config = await import('../src/config.js');
    expect(config.WORKSPACES_ROOT).toContain('.agent_workspaces');
  });

  it('WORKSPACES_ROOT uses AGENT_WORKSPACES_ROOT when set', async () => {
    vi.stubEnv('AGENT_WORKSPACES_ROOT', '/custom/workspaces');
    const config = await import('../src/config.js');
    expect(config.WORKSPACES_ROOT).toBe('/custom/workspaces');
  });

  it('REPL_TIMEOUT_MS is 40 minutes in milliseconds', async () => {
    const config = await import('../src/config.js');
    expect(config.REPL_TIMEOUT_MS).toBe(40 * 60 * 1000);
  });

  it('GITHUB_PRIVATE_KEY replaces \\n with newlines', async () => {
    vi.stubEnv('GITHUB_PRIVATE_KEY', 'line1\\nline2\\nline3');
    const config = await import('../src/config.js');
    expect(config.GITHUB_PRIVATE_KEY).toBe('line1\nline2\nline3');
  });

  it('CLAUDE_CODE_TIMEOUT_MS defaults to 30 minutes', async () => {
    delete process.env.CLAUDE_CODE_TIMEOUT_MS;
    const config = await import('../src/config.js');
    expect(config.CLAUDE_CODE_TIMEOUT_MS).toBe(30 * 60 * 1000);
  });

  it('CLAUDE_CODE_TIMEOUT_MS can be overridden via env', async () => {
    vi.stubEnv('CLAUDE_CODE_TIMEOUT_MS', '60000');
    const config = await import('../src/config.js');
    expect(config.CLAUDE_CODE_TIMEOUT_MS).toBe(60000);
  });
});
