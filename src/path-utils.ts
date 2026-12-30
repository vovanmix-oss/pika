/**
 * Shared path utilities for workspace-bound operations.
 * Used by Architect (read_file) and Coder to prevent path traversal and symlink escapes.
 */
import { existsSync, realpathSync } from 'fs';
import { dirname, resolve, sep } from 'path';

/** Shell metacharacters that could enable command injection when passed via env. */
const SHELL_META = /[;&|$`\\'"\n\r*?[\]{}()<>!]/;

/** Assert resolved path (and symlink target if present) is strictly inside wsPath. */
export function assertPathInWorkspace(wsPath: string, specFile: string): string {
  const resolvedWs = existsSync(wsPath) ? realpathSync(wsPath) : resolve(wsPath);
  const candidate = resolve(resolvedWs, specFile);
  const wsWithSep = resolvedWs.endsWith(sep) ? resolvedWs : resolvedWs + sep;
  if (candidate !== resolvedWs && !candidate.startsWith(wsWithSep)) {
    throw new Error(`Path traversal blocked: ${specFile} resolves outside workspace.`);
  }
  const checkTarget = existsSync(candidate)
    ? realpathSync(candidate)
    : existsSync(dirname(candidate))
      ? realpathSync(dirname(candidate))
      : candidate;
  if (checkTarget !== resolvedWs && !checkTarget.startsWith(wsWithSep)) {
    throw new Error(`Symlink escape blocked: ${specFile} targets outside workspace.`);
  }
  return candidate;
}

/** Reject filepaths containing shell metacharacters to prevent command injection. */
export function sanitizeFilepathForShell(filepath: string): string {
  const trimmed = filepath.trim();
  if (SHELL_META.test(trimmed)) {
    throw new Error(`Invalid filepath: contains shell metacharacters. Path: ${trimmed.slice(0, 50)}...`);
  }
  return trimmed;
}

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const UNSAFE_GIT_REF_CHARS = /[\x00-\x20\x7f~^:?*[\\;&|$'"<>()!{}]/;

/** Validate owner/repo slug to prevent path traversal or URL injection. */
export function assertSafeRepoSlug(repo: string): string {
  const trimmed = repo.trim();
  if (!REPO_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid repository slug: ${trimmed.slice(0, 80)}`);
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('-'))) {
    throw new Error(`Invalid repository slug segments: ${trimmed.slice(0, 80)}`);
  }
  return trimmed;
}

/** Validate git branch/ref name to prevent git option injection (--...) and refspec/traversal abuse. */
export function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    UNSAFE_GIT_REF_CHARS.test(trimmed)
  ) {
    throw new Error(`Unsafe git ref blocked: ${trimmed.slice(0, 80)}`);
  }
  return trimmed;
}
