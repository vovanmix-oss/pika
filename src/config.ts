/**
 * Configuration loader - reads from environment and .env
 * Uses native Node.js only, no external deps.
 */
import { readFileSync, lstatSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PIKA_PROJECT_ROOT = resolve(__dirname, '..');

/** Warn if an env file has permissions wider than 0o600 (any group/other or execute bit set). */
export function warnIfInsecureEnvPermissions(filePath: string): void {
  if (process.platform === 'win32') return;
  try {
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o177) !== 0) {
      console.warn(
        `[pika] WARNING: ${filePath} has permissions 0o${mode.toString(8)} (wider than 0o600). Restrict with: chmod 600 "${filePath}"`
      );
    }
  } catch {
    /* ignore stat errors */
  }
}

function loadEnv(): void {
  const envPaths: readonly string[] = [
    join(PIKA_PROJECT_ROOT, '.env'),
    join(homedir(), '.pika.env'),
  ];
  for (const p of envPaths) {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile()) {
      warnIfInsecureEnvPermissions(p);
    }
  }
  for (const p of envPaths) {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) {
      console.warn(`[pika] WARNING: Refusing to load symlinked env file: ${p}`);
      continue;
    }
    if (st && st.isFile()) {
      const content = readFileSync(p, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const eq = trimmed.indexOf('=');
          if (eq > 0) {
            const key = trimmed.slice(0, eq).trim();
            let val = trimmed.slice(eq + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1).replace(/\\n/g, '\n');
            }
            if (!(key in process.env)) process.env[key] = val;
          }
        }
      }
      break;
    }
  }
}

loadEnv();

export const GITHUB_APP_ID = process.env.GITHUB_APP_ID;
export const GITHUB_PRIVATE_KEY = process.env.GITHUB_PRIVATE_KEY?.replace(/\\n/g, '\n');
export const GITHUB_WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
export const PORT = parseInt(process.env.PORT || '3000', 10);
export const HOST: string = process.env.HOST || '127.0.0.1';

/** Comma-separated GitHub usernames allowed to trigger #pika. If empty, all users are denied (fail closed). */
export const PIKA_ALLOWLIST: readonly string[] = (process.env.PIKA_ALLOWLIST ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

/** Optional comma-separated owner/repo slugs allowed to trigger #pika. If empty, all installed repos are allowed. */
export const PIKA_REPO_ALLOWLIST: readonly string[] = (process.env.PIKA_REPO_ALLOWLIST ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

export const WORKSPACES_ROOT: string =
  process.env.AGENT_WORKSPACES_ROOT ?? join(homedir(), '.agent_workspaces');

// LLM Defaults (OpenAI-compatible API, used as fallback for reviewer)
export const LLM_API_BASE: string =
  process.env.LLM_API_BASE ?? 'http://localhost:8000/v1';
export const LLM_API_KEY: string =
  process.env.LLM_API_KEY ?? 'EMPTY';
export const LLM_MODEL_NAME: string =
  process.env.LLM_MODEL_NAME ?? 'Qwen/Qwen2.5-Coder-32B-Instruct';

// Reviewer LLM (used for #pika review)
export const REVIEWER_API_BASE: string =
  process.env.REVIEWER_API_BASE ?? LLM_API_BASE;
export const REVIEWER_API_KEY: string =
  process.env.REVIEWER_API_KEY ?? LLM_API_KEY;
export const REVIEWER_MODEL_NAME: string =
  process.env.REVIEWER_MODEL_NAME ?? LLM_MODEL_NAME;

export const PIKA_MAX_CONCURRENCY: number = parseInt(process.env.PIKA_MAX_CONCURRENCY || '2', 10);
export const REPL_TIMEOUT_MS: number = 40 * 60 * 1000;

/** Max accumulated stdout/stderr size per subprocess (4 MB) to prevent OOM. */
export const MAX_SUBPROCESS_OUTPUT_BYTES: number = 4 * 1024 * 1024;

/** Timeout for Claude Code CLI subprocess (default: 30 minutes). */
export const CLAUDE_CODE_TIMEOUT_MS: number = parseInt(
  process.env.CLAUDE_CODE_TIMEOUT_MS || String(30 * 60 * 1000),
  10
);

const ALLOWED_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'TERM',
  'USER',
  'LOGNAME',
  'SHELL',
  'TZ',
]);

const ALLOWED_ENV_PREFIXES: readonly string[] = ['LC_', 'SSL_CERT_'];

/** Build a subprocess environment using a strict allowlist plus explicit caller extras. */
export function buildSafeSubprocessEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      ALLOWED_ENV_NAMES.has(k) ||
      ALLOWED_ENV_PREFIXES.some((prefix) => k.startsWith(prefix))
    ) {
      clean[k] = v;
    }
  }
  return { ...clean, ...extra };
}

const INTERNAL_URL_RE =
  /https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|\[::1\]|[a-z0-9.-]+\.(?:ts\.net|local|internal))(?::\d+)?[^\s"']*/gi;

/** Scrub stack frames, tokens, internal URLs, and local host paths before posting errors to GitHub comments. */
export function sanitizePublicError(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null
        ? JSON.stringify(err)
        : String(err);
  const home = homedir();
  let out = raw;
  out = out.replace(/x-access-token:[^@\s"']+@/gi, 'x-access-token:***REDACTED***@');
  out = out.replace(/AUTHORIZATION:\s*(?:basic|bearer)\s+[^\s"']+/gi, 'AUTHORIZATION: ***REDACTED***');
  out = out.replace(/Bearer\s+[^\s"']+/gi, 'Bearer ***REDACTED***');
  out = out.replace(/gh[pousr]_[A-Za-z0-9_]+/g, '***REDACTED***');
  out = out.replace(/github_pat_[A-Za-z0-9_]+/g, '***REDACTED***');
  out = out.replace(/sk-[A-Za-z0-9_-]+/g, '***REDACTED***');
  out = out.replace(INTERNAL_URL_RE, '<internal-url>');
  if (WORKSPACES_ROOT) out = out.split(WORKSPACES_ROOT).join('<workspaces>');
  if (home) out = out.split(home).join('~');
  out = out.replace(/\/private\/var\/[^\s"']+/g, '<redacted-path>');
  out = out.replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+\//g, '/<user>/');
  return out.slice(0, 1200);
}
