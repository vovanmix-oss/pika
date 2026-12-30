/**
 * Tests for src/webhook.ts - verifyWebhookSignature and extractPikaContext.
 */
import { describe, it, expect } from 'vitest';
import { verifyWebhookSignature, extractPikaContext } from '../src/webhook.js';
import * as crypto from 'crypto';
import type { IssueCommentWebhookPayload } from '../src/types.js';

describe('verifyWebhookSignature', () => {
  const secret = 'my-secret';
  const body = '{"action":"created"}';

  function computeSignature(payload: string, key: string): string {
    const hmac = crypto.createHmac('sha256', key).update(payload).digest('hex');
    return `sha256=${hmac}`;
  }

  it('returns false when secret is undefined (fail-closed)', () => {
    expect(verifyWebhookSignature(body, 'sha256=xxx', undefined)).toBe(false);
    expect(verifyWebhookSignature(body, null, undefined)).toBe(false);
  });

  it('returns false when signature is null but secret is set', () => {
    expect(verifyWebhookSignature(body, null, secret)).toBe(false);
  });

  it('returns true for valid signature', () => {
    const sig = computeSignature(body, secret);
    expect(verifyWebhookSignature(body, sig, secret)).toBe(true);
  });

  it('returns false for wrong signature', () => {
    expect(verifyWebhookSignature(body, 'sha256=wrong', secret)).toBe(false);
  });

  it('returns false when body differs', () => {
    const sig = computeSignature(body, secret);
    expect(verifyWebhookSignature('different body', sig, secret)).toBe(false);
  });

  it('returns false for truncated signature (length mismatch)', () => {
    const sig = computeSignature(body, secret);
    expect(verifyWebhookSignature(body, sig.slice(0, -2), secret)).toBe(false);
  });
});

describe('extractPikaContext', () => {
  it('returns context with bodyText null when comment/issue/PR have no body', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'created',
      repository: { full_name: 'owner/repo' },
      issue: { number: 1 },
      sender: { login: 'alice', id: 100 },
      installation: { id: 1 },
    };
    const ctx = extractPikaContext(payload);
    expect(ctx).not.toBeNull();
    expect(ctx!.bodyText).toBeNull();
    expect(ctx!.issueNumber).toBe(1);
  });

  it('extracts context from comment', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'created',
      comment: { body: '#pika code do thing' },
      issue: { number: 42 },
      repository: { full_name: 'owner/repo' },
      sender: { login: 'alice', id: 100 },
      installation: { id: 5 },
    };
    const ctx = extractPikaContext(payload);
    expect(ctx).not.toBeNull();
    expect(ctx!.bodyText).toBe('#pika code do thing');
    expect(ctx!.issueNumber).toBe(42);
    expect(ctx!.repo).toBe('owner/repo');
    expect(ctx!.senderLogin).toBe('alice');
    expect(ctx!.senderId).toBe(100);
    expect(ctx!.installationId).toBe(5);
  });

  it('extracts context from issue when no comment', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'opened',
      issue: { number: 10, body: 'issue body' },
      repository: { full_name: 'a/b' },
      sender: { login: 'bob', id: 200 },
      installation: { id: 2 },
    };
    const ctx = extractPikaContext(payload);
    expect(ctx).not.toBeNull();
    expect(ctx!.bodyText).toBe('issue body');
    expect(ctx!.issueNumber).toBe(10);
  });

  it('extracts context from pull_request when no comment', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'opened',
      pull_request: { number: 99, body: 'PR body' },
      repository: { full_name: 'x/y' },
      sender: { login: 'charlie', id: 300 },
      installation: { id: 3 },
    };
    const ctx = extractPikaContext(payload);
    expect(ctx).not.toBeNull();
    expect(ctx!.bodyText).toBe('PR body');
    expect(ctx!.issueNumber).toBe(99);
  });

  it('returns null when repo is missing', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'created',
      comment: { body: 'x' },
      issue: { number: 1 },
      repository: { full_name: '' as unknown as string },
      sender: { login: 'a', id: 1 },
      installation: { id: 1 },
    };
    const badPayload = { ...payload, repository: undefined } as unknown as IssueCommentWebhookPayload;
    expect(extractPikaContext(badPayload)).toBeNull();
  });

  it('returns null when senderLogin is empty', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'created',
      comment: { body: 'x' },
      issue: { number: 1 },
      repository: { full_name: 'o/r' },
      sender: { login: '', id: 1 },
      installation: { id: 1 },
    };
    expect(extractPikaContext(payload)).toBeNull();
  });

  it('returns null when senderId is undefined', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'created',
      comment: { body: 'x' },
      issue: { number: 1 },
      repository: { full_name: 'o/r' },
      sender: { login: 'a', id: undefined },
      installation: { id: 1 },
    };
    expect(extractPikaContext(payload)).toBeNull();
  });

  it('returns null when installationId is undefined', () => {
    const payload: IssueCommentWebhookPayload = {
      action: 'created',
      comment: { body: 'x' },
      issue: { number: 1 },
      repository: { full_name: 'o/r' },
      sender: { login: 'a', id: 1 },
      installation: undefined,
    };
    const badPayload = { ...payload } as unknown as IssueCommentWebhookPayload;
    expect(extractPikaContext(badPayload)).toBeNull();
  });
});
