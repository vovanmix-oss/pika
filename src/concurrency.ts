/**
 * In-memory concurrency handler for webhook processing.
 * Enforces a strict Global Concurrency Limit (MAX_BOTS) to prevent OOM.
 * Allows parallel processing across DIFFERENT issues/PRs within limit,
 * but locks sequentially on the SAME issue/PR to prevent Git index corruption.
 * When a new task arrives for an active lockKey, the running task is aborted
 * so the fresh task can start immediately.
 * Stateless: no external persistence, wakes only on webhooks.
 */
import { PIKA_MAX_CONCURRENCY } from './config.js';

type Task = (signal: AbortSignal) => void | Promise<void>;

const MAX_BOTS = Number.isNaN(PIKA_MAX_CONCURRENCY) || PIKA_MAX_CONCURRENCY < 1 ? 1 : PIKA_MAX_CONCURRENCY;
let globalActiveTasks = 0;
const activeLocks = new Set<string>();
const pendingTasks = new Map<string, Task[]>();
const activeControllers = new Map<string, AbortController>();

export function enqueue(lockKey: string, task: Task): void {
  if (activeLocks.has(lockKey)) {
    const controller = activeControllers.get(lockKey);
    if (controller) controller.abort();
  }
  if (!pendingTasks.has(lockKey)) pendingTasks.set(lockKey, []);
  pendingTasks.get(lockKey)!.length = 0;
  pendingTasks.get(lockKey)!.push(task);
  processNext();
}

function processNext(): void {
  if (globalActiveTasks >= MAX_BOTS) return;

  let targetKey: string | null = null;
  for (const [key, q] of pendingTasks.entries()) {
    if (q.length > 0 && !activeLocks.has(key)) {
      targetKey = key;
      break;
    }
  }

  if (!targetKey) return;

  activeLocks.add(targetKey);
  const controller = new AbortController();
  activeControllers.set(targetKey, controller);
  const task = pendingTasks.get(targetKey)!.shift()!;
  const lockToRelease = targetKey;

  if (pendingTasks.get(lockToRelease)?.length === 0) {
    pendingTasks.delete(lockToRelease);
  }

  globalActiveTasks++;

  Promise.resolve()
    .then(() => task(controller.signal))
    .catch((err: unknown) =>
      console.error('[pika] Task error:', err instanceof Error ? err.message : String(err))
    )
    .finally(() => {
      activeLocks.delete(lockToRelease);
      activeControllers.delete(lockToRelease);
      globalActiveTasks--;
      processNext();
    });

  processNext();
}
