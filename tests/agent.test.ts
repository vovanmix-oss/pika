/**
 * Tests for src/agent.ts - webhook HTTP handler.
 * Calls fetchHandler directly (no server bind, no runtime monkey-patching).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as crypto from 'crypto';

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'test-secret');
  vi.stubEnv('PIKA_ALLOWLIST', 'alice');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function handleRequest(
  body: string,
  headers: Record<string, string> = {}
): Promise<Response> {
  const { fetchHandler } = await import('../src/agent.js');
  const sig = `sha256=${crypto.createHmac('sha256', process.env.GITHUB_WEBHOOK_SECRET || '').update(body).digest('hex')}`;
  const req = new Request('http://localhost/post', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig, ...headers },
  });
  return fetchHandler(req);
}

describe('agent webhook handler', () => {
  it('returns OK for non-POST', async () => {
    const { fetchHandler } = await import('../src/agent.js');
    const req = new Request('http://localhost/', { method: 'GET' });
    const res = await fetchHandler(req);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('OK');
  });

  it('returns Pong for ping event', async () => {
    const res = await handleRequest(JSON.stringify({ zen: 'hello' }), {
      'x-github-event': 'ping',
      'x-github-delivery': 'unique-id-1',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('Pong');
  });

  it('returns Invalid JSON for malformed body', async () => {
    const res = await handleRequest('not json', {
      'x-github-event': 'issue_comment',
      'x-github-delivery': 'unique-id-2',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('Invalid JSON');
  });

  it('returns Already processed for duplicate delivery id', async () => {
    const payload = {
      action: 'created',
      comment: { body: '#pika code' },
      issue: { number: 1 },
      repository: { full_name: 'o/r' },
      sender: { login: 'alice', id: 1 },
      installation: { id: 1 },
    };
    const headers = {
      'x-github-event': 'issue_comment',
      'x-github-delivery': 'dup-id',
    };
    const res1 = await handleRequest(JSON.stringify(payload), headers);
    expect(res1.status).toBe(202);
    const res2 = await handleRequest(JSON.stringify(payload), headers);
    expect(res2.status).toBe(200);
    expect(await res2.text()).toBe('Already processed');
  });

  it('returns Ignored - Missing context when sender or installation missing', async () => {
    vi.stubEnv('PIKA_ALLOWLIST', 'alice');
    const payload = {
      action: 'created',
      comment: { body: '#pika code' },
      issue: { number: 1 },
      repository: { full_name: 'o/r' },
      sender: { login: '' },
      installation: { id: 1 },
    };
    const res = await handleRequest(JSON.stringify(payload), {
      'x-github-event': 'issue_comment',
      'x-github-delivery': 'missing-ctx-1',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('Ignored - Missing context');
  });

  it('returns Ignored - No Pika command when body has no #pika', async () => {
    vi.stubEnv('PIKA_ALLOWLIST', 'alice');
    const payload = {
      action: 'created',
      comment: { body: 'just a comment' },
      issue: { number: 1 },
      repository: { full_name: 'o/r' },
      sender: { login: 'alice', id: 1 },
      installation: { id: 1 },
    };
    const res = await handleRequest(JSON.stringify(payload), {
      'x-github-event': 'issue_comment',
      'x-github-delivery': 'no-cmd-1',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('Ignored - No Pika command');
  });

  it('returns 401 when GITHUB_WEBHOOK_SECRET is empty (fail-closed)', async () => {
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', '');
    const res = await handleRequest(JSON.stringify({ zen: 'hello' }), {
      'x-github-event': 'ping',
      'x-github-delivery': 'no-secret-1',
    });
    expect(res.status).toBe(401);
  });

  it('ignores request when PIKA_ALLOWLIST is empty (fail-closed)', async () => {
    vi.stubEnv('PIKA_ALLOWLIST', '');
    const payload = {
      action: 'created',
      comment: { body: '#pika code' },
      issue: { number: 1 },
      repository: { full_name: 'o/r' },
      sender: { login: 'alice', id: 1 },
      installation: { id: 1 },
    };
    const res = await handleRequest(JSON.stringify(payload), {
      'x-github-event': 'issue_comment',
      'x-github-delivery': 'empty-allowlist-1',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('Ignored - Unauthorized user');
  });
});
