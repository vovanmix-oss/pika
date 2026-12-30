#!/usr/bin/env bun
/**
 * Local GitHub AI Agent - Event-Driven Webhook Server
 */
import { enqueue } from './concurrency.js';
import { getInstallationToken, parsePikaCommand, postComment } from './github.js';
import { prepareTaskFromWebhook } from './workflows.js';
import { extractPikaContext, verifyWebhookSignature } from './webhook.js';
import {
  GITHUB_WEBHOOK_SECRET,
  PORT,
  HOST,
  PIKA_ALLOWLIST,
  PIKA_REPO_ALLOWLIST,
  sanitizePublicError,
} from './config.js';
import type { IssueCommentWebhookPayload } from './types.js';
const processedDeliveries = new Set<string>();
export const MAX_WEBHOOK_BODY_BYTES = 10 * 1024 * 1024;

export async function readBoundedBodyText(req: Request, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<string | null> {
  const contentLength = req.headers.get('content-length');
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) return null;
  }
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export async function fetchHandler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return new Response('OK');

  const signature = req.headers.get('x-hub-signature-256');
  if (!GITHUB_WEBHOOK_SECRET || !GITHUB_WEBHOOK_SECRET.trim()) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) {
    return new Response('Unauthorized', { status: 401 });
  }

  const event = req.headers.get('x-github-event');
  const deliveryId = req.headers.get('x-github-delivery');
  const bodyText = await readBoundedBodyText(req);
  if (bodyText === null) {
    return new Response('Payload Too Large', { status: 413 });
  }

  if (!verifyWebhookSignature(bodyText, signature, GITHUB_WEBHOOK_SECRET)) {
    return new Response('Unauthorized', { status: 401 });
  }

  if (!deliveryId || processedDeliveries.has(deliveryId)) {
    return new Response('Already processed', { status: 200 });
  }
  if (processedDeliveries.size > 1000) {
    const oldest = processedDeliveries.values().next().value;
    if (oldest) processedDeliveries.delete(oldest);
  }
  processedDeliveries.add(deliveryId);

  if (event === 'ping') {
    return new Response('Pong', { status: 200 });
  }

  const knownEvents = new Set(['issue_comment', 'issues', 'pull_request', 'pull_request_review_comment']);
  if (!knownEvents.has(event ?? '')) {
    return new Response('Accepted', { status: 202 });
  }

  let payload: IssueCommentWebhookPayload & { action?: string; changes?: { body?: unknown } };
  try {
    payload = JSON.parse(bodyText) as IssueCommentWebhookPayload & { action?: string; changes?: { body?: unknown } };
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }

  const repoFullName = payload.repository?.full_name?.trim().toLowerCase() ?? '';
  if (PIKA_REPO_ALLOWLIST.length > 0 && (!repoFullName || !PIKA_REPO_ALLOWLIST.includes(repoFullName))) {
    return new Response('Ignored - Unauthorized repository', { status: 200 });
  }

  const isComment = event === 'issue_comment' && ['created', 'edited'].includes(payload.action ?? '');
  const isIssueOpen =
    event === 'issues' &&
    (payload.action === 'opened' || (payload.action === 'edited' && payload.changes?.body !== undefined));
  const isPROpen =
    event === 'pull_request' &&
    (payload.action === 'opened' || (payload.action === 'edited' && payload.changes?.body !== undefined));
  const isReviewComment =
    event === 'pull_request_review_comment' && ['created', 'edited'].includes(payload.action ?? '');

  if (isComment || isIssueOpen || isPROpen || isReviewComment) {

    if (!payload.sender?.login || !payload.installation?.id) {
      return new Response('Ignored - Missing context', { status: 200 });
    }

    if (payload.sender.login.endsWith('[bot]')) {
      return new Response('Accepted', { status: 202 });
    }

    const login = payload.sender.login.toLowerCase();
    if (PIKA_ALLOWLIST.length === 0 || !PIKA_ALLOWLIST.includes(login)) {
      return new Response('Ignored - Unauthorized user', { status: 200 });
    }
    if (
      (isComment || isIssueOpen) &&
      payload.issue?.user?.login &&
      !PIKA_ALLOWLIST.includes(payload.issue.user.login.toLowerCase())
    ) {
      return new Response('Ignored - Untrusted issue author', { status: 200 });
    }
    if (
      (isReviewComment || isPROpen) &&
      payload.pull_request?.user?.login &&
      !PIKA_ALLOWLIST.includes(payload.pull_request.user.login.toLowerCase())
    ) {
      return new Response('Ignored - Untrusted PR author', { status: 200 });
    }

    const ctx = extractPikaContext(payload);
    if (!ctx) return new Response('Ignored - Invalid payload', { status: 200 });

    const cmd = parsePikaCommand(ctx.bodyText);
    if (!cmd) return new Response('Ignored - No Pika command', { status: 200 });

    // Return 202 immediately to avoid GitHub webhook timeout (10s). All I/O runs in queue.
    const response = new Response('Accepted', { status: 202 });

    if (cmd.invalidRoles) {
      enqueue(`${ctx.repo}/invalid-roles-${ctx.issueNumber}`, async () => {
        const token = await getInstallationToken(ctx.installationId, { repo: ctx.repo, readOnly: true });
        await postComment(
          ctx.repo,
          ctx.issueNumber,
          '⚠️ **Invalid review roles.** Valid roles: `security`, `performance`, `architect`, `quality`, `test`. Check your bracketed list for typos (e.g. `[secrity]` → `[security]`).',
          token
        );
      });
      return response;
    }

    enqueue(`${ctx.repo}/metadata-${ctx.issueNumber}`, async (metaSignal) => {
      try {
        const initialToken = await getInstallationToken(ctx.installationId, {
          repo: ctx.repo,
          readOnly: true,
        });
        await postComment(ctx.repo, ctx.issueNumber, '👀 Queued! Taking a look shortly...', initialToken);
        if (metaSignal.aborted) return;
        const freshToken = await getInstallationToken(ctx.installationId, {
          repo: ctx.repo,
          readOnly: true,
        });
        const prepared = await prepareTaskFromWebhook(ctx, freshToken, cmd);
        if (metaSignal.aborted) return;
        if (prepared) {
          enqueue(prepared.lockKey, async (signal) => {
            try {
              await prepared.execute(signal);
            } catch (err) {
              if (err instanceof Error && err.name === 'AbortError') return;
              const safeErr = sanitizePublicError(err);
              const token = await getInstallationToken(prepared.installationId, {
                repo: ctx.repo,
                readOnly: true,
              });
              await postComment(
                ctx.repo,
                ctx.issueNumber,
                `⚠️ **Agent Execution Failed:**\n\`\`\`text\n${safeErr}\n\`\`\``,
                token
              ).catch((postErr) => console.error('[pika] Failed to post comment:', sanitizePublicError(postErr)));
            }
          });
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        console.error('[pika] Webhook error:', sanitizePublicError(err));
        const safeErr = sanitizePublicError(err);
        const token = await getInstallationToken(ctx.installationId, {
          repo: ctx.repo,
          readOnly: true,
        });
        await postComment(
          ctx.repo,
          ctx.issueNumber,
          `⚠️ **Context Routing Failed:**\n\`\`\`text\n${safeErr}\n\`\`\``,
          token
        ).catch((postErr) => console.error('[pika] Failed to post comment:', sanitizePublicError(postErr)));
      }
    });

    return response;
  }

  return new Response('Accepted', { status: 202 });
}

if (import.meta.main) {
  if (!GITHUB_WEBHOOK_SECRET || !GITHUB_WEBHOOK_SECRET.trim()) {
    console.error('[pika] FATAL: GITHUB_WEBHOOK_SECRET is required. Refusing to start webhook server.');
    process.exit(1);
  }
  if (PIKA_ALLOWLIST.length === 0) {
    console.error('[pika] FATAL: PIKA_ALLOWLIST is empty. Configure at least one trusted GitHub username.');
    process.exit(1);
  }
  Bun.serve({ hostname: HOST, port: PORT, fetch: fetchHandler });
  console.log(`[pika] Webhook server listening on ${HOST}:${PORT}`);

  function gracefulShutdown(): void {
    console.log('\n[pika] Shutting down cleanly...');
    process.exit(0);
  }
  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
}
