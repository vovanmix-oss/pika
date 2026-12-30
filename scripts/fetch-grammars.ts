#!/usr/bin/env bun
import { createHash } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Skip grammar fetching in CI environments to avoid unnecessary network work
// and potential flakiness/cost when running in GitHub Actions.
if (process.env.CI === 'true') {
  console.log('CI detected; skipping grammar fetch.');
  process.exit(0);
}
const GRAMMAR_DIR = join(__dirname, '../assets/grammars');
const GRAMMARS = [
  {
    name: 'tree-sitter-typescript.wasm',
    url: 'https://cdn.jsdelivr.net/npm/tree-sitter-wasms@0.1.13/out/tree-sitter-typescript.wasm',
    sha256: '8515404dceed38e1ed86aa34b09fcf3379fff1b4ff9dd3967bcd6d1eb5ac3d8f',
  },
  {
    name: 'tree-sitter-tsx.wasm',
    url: 'https://cdn.jsdelivr.net/npm/tree-sitter-wasms@0.1.13/out/tree-sitter-tsx.wasm',
    sha256: '6aa3b2c70e76f5d48eafef1093e9c4de383e13f2fdde2f4e9b98a378f6a8f1b6',
  },
  {
    name: 'tree-sitter-javascript.wasm',
    url: 'https://cdn.jsdelivr.net/npm/tree-sitter-wasms@0.1.13/out/tree-sitter-javascript.wasm',
    sha256: '63812b9e275d26851264734868d27a1656bd44a2ef6eb3e85e6b03728c595ab5',
  },
  {
    name: 'tree-sitter-python.wasm',
    url: 'https://cdn.jsdelivr.net/npm/tree-sitter-wasms@0.1.13/out/tree-sitter-python.wasm',
    sha256: '9056d0fb0c337810d019fae350e8167786119da98f0f282aceae7ab89ee8253b',
  },
  {
    name: 'tree-sitter-rust.wasm',
    url: 'https://cdn.jsdelivr.net/npm/tree-sitter-wasms@0.1.13/out/tree-sitter-rust.wasm',
    sha256: '4409921a70d0aa5bec7d1d7ce809a557a8ee1cf6ace901e3ac6a76e62cfea903',
  },
];

await mkdir(GRAMMAR_DIR, { recursive: true });
for (const { name, url, sha256 } of GRAMMARS) {
  console.log(`Fetching ${name}...`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${name}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== sha256) {
    throw new Error(`SHA-256 mismatch for ${name}: expected ${sha256}, got ${actual}`);
  }
  await writeFile(join(GRAMMAR_DIR, name), buf);
}
console.log('Grammars fetched and SHA-256 verified successfully.');
