/**
 * Webhook utilities - pure functions for signature verification and context extraction.
 * Extracted for testability without starting the server.
 */
import * as crypto from 'crypto';
import type { IssueCommentWebhookPayload, PikaWebhookContext } from './types.js';

export function verifyWebhookSignature(
  bodyText: string,
  signature: string | null,
  secret: string | undefined
): boolean {
  if (!secret || !signature) return false;
  const hmac = crypto.createHmac('sha256', secret).update(bodyText).digest('hex');
  const expected = Buffer.from(`sha256=${hmac}`);
  const actual = Buffer.from(signature);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function extractPikaContext(payload: IssueCommentWebhookPayload): PikaWebhookContext | null {
  const bodyText =
    payload.comment?.body ?? payload.issue?.body ?? payload.pull_request?.body ?? null;
  const issueNumber = payload.issue?.number ?? payload.pull_request?.number;
  const repo = payload.repository?.full_name;
  const senderLogin = payload.sender?.login ?? '';
  const senderId = payload.sender?.id;
  const installationId = payload.installation?.id;

  if (
    bodyText === undefined ||
    issueNumber === undefined ||
    !repo ||
    !senderLogin ||
    senderId === undefined ||
    installationId === undefined
  ) {
    return null;
  }

  return { bodyText, issueNumber, repo, senderLogin, senderId, installationId };
}
