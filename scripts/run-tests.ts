#!/usr/bin/env bun
/**
 * Cross-platform test runner with hard timeout.
 * 3 minutes in CI, 1 minute locally. Kills entire process tree on expiry.
 */
import { spawn } from 'child_process';

const TIMEOUT_MS = (process.env.CI ? 3 : 1) * 60 * 1000;

const bun = process.execPath || 'bun';
const child = spawn(bun, ['run', 'vitest', 'run'], {
  stdio: 'inherit',
  detached: true,
});

const timer = setTimeout(() => {
  console.error(`\n[FATAL] Test suite exceeded ${TIMEOUT_MS}ms hardcore timeout. Terminating.`);
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
  process.exit(1);
}, TIMEOUT_MS);

child.on('close', (code) => {
  clearTimeout(timer);
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  console.error('\n[FATAL] Failed to spawn test runner:', err);
  clearTimeout(timer);
  process.exit(1);
});
