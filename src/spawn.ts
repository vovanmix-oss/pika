/**
 * Async spawn wrapper with timeout. Avoids event loop starvation from spawnSync.
 */
import { spawn } from 'child_process';
import { buildSafeSubprocessEnv, MAX_SUBPROCESS_OUTPUT_BYTES } from './config.js';

const DEFAULT_TIMEOUT_MS = 120_000; // 2 min for verification commands
const RIPGREP_TIMEOUT_MS = 30_000; // 30s for search

export interface SpawnResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
  readonly timedOut: boolean;
}

export function spawnAsync(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<SpawnResult> {
  const { cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = opts;
  const safeEnv = buildSafeSubprocessEnv(env);
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, [...args], {
      cwd,
      env: safeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const killProcGroup = () => {
      try {
        const pid = proc.pid;
        if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
          process.kill(-pid, 'SIGKILL');
        } else if (typeof pid === 'number' && pid > 0) {
          proc.kill('SIGKILL');
        }
      } catch {
        try {
          if (typeof proc.pid === 'number' && proc.pid > 0) proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    };

    const settle = (result: SpawnResult, killProc = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (killProc) killProcGroup();
      resolve(result);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      killProcGroup();
      reject(new DOMException('Spawn aborted', 'AbortError'));
    };

    const timer = setTimeout(() => {
      settle(
        {
          stdout,
          stderr: stderr || 'Process timed out.',
          status: null,
          timedOut: true,
        },
        true
      );
    }, timeoutMs);

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort);

    proc.stdout?.on('data', (d: Buffer | string) => {
      if (stdout.length < MAX_SUBPROCESS_OUTPUT_BYTES) {
        const chunk = typeof d === 'string' ? d : d.toString();
        const remaining = MAX_SUBPROCESS_OUTPUT_BYTES - stdout.length;
        stdout += chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
      }
    });
    proc.stderr?.on('data', (d: Buffer | string) => {
      if (stderr.length < MAX_SUBPROCESS_OUTPUT_BYTES) {
        const chunk = typeof d === 'string' ? d : d.toString();
        const remaining = MAX_SUBPROCESS_OUTPUT_BYTES - stderr.length;
        stderr += chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
      }
    });
    proc.on('close', (status, sig) => {
      settle({
        stdout,
        stderr,
        status: status ?? (sig ? -1 : 0),
        timedOut: false,
      });
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
  });
}

export const spawnRipgrep = (
  args: readonly string[],
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal }
) => spawnAsync('rg', args, { ...opts, timeoutMs: opts.timeoutMs ?? RIPGREP_TIMEOUT_MS });

export const spawnBash = (
  script: string,
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal }
) => spawnAsync('bash', ['-c', script], opts);
