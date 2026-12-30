/**
 * Tests for src/concurrency.ts - concurrency handler by workspace key.
 * Intent: enqueue runs tasks; same lockKey runs sequentially (later aborts earlier);
 * different lockKeys can run in parallel up to MAX_BOTS (30).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { enqueue } from '../src/concurrency.js';

describe('queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs a single task to completion', async () => {
    const fn = vi.fn<(signal: AbortSignal) => Promise<void>>().mockResolvedValue(undefined);
    enqueue('key1', fn as (signal: AbortSignal) => void | Promise<void>);
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(expect.any(AbortSignal));
  });

  it('passes AbortSignal to task', async () => {
    let capturedSignal: AbortSignal | undefined;
    enqueue('k', (signal) => {
      capturedSignal = signal;
    });
    await vi.runAllTimersAsync();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
  });

  it('runs two tasks with different lockKeys in parallel', async () => {
    const order: string[] = [];
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    enqueue('keyA', async () => {
      order.push('A-start');
      await delay(50);
      order.push('A-end');
    });
    enqueue('keyB', async () => {
      order.push('B-start');
      await delay(50);
      order.push('B-end');
    });
    await vi.runAllTimersAsync();
    expect(order).toContain('A-start');
    expect(order).toContain('B-start');
    expect(order).toContain('A-end');
    expect(order).toContain('B-end');
    const aStartIdx = order.indexOf('A-start');
    const bStartIdx = order.indexOf('B-start');
    expect(Math.abs(aStartIdx - bStartIdx)).toBeLessThanOrEqual(1);
  });

  it('aborts running task when new task enqueued for same lockKey', async () => {
    const firstTaskRunning = new Promise<void>((resolve) => {
      enqueue('same', async (signal) => {
        resolve();
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          });
          setTimeout(() => {}, 10000);
        });
      });
    });
    await firstTaskRunning;
    const secondTask = vi.fn<(signal: AbortSignal) => void>();
    enqueue('same', secondTask as (signal: AbortSignal) => void | Promise<void>);
    await vi.runAllTimersAsync();
    expect(secondTask).toHaveBeenCalledTimes(1);
    const sig = secondTask.mock.calls[0]?.[0] as AbortSignal | undefined;
    expect(sig?.aborted).toBe(false);
  });

  it('clears superseded pending tasks so only latest webhook runs', async () => {
    const firstBlocking = new Promise<void>((resolve) => {
      enqueue('superseded', async (signal) => {
        resolve();
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          });
          setTimeout(() => {}, 10000);
        });
      });
    });
    await firstBlocking;
    const second = vi.fn<(signal: AbortSignal) => void>();
    const third = vi.fn<(signal: AbortSignal) => void>();
    enqueue('superseded', second as (signal: AbortSignal) => void | Promise<void>);
    enqueue('superseded', third as (signal: AbortSignal) => void | Promise<void>);
    await vi.runAllTimersAsync();
    expect(second).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledTimes(1);
  });

  it('runs same-key tasks sequentially when no overlap', async () => {
    const order: string[] = [];
    enqueue('seq', async () => {
      order.push('1');
    });
    await vi.runAllTimersAsync();
    enqueue('seq', async () => {
      order.push('2');
    });
    await vi.runAllTimersAsync();
    expect(order).toEqual(['1', '2']);
  });
});
