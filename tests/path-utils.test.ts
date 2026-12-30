/**
 * Tests for src/path-utils.ts - path traversal and shell sanitization.
 */
import { describe, it, expect } from 'vitest';
import { assertPathInWorkspace, sanitizeFilepathForShell } from '../src/path-utils.js';

describe('assertPathInWorkspace', () => {
  it('allows path within workspace', () => {
    const ws = '/workspace/proj';
    expect(assertPathInWorkspace(ws, 'src/foo.ts')).toContain('foo.ts');
  });

  it('blocks path traversal', () => {
    expect(() => assertPathInWorkspace('/workspace', '../../../etc/passwd')).toThrow('Path traversal blocked');
  });
});

describe('sanitizeFilepathForShell', () => {
  it('accepts safe paths', () => {
    expect(sanitizeFilepathForShell('src/foo.ts')).toBe('src/foo.ts');
  });

  it('rejects shell metacharacters', () => {
    expect(() => sanitizeFilepathForShell('src/foo; rm -rf /')).toThrow('Invalid filepath');
    expect(() => sanitizeFilepathForShell('src/foo$BAR')).toThrow('Invalid filepath');
  });
});
