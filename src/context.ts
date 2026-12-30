import Parser from 'web-tree-sitter';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const parsers = new Map<string, Parser>();
let initAttempted = false;

async function initParser() {
  if (initAttempted || parsers.size > 0) return;
  initAttempted = true;
  await Parser.init();
  const grammars = [
    { ext: '.ts', file: 'tree-sitter-typescript.wasm' },
    { ext: '.tsx', file: 'tree-sitter-tsx.wasm' },
    { ext: '.js', file: 'tree-sitter-javascript.wasm' },
    { ext: '.py', file: 'tree-sitter-python.wasm' },
    { ext: '.rs', file: 'tree-sitter-rust.wasm' }
  ];
  let missingCount = 0;
  for (const { ext, file } of grammars) {
    try {
      const lang = await Parser.Language.load(join(__dirname, '../assets/grammars', file));
      const parser = new Parser();
      parser.setLanguage(lang);
      parsers.set(ext, parser);
    } catch (e) {
      missingCount++;
      console.error(`[pika] CRITICAL: Missing AST grammar for ${ext} (${file}). PageRank will fall back to regex.`);
    }
  }
  if (missingCount > 0 && missingCount === grammars.length && process.env.CI !== 'true') {
    throw new Error('All tree-sitter grammars failed to load. Run postinstall to fetch assets/grammars/*.wasm.');
  }
}

const IMPORT_NODE_TYPES = new Set([
  'import_statement',
  'import_declaration',
  'export_statement',
  'import_from_statement',
  'use_declaration',
]);

function collectImportStrings(node: Parser.SyntaxNode): string[] {
  const specs: string[] = [];
  const visit = (n: Parser.SyntaxNode) => {
    if (n.type === 'string' || n.type === 'string_fragment') {
      const raw = n.text.replace(/^['"`]|['"`]$/g, '').trim();
      if (raw) specs.push(raw);
      return;
    }
    for (let i = 0; i < n.childCount; i++) {
      const c = n.child(i);
      if (c) visit(c);
    }
  };
  visit(node);
  return specs;
}


/**
 * Extract import source strings from code using AST (web-tree-sitter).
 * Returns null when parser is not available for the given extension.
 */
export async function extractImportsFromAst(
  content: string,
  ext: string,
  _fromFile: string,
  _wsPath: string
): Promise<string[] | null> {
  await initParser();
  const parser = parsers.get(ext);
  if (!parser) return null;
  const tree = parser.parse(content);
  const specs: string[] = [];
  try {
    function walk(node: Parser.SyntaxNode) {
      if (IMPORT_NODE_TYPES.has(node.type)) {
        specs.push(...collectImportStrings(node));
      }
      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i);
        if (c) walk(c);
      }
    }
    walk(tree.rootNode);
  } finally {
    tree.delete();
  }
  return specs;
}

/** Extract function/class/method signatures from code using AST. Used by getRepoMap. */
export async function extractSignaturesFromContent(
  content: string,
  ext: string
): Promise<Array<{ line: number; signature: string }>> {
  await initParser();
  const parser = parsers.get(ext);
  if (!parser) return [];
  const results: Array<{ line: number; signature: string }> = [];
  const declTypes = new Set([
    'function_declaration', 'method_definition', 'class_declaration', 'export_statement',
    'function_definition', 'class_definition', 'function_item', 'impl_item'
  ]);
  const tree = parser.parse(content);
  try {
    function walk(node: Parser.SyntaxNode) {
      const type = node.type;
      if (declTypes.has(type) || type.includes('declaration') || type.includes('definition')) {
        const text = node.text;
        const firstLine = text.split('\n')[0]?.trim() ?? '';
        if (firstLine && (firstLine.includes('function') || firstLine.includes('class') || firstLine.includes('def ') || firstLine.includes('async'))) {
          const startRow = node.startPosition.row + 1;
          results.push({ line: startRow, signature: firstLine });
        }
      }
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) walk(child);
      }
    }
    walk(tree.rootNode);
  } finally {
    tree.delete();
  }
  return results;
}
