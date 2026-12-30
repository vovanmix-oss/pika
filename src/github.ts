/**
 * GitHub API client - Dynamic Installation Token Auth
 */
import jwt from 'jsonwebtoken';
import { GITHUB_APP_ID, GITHUB_PRIVATE_KEY, PIKA_ALLOWLIST } from './config.js';
import { assertSafeGitRef, assertSafeRepoSlug } from './path-utils.js';
import type {
  GitHubIssueOrPR,
  GitHubPullRequest,
  GitHubRepo,
  PikaCommand,
} from './types.js';
import { PikaCommandType, ReviewRole } from './types.js';

const BASE = 'https://api.github.com' as const;
const PIKA_CODE_RE = /(?:^|\n)\s*#pika\s+code(?:\s+|$)(.*)/is;
const PIKA_REVIEW_RE = /(?:^|\n)\s*#pika\s+review(?:[ \t]*\[([^\]]+)\])?(?:\s+|$)(.*)/is;
export interface InstallationTokenOptions {
  readonly repo?: string;
  readonly readOnly?: boolean;
}

/** Cache the Promise to coalesce concurrent requests (Request Coalescing), keyed by installation + repo + ro/rw */
const tokenCache = new Map<string, Promise<{ token: string; expiresAt: number }>>();

/** Clear cached installation tokens (exported for testing). */
export function clearInstallationTokenCache(): void {
  tokenCache.clear();
}

const EXPIRY_THRESHOLD_MS = 30 * 60 * 1000;

function headers(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'pika-agent/1.0',
    Authorization: `Bearer ${token}`,
  };
}

export async function getInstallationToken(
  installationId: number,
  opts?: InstallationTokenOptions
): Promise<string> {
  let repoName: string | undefined;
  if (opts?.repo && opts.repo.trim()) {
    const trimmed = opts.repo.trim();
    if (trimmed.includes('/')) {
      const safeSlug = assertSafeRepoSlug(trimmed);
      const parts = safeSlug.split('/');
      repoName = parts[parts.length - 1];
    } else {
      repoName = trimmed;
    }
  }
  const cacheKey = `${installationId}:${repoName ?? '*'}:${opts?.readOnly ? 'ro' : 'rw'}`;
  const now = Date.now();
  const expiryThreshold = now + EXPIRY_THRESHOLD_MS;

  const pending = tokenCache.get(cacheKey);
  if (pending) {
    const result = await pending.catch(() => null);
    if (result && result.expiresAt > expiryThreshold) return result.token;
    if (!result) tokenCache.delete(cacheKey);
    else if (tokenCache.get(cacheKey) !== pending) return getInstallationToken(installationId, opts);
    else if (result.expiresAt <= expiryThreshold) tokenCache.delete(cacheKey);
  }

  if (!GITHUB_APP_ID || !GITHUB_PRIVATE_KEY) throw new Error('Missing App ID or Private Key');

  const fetchPromise = (async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = { iat: nowSec - 60, exp: nowSec + 10 * 60, iss: GITHUB_APP_ID };
    const encodedJwt = jwt.sign(payload, GITHUB_PRIVATE_KEY, { algorithm: 'RS256' });

    const url = `${BASE}/app/installations/${installationId}/access_tokens`;
    const reqHeaders: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${encodedJwt}`,
    };
    const requestInit: RequestInit = {
      method: 'POST',
      headers: reqHeaders,
    };
    if (repoName) {
      reqHeaders['Content-Type'] = 'application/json';
      requestInit.body = JSON.stringify({
        repositories: [repoName],
        permissions: opts?.readOnly
          ? { contents: 'read', issues: 'write', pull_requests: 'write' }
          : { contents: 'write', issues: 'write', pull_requests: 'write' },
      });
    }

    const res = await fetch(url, requestInit);

    if (!res.ok) throw new Error(`Failed to fetch token: ${res.status}`);
    let data: { token: string; expires_at: string };
    try {
      data = (await res.json()) as { token: string; expires_at: string };
    } catch (parseErr) {
      tokenCache.delete(cacheKey);
      throw parseErr;
    }
    return {
      token: data.token,
      expiresAt: new Date(data.expires_at).getTime(),
    };
  })().catch((err: unknown) => {
    tokenCache.delete(cacheKey);
    throw err;
  });

  fetchPromise.finally(() => {
    fetchPromise.then((res) => {
      if (res && res.expiresAt <= Date.now() + EXPIRY_THRESHOLD_MS) tokenCache.delete(cacheKey);
    }).catch(() => tokenCache.delete(cacheKey));
  });
  tokenCache.set(cacheKey, fetchPromise);
  const result = await fetchPromise;
  return result.token;
}

function stripFencedCodeBlocks(input: string): string {
  const lines = input.split('\n');
  const out: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const btMatch = line.match(/^[ ]{0,3}(`{3,})[^`]*$/);
      const tildeMatch = !btMatch ? line.match(/^[ ]{0,3}(~{3,})/) : null;
      const m = btMatch ?? tildeMatch;
      if (m) {
        fenceChar = m[1]![0] as '`' | '~';
        fenceLen = m[1]!.length;
        continue;
      }
      out.push(line);
    } else {
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join('\n');
}

export function parsePikaCommand(body: unknown): PikaCommand | null {
  if (!body || typeof body !== 'string') return null;

  // Strip HTML comments, markdown blockquotes, and variable-length fenced code blocks so hidden/template/quoted text doesn't match
  let sanitizedBody = body
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s*>.*$/gm, '');
  sanitizedBody = stripFencedCodeBlocks(sanitizedBody)
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();

  // Robust flag parsing: lookahead (?=\s|$) avoids consuming trailing space, fixing adjacent flags
  const skipSpec = /(?:^|\s)--no-spec(?=\s|$)/i.test(sanitizedBody);
  sanitizedBody = sanitizedBody.replace(/(?:^|\s)--no-spec(?=\s|$)/gi, ' ').trim();

  const codeMatch = sanitizedBody.match(PIKA_CODE_RE);
  if (codeMatch) {
    return {
      type: PikaCommandType.Code,
      skipSpec,
      prompt: (codeMatch[1] ?? '').trim(),
    };
  }

  const reviewMatch = sanitizedBody.match(PIKA_REVIEW_RE);
  if (reviewMatch) {
    const rolesStr = reviewMatch[1];
    const prompt = (reviewMatch[2] ?? '').trim();
    let roles: ReviewRole[] = Object.values(ReviewRole);
    let invalidRoles = false;

    if (rolesStr) {
      const parsedRoles = rolesStr.split(',').map((s) => s.trim().toLowerCase());
      const validRoles = parsedRoles.filter((r) =>
        Object.values(ReviewRole).includes(r as ReviewRole)
      ) as ReviewRole[];
      if (parsedRoles.length !== validRoles.length) {
        invalidRoles = true;
        roles = [];
      } else if (validRoles.length > 0) {
        roles = validRoles;
      }
    }

    return {
      type: PikaCommandType.Review,
      prompt,
      roles,
      skipSpec,
      ...(invalidRoles ? { invalidRoles: true as const } : {}),
    };
  }

  return null;
}

/**
 * Fetch issue or PR details
 */
export async function getIssueOrPR(
  repo: string,
  number: number,
  token: string,
  isPR: boolean = false
): Promise<GitHubIssueOrPR | GitHubPullRequest> {
  const path = isPR ? 'pulls' : 'issues';
  const url = `${BASE}/repos/${repo}/${path}/${number}`;
  const res = await fetch(url, { headers: headers(token) });
  if (!res.ok) throw new Error(`GitHub API: ${res.status}`);
  return res.json() as Promise<GitHubIssueOrPR | GitHubPullRequest>;
}

/**
 * Get default branch of repo
 */
export async function getDefaultBranch(repo: string, token: string): Promise<string> {
  const url = `${BASE}/repos/${repo}`;
  const res = await fetch(url, { headers: headers(token) });
  if (!res.ok) throw new Error(`GitHub API: ${res.status}`);
  const data = (await res.json()) as GitHubRepo;
  return data.default_branch ?? 'main';
}

/** GraphQL node for CrossReferencedEvent with PR source. */
interface GraphQLTimelineNode {
  readonly willCloseTarget?: boolean;
  readonly source?: {
    readonly __typename?: string;
    readonly number?: number;
    readonly title?: string | null;
    readonly body?: string | null;
    readonly url?: string | null;
    readonly headRefName?: string | null;
    readonly baseRefName?: string | null;
    readonly state?: string | null;
    readonly author?: { readonly login?: string | null } | null;
    readonly headRepository?: { readonly nameWithOwner?: string | null } | null;
  } | null;
}

/** GraphQL response for issue timeline (CrossReferencedEvent with PR source). */
interface GraphQLTimelineResponse {
  readonly data?: {
    readonly repository?: {
      readonly issue?: {
        readonly timelineItems?: {
          readonly nodes?: ReadonlyArray<GraphQLTimelineNode | null> | null;
        } | null;
      } | null;
    } | null;
  } | null;
  readonly errors?: ReadonlyArray<{ readonly message?: string }>;
}

/**
 * Find PR linked to an issue via Closes/Fixes/Resolves.
 * Uses GraphQL timelineItems (synchronous, avoids Search API rate limits and eventual consistency).
 */
export async function getLinkedPR(
  repo: string,
  issueNumber: number,
  token: string,
  allowlist: readonly string[] = PIKA_ALLOWLIST
): Promise<GitHubPullRequest | null> {
  const safeRepo = assertSafeRepoSlug(repo);
  const allowed = new Set(allowlist.map((u) => u.trim().toLowerCase()).filter(Boolean));
  if (allowed.size === 0) return null;
  const [owner, name] = safeRepo.split('/');
  const query = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 100) {
            nodes {
              ... on CrossReferencedEvent {
                willCloseTarget
                source {
                  __typename
                  ... on PullRequest {
                    number
                    title
                    body
                    url
                    headRefName
                    baseRefName
                    state
                    author { login }
                    headRepository { nameWithOwner }
                  }
                }
              }
            }
          }
        }
      }
    }
  `;
  const res = await fetch(`${BASE}/graphql`, {
    method: 'POST',
    headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { owner, name, number: issueNumber } }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL API: ${res.status}`);
  const data = (await res.json()) as GraphQLTimelineResponse;
  if (data.errors?.length) throw new Error(`GraphQL Errors: ${JSON.stringify(data.errors)}`);

  const nodes = data.data?.repository?.issue?.timelineItems?.nodes ?? [];
  for (const node of nodes) {
    if (!node) continue;
    if (node.source?.__typename === 'PullRequest' && node.source?.state === 'OPEN') {
      const pr = node.source;
      // Support PRs targeting non-default branches; regex handles multi-issue PRs (Closes #1, #2)
      const closesIssue = new RegExp(
        `(?:Closes|Fixes|Resolves)\\s+#${issueNumber}\\b`,
        'i'
      ).test(pr.body || '');
      if (node.willCloseTarget || closesIssue) {
        const authorLogin = pr.author?.login?.trim().toLowerCase() ?? '';
        const headRepoName = pr.headRepository?.nameWithOwner?.trim() ?? '';
        if (!authorLogin || !allowed.has(authorLogin)) continue;
        if (!headRepoName || headRepoName.toLowerCase() !== safeRepo.toLowerCase()) continue;
        try {
          if (pr.headRefName) assertSafeGitRef(pr.headRefName);
          if (pr.baseRefName) assertSafeGitRef(pr.baseRefName);
        } catch {
          continue;
        }
        return {
          title: pr.title ?? null,
          body: pr.body ?? null,
          html_url: pr.url ?? '',
          user: pr.author?.login ? { login: pr.author.login } : null,
          head: pr.headRefName ? { ref: pr.headRefName, repo: { full_name: headRepoName } } : null,
          base: pr.baseRefName ? { ref: pr.baseRefName } : null,
        };
      }
    }
  }
  return null;
}

/** Security scrubber: prevents token from leaking in outgoing comments/PR bodies */
function scrub(text: string | null | undefined, token: string): string {
  if (!text) return '';
  let out = text;
  out = out.split(token).join('***REDACTED_TOKEN***');
  out = out.replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***REDACTED***@');
  return out;
}

/**
 * Create PR
 */
export async function createPR(
  repo: string,
  head: string,
  base: string,
  title: string,
  body: string,
  token: string
): Promise<GitHubPullRequest> {
  const url = `${BASE}/repos/${repo}/pulls`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: scrub(title, token), head, base, body: scrub(body, token) }),
  });
  if (!res.ok) throw new Error(`Create PR failed: ${res.status}`);
  return res.json() as Promise<GitHubPullRequest>;
}

/**
 * Post comment on issue or PR.
 */
export async function postComment(
  repo: string,
  issueNumber: number,
  body: string,
  token: string
): Promise<void> {
  const url = `${BASE}/repos/${repo}/issues/${issueNumber}/comments`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: scrub(body, token) }),
  });
  if (!res.ok) throw new Error(`Post comment failed: ${res.status}`);
}

/**
 * Extract linked issue number from a PR body (Closes/Fixes/Resolves #N).
 */
export function getLinkedIssueNumber(body: string | null | undefined): number | null {
  if (!body) return null;
  const match = body.match(/(?:Closes|Fixes|Resolves)\s+#(\d+)\b/i);
  return match ? parseInt(match[1], 10) : null;
}
