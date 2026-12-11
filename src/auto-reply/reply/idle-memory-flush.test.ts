import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  abortIdleMemoryFlush,
  cancelIdleMemoryFlush,
  resetIdleMemoryFlushCooldownForTests,
  scheduleIdleMemoryFlush,
} from "./idle-memory-flush.js";

beforeEach(() => {
  vi.useFakeTimers();
  resetIdleMemoryFlushCooldownForTests();
});
afterEach(async () => {
  for (const key of ["a", "b", "c", "iso"]) {
    abortIdleMemoryFlush(key);
    await cancelIdleMemoryFlush(key);
  }
  resetIdleMemoryFlushCooldownForTests();
  vi.useRealTimers();
});

describe("idle memory maintenance", () => {
  it("does not block scheduling and cancels a pending flush on a new user turn", async () => {
    const run = vi.fn();
    scheduleIdleMemoryFlush({ key: "a", ready: () => true, run, onError: vi.fn() });
    expect(run).not.toHaveBeenCalled();
    await cancelIdleMemoryFlush("a");
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).not.toHaveBeenCalled();
  });

  it("waits until the foreground and background summary are idle, and deduplicates", async () => {
    let ready = false;
    const run = vi.fn().mockResolvedValue(undefined);
    const job = { key: "a", ready: () => ready, run, onError: vi.fn() };
    scheduleIdleMemoryFlush(job);
    scheduleIdleMemoryFlush(job);
    await vi.advanceTimersByTimeAsync(4000);
    expect(run).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("aborts a running flush and settles it before admitting the next user turn", async () => {
    let signal!: AbortSignal;
    scheduleIdleMemoryFlush({
      key: "a",
      ready: () => true,
      onError: vi.fn(),
      run: (s) => {
        signal = s;
        return new Promise((resolve) =>
          s.addEventListener("abort", () => resolve(undefined), { once: true }),
        );
      },
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(signal.aborted).toBe(false);
    await expect(cancelIdleMemoryFlush("a")).resolves.toBe(true);
    expect(signal.aborted).toBe(true);
  });

  it("bounds maintenance duration and global concurrency", async () => {
    const signals: AbortSignal[] = [];
    const run = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }),
      );
    });
    for (const key of ["a", "b", "c"]) {
      scheduleIdleMemoryFlush({
        key,
        timeoutMs: 30_000,
        ready: () => true,
        run,
        onError: vi.fn(),
      });
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30000);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("allows an already-running isolated snapshot flush to finish when a new user turn arrives", async () => {
    let signal!: AbortSignal;
    let resolveTask!: () => void;
    scheduleIdleMemoryFlush({
      key: "iso",
      isolated: true,
      timeoutMs: 120_000,
      ready: () => true,
      onError: vi.fn(),
      run: (s) => {
        signal = s;
        return new Promise<void>((resolve) => {
          resolveTask = resolve;
          s.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });
    // Still pending before poll fires -> new user turn cancels it cleanly.
    await expect(cancelIdleMemoryFlush("iso")).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(signal).toBeUndefined();

    // Once running on an isolated snapshot, a new user turn does NOT abort it.
    scheduleIdleMemoryFlush({
      key: "iso",
      isolated: true,
      timeoutMs: 120_000,
      ready: () => true,
      onError: vi.fn(),
      run: (s) => {
        signal = s;
        return new Promise<void>((resolve) => {
          resolveTask = resolve;
          s.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(signal.aborted).toBe(false);
    await expect(cancelIdleMemoryFlush("iso")).resolves.toBe(false);
    expect(signal.aborted).toBe(false);
    // Still survives past 30s because default/configured timeout is 120s.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(signal.aborted).toBe(false);
    // Explicit abort still stops it immediately.
    expect(abortIdleMemoryFlush("iso")).toBe(true);
    expect(signal.aborted).toBe(true);
    resolveTask();
  });

  it("cools down a session after timeout/failure without penalizing user cancellation", async () => {
    const runTimeout = vi.fn((signal: AbortSignal) => {
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }),
      );
    });
    scheduleIdleMemoryFlush({
      key: "a",
      timeoutMs: 30_000,
      ready: () => true,
      run: runTimeout,
      onError: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(runTimeout).toHaveBeenCalledTimes(1);
    // Hit 30s deadline -> triggers 10-minute cooldown for session "a".
    await vi.advanceTimersByTimeAsync(30000);

    // Rescheduling immediately during cooldown is skipped.
    const retryRun = vi.fn().mockResolvedValue(undefined);
    scheduleIdleMemoryFlush({ key: "a", ready: () => true, run: retryRun, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(5000);
    expect(retryRun).not.toHaveBeenCalled();

    // After 10 minutes, session "a" is eligible again.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    scheduleIdleMemoryFlush({ key: "a", ready: () => true, run: retryRun, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(2000);
    expect(retryRun).toHaveBeenCalledTimes(1);

    // User cancellation (new user turn) must NOT trigger failure cooldown.
    scheduleIdleMemoryFlush({ key: "b", ready: () => true, run: runTimeout, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(2000);
    await cancelIdleMemoryFlush("b");
    const afterCancel = vi.fn().mockResolvedValue(undefined);
    scheduleIdleMemoryFlush({ key: "b", ready: () => true, run: afterCancel, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(2000);
    expect(afterCancel).toHaveBeenCalledTimes(1);
  });
});
