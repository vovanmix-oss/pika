import { spawnRipgrep } from './spawn.js';
import { lstatSync, readFileSync, realpathSync, existsSync, statSync } from 'fs';
import { join, relative, resolve, isAbsolute } from 'path';
import { askLLMWithTools, type ChatMessage, type ToolDefinition } from './llm.js';
import { getRepoMap } from './repomap.js';
import { assertPathInWorkspace } from './path-utils.js';

export const REVIEW_TOOL_INSTRUCTIONS = `
Use the provided tools (search_codebase, get_repo_map, read_file) to fetch context as needed.
When done, call submit_review with your review text. If no issues found, call submit_review with exactly [PIKA_CLEAN].
`;

const MAX_REVIEW_FILE_BYTES = 1_048_576; // 1 MB
const MAX_REVIEW_READ_LINES = 400;
const MAX_REVIEW_READ_BYTES = 32 * 1024; // 32 KB

const BLOCKED_REVIEW_FILE_SEGMENTS_RE =
  /^(?:\.git|\.env.*|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.yarnrc\.yml|id_rsa.*|id_ed25519.*|id_ecdsa.*|id_dsa.*|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;

function isBlockedReviewRelativePath(relPath: string): boolean {
  const segments = relPath.split(/[\/\\]/).filter(Boolean);
  return segments.some((seg) => BLOCKED_REVIEW_FILE_SEGMENTS_RE.test(seg));
}

/**
 * Safely resolve and read a regular file inside wsPath for the review agent.
 * Rejects symlinks (including intermediate symlink dirs), non-regular files,
 * workspace traversal, and sensitive credential/config paths.
 */
export function readSafeReviewWorkspaceFile(wsPath: string, requestedPath: string): string {
  const resolvedWs = existsSync(wsPath) ? realpathSync(wsPath) : resolve(wsPath);
  const rawCandidate = resolve(resolvedWs, requestedPath);
  const relCandidate = relative(resolvedWs, rawCandidate);
  if (!relCandidate || relCandidate.startsWith('..') || isAbsolute(relCandidate)) {
    throw new Error(`Path traversal blocked: ${requestedPath} resolves outside workspace.`);
  }
  if (isBlockedReviewRelativePath(relCandidate)) {
    throw new Error('Reading sensitive configuration, secret, or .git files is blocked for security.');
  }

  let cur = resolvedWs;
  for (const seg of relCandidate.split(/[\/\\]/).filter(Boolean)) {
    cur = join(cur, seg);
    const segStat = lstatSync(cur);
    if (segStat.isSymbolicLink()) {
      throw new Error(`Symlink escape blocked: ${requestedPath} contains a symbolic link.`);
    }
  }

  const resolvedPath = assertPathInWorkspace(resolvedWs, requestedPath);
  const st = lstatSync(resolvedPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Symlinks and non-regular files are blocked for security.');
  }
  const realPath = realpathSync(resolvedPath);
  const realRel = relative(resolvedWs, realPath);
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel) || isBlockedReviewRelativePath(realRel)) {
    throw new Error('Reading sensitive configuration, secret, or .git files is blocked for security.');
  }
  const realStat = statSync(realPath);
  if (realStat.size > MAX_REVIEW_FILE_BYTES) {
    throw new Error(`File exceeds maximum review read size (${MAX_REVIEW_FILE_BYTES} bytes).`);
  }
  return readFileSync(realPath, 'utf8');
}

/**
 * Review architect with tool-calling: no hydrateContext upfront.
 * Passes minimal prompt (PR title, desc, diff summary, changed files).
 * LLM fetches context lazily via search_codebase, get_repo_map, read_file.
 */
export async function runReviewArchitectWithTools(
  wsPath: string,
  systemPrompt: string,
  minimalUserContent: string,
  signal?: AbortSignal
): Promise<{ plan: string }> {
  const tools: ToolDefinition[] = [
    {
      type: 'function',
      function: {
        name: 'search_codebase',
        description: 'Search codebase using ripgrep to find exact file paths and lines.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            isRegex: { type: 'boolean' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_repo_map',
        description: 'Get a PageRank-scored AST repo map of the 50 most relevant function/class signatures.',
        parameters: {
          type: 'object',
          properties: {
            keywords: { type: 'array', items: { type: 'string' } },
          },
          required: ['keywords'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a specific file with line numbers prepended.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            start_line: { type: 'number' },
            end_line: { type: 'number' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'submit_review',
        description: 'Submit the final review. Use [PIKA_CLEAN] if no issues found.',
        parameters: {
          type: 'object',
          properties: {
            review: { type: 'string', description: 'The review text or [PIKA_CLEAN]' },
          },
          required: ['review'],
        },
      },
    },
  ];

  const fullSystemPrompt = systemPrompt + REVIEW_TOOL_INSTRUCTIONS;

  const messages: ChatMessage[] = [
    { role: 'system', content: fullSystemPrompt },
    { role: 'user', content: minimalUserContent },
  ];

  for (let i = 0; i < 20; i++) {
    const isLastIteration = i === 19;
    if (isLastIteration) {
      messages.push({
        role: 'user',
        content:
          'You are approaching the iteration limit. Submit your review now via submit_review with whatever you have determined so far.',
      });
    }

    const response = await askLLMWithTools(messages, tools, signal);

    if (response.tool_calls && response.tool_calls.length > 0) {
      messages.push({
        role: 'assistant',
        content: response.content ?? undefined,
        tool_calls: response.tool_calls,
      });

      for (const call of response.tool_calls) {
        let args: Record<string, unknown>;
        try {
          args = JSON.parse(call.function.arguments) as Record<string, unknown>;
        } catch (parseErr) {
          const errMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: `JSON parse error: ${errMsg}. Please fix the malformed JSON and try again.`,
          });
          continue;
        }

        let resultStr = '';

        if (call.function.name === 'submit_review') {
          const review = typeof args.review === 'string' ? args.review : String(args.review ?? '');
          return { plan: review };
        } else if (call.function.name === 'search_codebase') {
          const query = String(args.query ?? '');
          const isRegex = Boolean(args.isRegex);
          const rgArgs = [
            '-n',
            '--no-config',
            '--no-follow',
            '--glob-case-insensitive',
            ...(isRegex ? ['-e'] : ['-F']),
            '--glob', '!package-lock.json',
            '--glob', '!pnpm-lock.yaml',
            '--glob', '!yarn.lock',
            '--glob', '!bun.lock',
            '--glob', '!bun.lockb',
            '--glob', '!*.lock',
            '--glob', '!.git/**',
            '--glob', '!.env',
            '--glob', '!.env*',
            '--glob', '!.npmrc',
            '--glob', '!.pypirc',
            '--glob', '!.netrc',
            '--glob', '!.git-credentials',
            '--glob', '!.yarnrc.yml',
            '--glob', '!*.pem',
            '--glob', '!*.key',
            '--glob', '!*.p12',
            '--glob', '!*.pfx',
            '--glob', '!*.jks',
            '--glob', '!*.keystore',
            '--glob', '!**/id_rsa*',
            '--glob', '!**/id_ed25519*',
            '--glob', '!**/id_ecdsa*',
            '--glob', '!**/id_dsa*',
            '--',
            query,
          ];
          const res = await spawnRipgrep(rgArgs, { cwd: wsPath, signal });
          if (res.timedOut) {
            resultStr = 'search_codebase timed out (30s). Try a narrower query.';
          } else if (res.status !== 0) {
            resultStr = res.stderr?.trim()
              ? `search_codebase failed (invalid regex?): ${res.stderr.slice(0, 500)}`
              : 'No matches found.';
          } else {
            resultStr = res.stdout.slice(0, 5000) || 'No matches found.';
          }
        } else if (call.function.name === 'get_repo_map') {
          try {
            const keywords = Array.isArray(args.keywords)
              ? (args.keywords as string[]).filter((k): k is string => typeof k === 'string')
              : [];
            resultStr = await getRepoMap(wsPath, keywords);
          } catch (e) {
            resultStr = `Error getting repo map: ${e instanceof Error ? e.message : String(e)}`;
          }
        } else if (call.function.name === 'read_file') {
          try {
            const requestedPath = String(args.path ?? '');
            const content = readSafeReviewWorkspaceFile(wsPath, requestedPath);
            const lines = content.split('\n');
            const start =
              typeof args.start_line === 'number' && Number.isFinite(args.start_line)
                ? Math.max(0, Math.floor(args.start_line) - 1)
                : 0;
            const requestedEnd =
              typeof args.end_line === 'number' && Number.isFinite(args.end_line)
                ? Math.min(lines.length, Math.floor(args.end_line))
                : lines.length;
            const end = Math.min(requestedEnd, start + MAX_REVIEW_READ_LINES);
            let sliceStr = lines
              .slice(start, end)
              .map((l, idx) => `${start + idx + 1}| ${l}`)
              .join('\n');
            if (Buffer.byteLength(sliceStr, 'utf8') > MAX_REVIEW_READ_BYTES) {
              sliceStr =
                Buffer.from(sliceStr, 'utf8').subarray(0, MAX_REVIEW_READ_BYTES).toString('utf8') +
                '\n...[truncated to 32 KB]';
            } else if (end < requestedEnd) {
              sliceStr += `\n...[truncated to ${MAX_REVIEW_READ_LINES} lines; request start_line=${end + 1}]`;
            }
            resultStr = sliceStr;
          } catch (e) {
            resultStr = `Error reading file: ${e instanceof Error ? e.message : String(e)}`;
          }
        } else {
          resultStr = `Unknown tool: ${call.function.name}`;
        }

        messages.push({ role: 'tool', tool_call_id: call.id, content: resultStr });
      }
    } else {
      messages.push({ role: 'assistant', content: response.content ?? '' });
      messages.push({
        role: 'user',
        content: 'Please use the tools to investigate and then call submit_review with your review.',
      });
    }
  }

  throw new Error('Review architect exceeded maximum tool call iterations.');
}
