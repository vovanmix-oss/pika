/**
 * Unit tests for src/repomap.ts - PageRank AST repo map.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('../src/context.js', () => ({
  extractSignaturesFromContent: vi.fn(),
  extractImportsFromAst: vi.fn().mockResolvedValue(null),
}));

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getRepoMap', () => {
  it('returns message when no keywords provided', async () => {
    const { getRepoMap } = await import('../src/repomap.js');
    expect(await getRepoMap('/tmp', [])).toBe('No keywords provided for RepoMap.');
  });

  it('returns PageRank map with signatures', async () => {
    const wsRoot = join(tmpdir(), 'pika-repomap-' + Date.now());
    mkdirSync(join(wsRoot, 'src'), { recursive: true });
    writeFileSync(join(wsRoot, 'src/foo.ts'), 'export function foo() { return 1; }');
    writeFileSync(join(wsRoot, 'src/bar.ts'), "import { foo } from './foo'; export function bar() { foo(); }");

    const context = await import('../src/context.js');
    vi.mocked(context.extractSignaturesFromContent)
      .mockResolvedValueOnce([{ line: 1, signature: 'export function foo()' }])
      .mockResolvedValueOnce([{ line: 1, signature: 'export function bar()' }]);

    const { getRepoMap } = await import('../src/repomap.js');
    const result = await getRepoMap(wsRoot, ['foo']);

    expect(result).toContain('PageRank');
    expect(result).toContain('**src/');
    expect(result).toContain('export function');

    rmSync(wsRoot, { recursive: true, force: true });
  });

  it('uses path.extname for file extension when extracting signatures', async () => {
    const wsRoot = join(tmpdir(), 'pika-repomap-' + Date.now());
    mkdirSync(join(wsRoot, 'src'), { recursive: true });
    writeFileSync(join(wsRoot, 'src/foo.ts'), 'export function foo() {}');

    const context = await import('../src/context.js');
    vi.mocked(context.extractSignaturesFromContent).mockResolvedValue([{ line: 1, signature: 'export function foo()' }]);

    const { getRepoMap } = await import('../src/repomap.js');
    await getRepoMap(wsRoot, ['foo']);

    expect(context.extractSignaturesFromContent).toHaveBeenCalledWith('export function foo() {}', '.ts');

    rmSync(wsRoot, { recursive: true, force: true });
  });
});
