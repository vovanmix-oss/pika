import { readFileSync, existsSync, lstatSync, statSync, readdirSync, realpathSync } from 'fs';
import { join, extname, dirname, relative, resolve, isAbsolute } from 'path';
import { spawnSync } from 'child_process';
import { extractSignaturesFromContent, extractImportsFromAst } from './context.js';
import { assertPathInWorkspace } from './path-utils.js';
import { assertSafeWorkspaceGitConfig, buildSafeGitEnv, gitSafeArgs } from './workspace.js';

function isBlockedSecretSegment(seg: string): boolean {
  const lower = seg.toLowerCase();
  return (
    lower === '.git' ||
    lower === '.env' ||
    lower.startsWith('.env') ||
    lower === '.npmrc' ||
    lower === '.pypirc' ||
    lower === '.netrc' ||
    lower === '.git-credentials' ||
    lower === '.yarnrc.yml' ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.p12') ||
    lower.endsWith('.pfx') ||
    lower.endsWith('.jks') ||
    lower.endsWith('.keystore') ||
    lower.startsWith('id_rsa') ||
    lower.startsWith('id_ed25519') ||
    lower.startsWith('id_ecdsa') ||
    lower.startsWith('id_dsa')
  );
}

export function resolveSafeRegularWorkspaceFile(wsPath: string, rel: string): string | null {
  const parts = rel.split(/[\/\\]/).filter(Boolean);
  if (parts.length === 0 || parts.some(isBlockedSecretSegment)) {
    return null;
  }
  try {
    const resolvedWs = existsSync(wsPath) ? realpathSync(wsPath) : resolve(wsPath);
    const candidate = assertPathInWorkspace(resolvedWs, rel);
    const relFromWs = relative(resolvedWs, candidate);
    if (!relFromWs || relFromWs.startsWith('..') || isAbsolute(relFromWs)) return null;

    // Reject symlinks anywhere along the relative path inside the workspace
    let cur = resolvedWs;
    for (const seg of relFromWs.split(/[\/\\]/).filter(Boolean)) {
      if (isBlockedSecretSegment(seg)) return null;
      cur = join(cur, seg);
      const stSeg = lstatSync(cur);
      if (stSeg.isSymbolicLink()) return null;
    }

    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return candidate;
  } catch {
    return null;
  }
}

/** Known binary extensions to exclude from text-file traversal. */
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.svg', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z',
  '.pyc', '.pyo', '.class', '.o', '.a', '.lib', '.dylib', '.wasm', '.lockb',
]);

/** Lockfiles and large config files that blow out context. */
const LOCKFILE_PATTERNS = [
  /^package-lock\.json$/i,
  /^pnpm-lock\.yaml$/i,
  /^yarn\.lock$/i,
  /^bun\.lock$/i,
  /^bun\.lockb$/i,
  /\.lock$/i,
];

function isLockfile(rel: string): boolean {
  const base = rel.split('/').pop() ?? rel;
  return LOCKFILE_PATTERNS.some((p) => p.test(base));
}

/** Fallback regex extraction when tree-sitter unavailable. */
function extractSignaturesRegex(content: string): Array<{ line: number; signature: string }> {
  const results: Array<{ line: number; signature: string }> = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      /^\s*(?:export\s+)?(?:async\s+)?function\s+\w+/.test(line) ||
      /^\s*(?:export\s+)?class\s+\w+/.test(line) ||
      /^\s*def\s+\w+/.test(line) ||
      /^\s*class\s+\w+/.test(line)
    ) {
      results.push({ line: i + 1, signature: line.trim() });
    }
  }
  return results;
}

function toSafeWorkspaceRelative(wsPath: string, candidateAbs: string): string | null {
  try {
    const resolvedWs = existsSync(wsPath) ? realpathSync(wsPath) : resolve(wsPath);
    const rel = relative(resolvedWs, resolve(candidateAbs));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    const safeFile = resolveSafeRegularWorkspaceFile(resolvedWs, rel);
    if (!safeFile) return null;
    const safeRel = relative(resolvedWs, safeFile).replace(/\\/g, '/');
    if (!safeRel || safeRel.startsWith('..') || isAbsolute(safeRel)) return null;
    return safeRel;
  } catch {
    return null;
  }
}

/** Resolve relative import to file path relative to wsPath without probing outside wsPath. */
export function resolveImport(fromFile: string, spec: string, wsPath: string): string | null {
  const clean = spec.replace(/^['"]|['"]$/g, '').trim();
  if (!clean) return null;
  const resolvedWs = existsSync(wsPath) ? realpathSync(wsPath) : resolve(wsPath);
  try {
    assertPathInWorkspace(resolvedWs, fromFile);
  } catch {
    return null;
  }
  const fromDir = dirname(resolve(resolvedWs, fromFile));
  let pathSpec: string;
  let baseDir: string;
  if (clean.startsWith('..')) {
    pathSpec = '../' + clean.slice(2).replace(/\./g, '/');
    baseDir = fromDir;
  } else if (clean.startsWith('.')) {
    pathSpec = './' + clean.slice(1).replace(/\./g, '/');
    baseDir = fromDir;
  } else if (clean.startsWith('crate::')) {
    pathSpec = clean.replace(/^crate::/, '').replace(/::/g, '/');
    baseDir = fromDir;
  } else if (clean.startsWith('super::')) {
    pathSpec = '../' + clean.replace(/^super::/, '').replace(/::/g, '/');
    baseDir = fromDir;
  } else if (clean.startsWith('self::')) {
    pathSpec = './' + clean.replace(/^self::/, '').replace(/::/g, '/');
    baseDir = fromDir;
  } else {
    baseDir = resolvedWs;
    pathSpec = clean.replace(/\./g, '/');
  }
  const rawTarget = resolve(baseDir, pathSpec);
  const direct = toSafeWorkspaceRelative(resolvedWs, rawTarget);
  if (direct) return direct;

  const exts = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.cpp', '.c', '.h', '.hpp', '.java', '.kt', '.kts', '.scala', '.rb', '.php'];
  for (const ext of exts) {
    const withExt = toSafeWorkspaceRelative(resolvedWs, rawTarget + ext);
    if (withExt) return withExt;
  }

  return toSafeWorkspaceRelative(resolvedWs, join(rawTarget, '__init__.py'));
}

/** Extract import targets (JS/TS, Python, Rust). Regex fallback when AST unavailable. */
function extractImports(content: string, fromFile: string, wsPath: string): string[] {
  const targets: string[] = [];
  const jsRe = /(?:from|import)\s+['"]([^'"]+)['"]/g;
  let m;
  while ((m = jsRe.exec(content)) !== null) {
    const r = resolveImport(fromFile, m[1], wsPath);
    if (r) targets.push(r);
  }
  const pyFromRe = /from\s+([.\w]+)\s+import/g;
  while ((m = pyFromRe.exec(content)) !== null) {
    const r = resolveImport(fromFile, m[1], wsPath);
    if (r) targets.push(r);
  }
  const pyImportRe = /import\s+([.\w]+)/g;
  while ((m = pyImportRe.exec(content)) !== null) {
    const s = m[1];
    if (s.startsWith('.')) {
      const r = resolveImport(fromFile, s, wsPath);
      if (r) targets.push(r);
    }
  }
  const rustRe = /use\s+([^;]+);/g;
  while ((m = rustRe.exec(content)) !== null) {
    const full = m[1].trim();
    const baseModule = full.includes('{') ? full.split('{')[0]!.trim() : full;
    const r = resolveImport(fromFile, baseModule, wsPath);
    if (r) targets.push(r);
  }
  return targets;
}

async function getImports(content: string, file: string, wsPath: string): Promise<string[]> {
  const ext = extname(file);
  const astSpecs = await extractImportsFromAst(content, ext, file, wsPath);
  if (astSpecs) {
    return astSpecs.map((spec) => resolveImport(file, spec, wsPath)).filter((r): r is string => r != null);
  }
  return extractImports(content, file, wsPath);
}

/** Extract { toFile, names } from named imports. Regex fallback for identifier-level edges. */
function extractImportSpecsWithNames(content: string, fromFile: string, wsPath: string): Array<{ toFile: string; names: string[] }> {
  const results: Array<{ toFile: string; names: string[] }> = [];
  const jsNamedRe = /import\s+{\s*([^}]+)\s*}\s+from\s+['"]([^'"]+)['"]/g;
  let m;
  while ((m = jsNamedRe.exec(content)) !== null) {
    const toFile = resolveImport(fromFile, m[2], wsPath);
    if (toFile) {
      const names = m[1].split(',').map((s) => s.replace(/\s+as\s+\w+$/, '').trim()).filter(Boolean);
      results.push({ toFile, names });
    }
  }
  const pyFromRe = /from\s+([.\w]+)\s+import\s+([^\n]+)/g;
  while ((m = pyFromRe.exec(content)) !== null) {
    const toFile = resolveImport(fromFile, m[1], wsPath);
    if (toFile) {
      const names = m[2].split(',').map((s) => s.split(' as ')[0].trim()).filter(Boolean);
      results.push({ toFile, names });
    }
  }
  return results;
}

/** Pre-compute incoming edges for O(V+E) PageRank (avoids O(V*E) filter per iteration). */
function buildIncomingEdges(edges: Map<string, string[]>): Map<string, string[]> {
  const incoming = new Map<string, string[]>();
  for (const [src, targets] of edges) {
    for (const t of targets) {
      const arr = incoming.get(t) ?? [];
      if (!arr.includes(src)) arr.push(src);
      incoming.set(t, arr);
    }
  }
  return incoming;
}

/** Run Personalized PageRank: teleport to keyword-matched files (personalization vector). O(V+E) per iteration. */
function runPageRank(
  nodes: string[],
  edges: Map<string, string[]>,
  initialWeights: Map<string, number>
): Map<string, number> {
  const incomingEdges = buildIncomingEdges(edges);
  const totalWeight = nodes.reduce((s, n) => s + (initialWeights.get(n) ?? 1), 0);
  const personalization = new Map<string, number>();
  for (const n of nodes) {
    personalization.set(n, (initialWeights.get(n) ?? 1) / totalWeight);
  }
  const scores = new Map<string, number>();
  const d = 0.85;
  for (const n of nodes) {
    scores.set(n, 1);
  }
  for (let iter = 0; iter < 20; iter++) {
    const next = new Map<string, number>();
    for (const n of nodes) {
      let sum = 0;
      const incoming = incomingEdges.get(n) ?? [];
      for (const src of incoming) {
        const outDeg = edges.get(src)?.length ?? 1;
        sum += (scores.get(src) ?? 0) / outDeg;
      }
      next.set(n, (1 - d) * (personalization.get(n) ?? 0) + d * sum);
    }
    for (const [k, v] of next) scores.set(k, v);
  }
  return scores;
}

export interface RepoMapIdNode {
  readonly file: string;
  readonly sig: string;
}

export interface RepoMapGraph {
  files: string[];
  edges: Map<string, string[]>;
  /** Identifier-level: file -> [definition signatures] */
  idDefs: Map<string, string[]>;
  /** Identifier-level: opaque nodeKey -> [opaque nodeKeys] references */
  idEdges: Map<string, string[]>;
  /** Safe lookup from opaque nodeKey -> { file, sig } (never parsed via string splitting) */
  idNodeMeta?: Map<string, RepoMapIdNode>;
}

function makeRepoMapNodeKey(file: string, sig: string): string {
  return `${file.length}:${file}\0${sig}`;
}

/** Extract definition name from signature for matching (e.g. "function foo" -> "foo"). */
function sigToName(sig: string): string {
  const m = sig.match(/(?:function|class|def|async)\s+(\w+)/);
  return m ? m[1]! : sig.split(/\s+/).pop() ?? '';
}

/** Get text files from workspace: git ls-files (respects .gitignore) + filter binaries. Falls back to dir walk when not a git repo. Optionally limit to dirs of changed paths. */
function getTextFiles(wsPath: string, limitToDirs?: string[]): string[] {
  assertSafeWorkspaceGitConfig(wsPath);
  const safeEnv = buildSafeGitEnv();
  const tracked = spawnSync('git', gitSafeArgs(['ls-files']), { cwd: wsPath, encoding: 'utf8', env: safeEnv });
  const untracked = spawnSync('git', gitSafeArgs(['ls-files', '--others', '--exclude-standard']), { cwd: wsPath, encoding: 'utf8', env: safeEnv });
  let allPaths: string[] = [];
  if (tracked.status === 0 || untracked.status === 0) {
    allPaths = [
      ...(tracked.status === 0 ? tracked.stdout.split('\n').filter(Boolean) : []),
      ...(untracked.status === 0 ? untracked.stdout.split('\n').filter(Boolean) : []),
    ];
  }

  if (allPaths.length === 0) {
    allPaths = walkForTextFiles(wsPath);
  }

  const limitDirs = limitToDirs?.length ? limitToDirs.filter(Boolean) : null;

  const files: string[] = [];
  for (const rel of allPaths) {
    if (isLockfile(rel)) continue;
    if (limitDirs?.length) {
      const dir = rel.includes('/') ? rel.split('/').slice(0, -1).join('/') : '';
      const inScope = limitDirs.some(
        (d) => dir === d || dir.startsWith(d + '/') || d.startsWith(dir + '/')
      );
      if (!inScope) continue;
    }
    const ext = extname(rel);
    if (BINARY_EXT.has(ext)) continue;
    const fullPath = resolveSafeRegularWorkspaceFile(wsPath, rel);
    if (!fullPath) continue;
    try {
      const st = statSync(fullPath);
      if (st.size > 1_048_576) continue;
    } catch {
      continue;
    }
    files.push(rel.replace(/\\/g, '/'));
  }
  return files;
}

/** Fallback: walk directory for text files when git ls-files returns nothing (e.g. not a git repo). */
function walkForTextFiles(wsPath: string): string[] {
  const results: string[] = [];
  function walk(dir: string, prefix: string) {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory() && !['node_modules', '.git', 'dist'].includes(e.name)) {
        walk(full, rel);
      } else if (e.isFile()) {
        const ext = extname(e.name);
        if (BINARY_EXT.has(ext)) continue;
        if (isLockfile(rel)) continue;
        try {
          if (statSync(full).size > 1_048_576) continue;
        } catch {
          continue;
        }
        results.push(rel.replace(/\\/g, '/'));
      }
    }
  }
  walk(wsPath, '');
  return results;
}

/** Build the import graph and identifier-level caller/callee graph (Phase 1). */
export async function buildRepoMapGraph(wsPath: string, changedFilePaths?: string[]): Promise<RepoMapGraph> {
  const limitToDirs =
    changedFilePaths?.length
      ? [...new Set(changedFilePaths.map((f) => (f.includes('/') ? f.split('/').slice(0, -1).join('/') : '')).filter(Boolean))]
      : undefined;
  const files = getTextFiles(wsPath, limitToDirs);

  const edges = new Map<string, string[]>();
  const idDefs = new Map<string, string[]>();
  const idEdges = new Map<string, string[]>();
  const idNodeMeta = new Map<string, RepoMapIdNode>();

  for (let i = 0; i < files.length; i++) {
    if (i > 0 && i % 50 === 0) await new Promise<void>((r) => setImmediate(r));
    const file = files[i];
    const fullPath = resolveSafeRegularWorkspaceFile(wsPath, file);
    if (!fullPath) continue;
    const content = readFileSync(fullPath, 'utf8');
    const ext = extname(file);
    let sigs = await extractSignaturesFromContent(content, ext);
    if (!sigs || sigs.length === 0) sigs = extractSignaturesRegex(content);
    const defSigs = sigs.map((s) => s.signature);
    idDefs.set(file, defSigs);
    for (const sig of defSigs) {
      idNodeMeta.set(makeRepoMapNodeKey(file, sig), { file, sig });
    }

    const imports = await getImports(content, file, wsPath);
    for (const imp of imports) {
      if (files.includes(imp)) {
        const out = edges.get(file) ?? [];
        if (!out.includes(imp)) out.push(imp);
        edges.set(file, out);
      }
    }
  }

  for (let i = 0; i < files.length; i++) {
    if (i > 0 && i % 50 === 0) await new Promise<void>((r) => setImmediate(r));
    const file = files[i];
    const fullPath = resolveSafeRegularWorkspaceFile(wsPath, file);
    if (!fullPath) continue;
    const content = readFileSync(fullPath, 'utf8');
    const defs = idDefs.get(file) ?? [];
    const importSpecs = extractImportSpecsWithNames(content, file, wsPath);
    for (const { toFile, names } of importSpecs) {
      if (!files.includes(toFile)) continue;
      const toDefs = idDefs.get(toFile) ?? [];
      const toIds = toDefs.filter((d) => names.some((n) => sigToName(d) === n || sigToName(d).toLowerCase() === n.toLowerCase()));
      for (const fromSig of defs) {
        const fromId = makeRepoMapNodeKey(file, fromSig);
        for (const toSig of toIds) {
          const toId = makeRepoMapNodeKey(toFile, toSig);
          const out = idEdges.get(fromId) ?? [];
          if (!out.includes(toId)) out.push(toId);
          idEdges.set(fromId, out);
        }
      }
    }
  }
  return { files, edges, idDefs, idEdges, idNodeMeta };
}

/**
 * AST-backed PageRank repo map. Uses identifier-level caller/callee graph when available.
 */
export async function getRepoMap(
  wsPath: string,
  keywords: string[],
  prebuilt?: RepoMapGraph
): Promise<string> {
  if (!keywords || keywords.length === 0) return 'No keywords provided for RepoMap.';

  let files: string[];
  let edges: Map<string, string[]>;
  let idDefs: Map<string, string[]>;
  let idEdges: Map<string, string[]>;
  let idNodeMeta: Map<string, RepoMapIdNode>;
  if (prebuilt) {
    files = prebuilt.files;
    edges = prebuilt.edges;
    idDefs = prebuilt.idDefs;
    idEdges = prebuilt.idEdges;
    idNodeMeta = new Map<string, RepoMapIdNode>(prebuilt.idNodeMeta);
  } else {
    const graph = await buildRepoMapGraph(wsPath);
    files = graph.files;
    edges = graph.edges;
    idDefs = graph.idDefs;
    idEdges = graph.idEdges;
    idNodeMeta = new Map<string, RepoMapIdNode>(graph.idNodeMeta);
  }

  if (files.length === 0) return 'No source files found in workspace.';

  const keywordLower = keywords.map((k) => String(k).toLowerCase());

  const idNodes: string[] = [];
  for (const [file, defs] of idDefs) {
    for (const sig of defs) {
      const nodeKey = makeRepoMapNodeKey(file, sig);
      if (!idNodeMeta.has(nodeKey)) {
        idNodeMeta.set(nodeKey, { file, sig });
      }
      idNodes.push(nodeKey);
    }
  }

  const fileCache = new Map<string, { raw: string; lower: string } | null>();
  const getCachedFile = (relFile: string): { raw: string; lower: string } | null => {
    if (fileCache.has(relFile)) return fileCache.get(relFile)!;
    const fullPath = resolveSafeRegularWorkspaceFile(wsPath, relFile);
    if (!fullPath) {
      fileCache.set(relFile, null);
      return null;
    }
    try {
      const raw = readFileSync(fullPath, 'utf8');
      const entry = { raw, lower: raw.toLowerCase() };
      fileCache.set(relFile, entry);
      return entry;
    } catch {
      fileCache.set(relFile, null);
      return null;
    }
  };

  const idKeywordMatch = new Set<string>();
  for (const id of idNodes) {
    const meta = idNodeMeta.get(id);
    if (!meta) continue;
    const entry = getCachedFile(meta.file);
    if (!entry) continue;
    if (
      keywordLower.some((kw) => entry.lower.includes(kw)) ||
      keywordLower.some((kw) => meta.sig.toLowerCase().includes(kw))
    ) {
      idKeywordMatch.add(id);
    }
  }

  const keywordFiles = new Set<string>();
  for (const file of files) {
    const entry = getCachedFile(file);
    if (!entry) continue;
    if (keywordLower.some((kw) => entry.lower.includes(kw))) {
      keywordFiles.add(file);
    }
  }

  const initialWeights = new Map<string, number>();
  for (const id of idNodes) {
    initialWeights.set(id, idKeywordMatch.has(id) ? 10 : 1);
  }

  const idScores = idNodes.length > 0 && idEdges.size > 0
    ? runPageRank(idNodes, idEdges, initialWeights)
    : new Map<string, number>();

  const fileScores = new Map<string, number>();
  for (const file of files) {
    const defs = idDefs.get(file) ?? [];
    const idSum = defs.reduce((s, sig) => s + (idScores.get(makeRepoMapNodeKey(file, sig)) ?? 0), 0);
    const baseline = keywordFiles.has(file) ? 10 : 1;
    fileScores.set(file, idSum > 0 ? idSum : baseline);
  }

  if (idScores.size === 0) {
    const fileInitialWeights = new Map<string, number>();
    for (const f of files) {
      fileInitialWeights.set(f, keywordFiles.has(f) ? 10 : 1);
    }
    const fileRanked = runPageRank(files, edges, fileInitialWeights);
    for (const [k, v] of fileRanked) fileScores.set(k, v);
  }

  const ranked = [...files].sort((a, b) => (fileScores.get(b) ?? 0) - (fileScores.get(a) ?? 0)).slice(0, 50);

  let mapOutput = '### PageRank Repository Map (Top Signatures)\n\n';
  for (const file of ranked) {
    const entry = getCachedFile(file);
    if (!entry) continue;
    const content = entry.raw;
    const ext = extname(file);
    let sigs = await extractSignaturesFromContent(content, ext);
    if (!sigs || sigs.length === 0) sigs = extractSignaturesRegex(content);
    if (sigs.length > 0) {
      mapOutput += `**${file}**:\n${sigs.map((s) => `${s.line}: ${s.signature}`).join('\n')}\n\n`;
    }
  }

  return mapOutput || 'No signatures extracted from top-ranked files.';
}
