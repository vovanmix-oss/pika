import { existsSync, lstatSync } from 'fs';
import { readFile } from 'fs/promises';
import { spawn, spawnSync } from 'child_process';
import { z } from 'zod';
import { buildSafeSubprocessEnv, MAX_SUBPROCESS_OUTPUT_BYTES, REPL_TIMEOUT_MS } from './config.js';
import { assertPathInWorkspace, assertSafeGitRef } from './path-utils.js';
import { buildClaudeSeatbeltProfile } from './seatbelt.js';
import { assertSafeWorkspaceGitConfig, buildSafeGitEnv, gitSafeArgs } from './workspace.js';

export const PikaYmlSchema = z.object({
  setup: z.object({
    commands: z.array(z.string()),
  }),
  verify: z.object({
    test_cmd: z.string().min(1),
    lint_cmd: z.string().min(1),
    test_file_cmd: z.string().optional(),
    lint_file_cmd: z.string().optional(),
  }),
});

export type PikaYml = z.infer<typeof PikaYmlSchema>;

export function parsePikaYmlRaw(raw: string): PikaYml | null {
  const uncommented =
    raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n') + '\n';

  const setupEmptyMatch = /^[ \t]*setup:[ \t]*\n[ \t]*commands:[ \t]*\[\s*\][ \t]*$/m.test(uncommented);
  const setupMatch = uncommented.match(/^[ \t]*setup:[ \t]*\n[ \t]*commands:[ \t]*\n((?:[ \t]*-[ \t]*.*\n)+)/m);
  const testMatch = uncommented.match(/^[ \t]*test_cmd:[ \t]*(.+)$/m);
  const lintMatch = uncommented.match(/^[ \t]*lint_cmd:[ \t]*(.+)$/m);
  const testFileMatch = uncommented.match(/^[ \t]*test_file_cmd:[ \t]*(.+)$/m);
  const lintFileMatch = uncommented.match(/^[ \t]*lint_file_cmd:[ \t]*(.+)$/m);

  if ((!setupMatch && !setupEmptyMatch) || !testMatch || !lintMatch) return null;

  const commands = setupEmptyMatch
    ? []
    : (setupMatch?.[1] ?? '')
        .split('\n')
        .map((l) => l.replace(/^\s*-\s*/, '').trim())
        .filter((l) => Boolean(l) && !l.startsWith('#'));

  const candidate = {
    setup: {
      commands,
    },
    verify: {
      test_cmd: testMatch[1].trim(),
      lint_cmd: lintMatch[1].trim(),
      ...(testFileMatch?.[1]?.trim() ? { test_file_cmd: testFileMatch[1].trim() } : {}),
      ...(lintFileMatch?.[1]?.trim() ? { lint_file_cmd: lintFileMatch[1].trim() } : {}),
    },
  };

  const validated = PikaYmlSchema.safeParse(candidate);
  return validated.success ? validated.data : null;
}

function resolveOriginDefaultRef(wsPath: string): string | null {
  assertSafeWorkspaceGitConfig(wsPath);
  const safeEnv = buildSafeGitEnv();
  const symRef = spawnSync(
    'git',
    gitSafeArgs(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
    { cwd: wsPath, encoding: 'utf8', env: safeEnv }
  );
  if (symRef.status === 0 && symRef.stdout.trim()) {
    const candidate = symRef.stdout.trim();
    try {
      return assertSafeGitRef(candidate);
    } catch {
      /* fall through */
    }
  }
  for (const fallback of ['origin/main', 'origin/master']) {
    const verify = spawnSync(
      'git',
      gitSafeArgs(['rev-parse', '--verify', '--quiet', `refs/remotes/${fallback}`]),
      { cwd: wsPath, encoding: 'utf8', env: safeEnv }
    );
    if (verify.status === 0) return fallback;
  }
  return null;
}

export async function getReplConfig(
  wsPath: string,
  _signal?: AbortSignal,
  baseBranch?: string | null
): Promise<PikaYml> {
  assertSafeWorkspaceGitConfig(wsPath);
  const safeEnv = buildSafeGitEnv();
  const targetOriginRef = baseBranch && baseBranch.trim()
    ? `origin/${assertSafeGitRef(baseBranch)}`
    : resolveOriginDefaultRef(wsPath);

  if (targetOriginRef) {
    const res = spawnSync('git', gitSafeArgs(['show', `${targetOriginRef}:.pika.yml`]), {
      cwd: wsPath,
      encoding: 'utf8',
      env: safeEnv,
    });
    if (res.status === 0 && res.stdout) {
      const parsed = parsePikaYmlRaw(res.stdout);
      if (parsed) return parsed;
      throw new Error(`Invalid .pika.yml schema on ${targetOriginRef}.`);
    }
    throw new Error(`.pika.yml not found on ${targetOriginRef}. Refusing untrusted working-tree fallback.`);
  }

  const ymlPath = assertPathInWorkspace(wsPath, '.pika.yml');
  const st = lstatSync(ymlPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('Blocked unsafe .pika.yml: must be a regular file, not a symlink.');
    }
    const raw = await readFile(ymlPath, 'utf8');
    const parsed = parsePikaYmlRaw(raw);
    if (parsed) return parsed;
  }

  throw new Error(
    '.pika.yml is required. Create a .pika.yml file in the repository root with setup.commands, test_cmd, and lint_cmd. LLM hallucination of config is disabled for security.'
  );
}

export async function runStallMonitor(
  cmd: string,
  wsPath: string,
  timeoutSecs: number,
  signal?: AbortSignal,
  wallClockTimeoutMs: number = REPL_TIMEOUT_MS
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (wallTimer !== undefined) clearTimeout(wallTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const useSeatbelt =
      process.platform === 'darwin' &&
      existsSync('/usr/bin/sandbox-exec') &&
      process.env.PIKA_DISABLE_SANDBOX_EXEC !== '1';
    const seatbeltProfile = useSeatbelt ? buildClaudeSeatbeltProfile(wsPath) : undefined;
    const script = `yes | ${cmd}`;
    const spawnCmd = useSeatbelt ? '/usr/bin/sandbox-exec' : 'bash';
    const spawnArgs = useSeatbelt ? ['-p', seatbeltProfile!, 'bash', '-c', script] : ['-c', script];
    const proc = spawn(spawnCmd, spawnArgs, {
      cwd: wsPath,
      env: buildSafeSubprocessEnv({
        CI: 'true',
        DEBIAN_FRONTEND: 'noninteractive',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    let output = '';

    const killProcessGroup = () => {
      try {
        const pid = proc.pid;
        if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
          process.kill(-pid, 'SIGKILL');
        } else if (typeof pid === 'number' && pid > 0) {
          proc.kill('SIGKILL');
        }
      } catch (killErr) {
        if ((killErr as NodeJS.ErrnoException).code !== 'ESRCH') {
          console.warn('[pika] killProcessGroup:', killErr);
        }
        try {
          proc.kill('SIGKILL');
        } catch {
          /* ESRCH or similar: process already gone */
        }
      }
    };

    const onAbort = () => {
      killProcessGroup();
      settle(() => reject(new DOMException('REPL command aborted', 'AbortError')));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    wallTimer = setTimeout(() => {
      killProcessGroup();
      settle(() =>
        reject(new Error(`REPL Timeout: Command exceeded wall-clock limit (${wallClockTimeoutMs}ms)`))
      );
    }, wallClockTimeoutMs);

    const resetTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        killProcessGroup();
        settle(() => reject(new Error(`REPL Timeout: Command stalled for ${timeoutSecs}s`)));
      }, timeoutSecs * 1000);
    };
    resetTimer();

    const onData = (chunk: Buffer) => {
      if (output.length < MAX_SUBPROCESS_OUTPUT_BYTES) {
        const str = chunk.toString();
        const remaining = MAX_SUBPROCESS_OUTPUT_BYTES - output.length;
        output += str.length <= remaining ? str : str.slice(0, remaining);
      }
      resetTimer();
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('error', (err) => {
      settle(() => reject(err));
    });
    proc.on('close', (code) => {
      settle(() => {
        if (code !== 0) reject(new Error(`Command failed: ${output}`));
        else resolve(output);
      });
    });
  });
}
