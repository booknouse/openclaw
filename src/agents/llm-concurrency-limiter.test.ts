import { describe, expect, it, vi, afterEach } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { OpenClawSchema } from "../config/zod-schema.js";
import {
  LlmConcurrencyLimiter,
  extractTenantUserFromSessionKey,
  resolveLlmConcurrencyPriority,
  resolveLlmConcurrencyUserKey,
  wrapStreamFnWithLlmConcurrency,
} from "./llm-concurrency-limiter.js";
import { normalizeProviders } from "./models-config.providers.js";
import { wrapStreamFnWithIdleTimeout } from "./pi-embedded-runner/run/run-timeout-controller.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProviderCfg(limits: {
  maxConcurrent?: number;
  maxConcurrentPerUser?: number;
}): OpenClawConfig {
  return {
    models: {
      providers: {
        ddww: {
          baseUrl: "https://example.invalid/v1",
          models: [],
          ...limits,
        },
      },
    },
  };
}

function createControllableStream() {
  const gate = deferred();
  const done = deferred<unknown>();
  const stream = {
    result: () => done.promise,
    [Symbol.asyncIterator]() {
      let yielded = false;
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (!yielded) {
            yielded = true;
            await gate.promise;
            return { value: { type: "text_delta", delta: "ok" }, done: false };
          }
          done.resolve({ stopReason: "stop" });
          return { value: undefined, done: true };
        },
        async return() {
          done.resolve({ stopReason: "aborted" });
          return { value: undefined, done: true };
        },
      };
    },
  };
  return { stream, gate, done };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("LlmConcurrencyLimiter", () => {
  it("resolves user key by LoongX tenant, subagent lineage, and agentId fallback", () => {
    expect(
      extractTenantUserFromSessionKey(
        "agent:hehengqiang:tenant:hehengqiang:web:conv-1:runtime:rt1:role:user",
      ),
    ).toBe("hehengqiang");

    // Two different users sharing the same virtual employee agent must get distinct user keys.
    expect(
      resolveLlmConcurrencyUserKey({
        sessionKey: "agent:erp_manager:tenant:zhujinqiao:web:conv-1:role:user",
        agentId: "erp_manager",
      }),
    ).toBe("zhujinqiao");
    expect(
      resolveLlmConcurrencyUserKey({
        sessionKey: "agent:erp_manager:tenant:dingxuelian:web:conv-2:role:user",
        agentId: "erp_manager",
      }),
    ).toBe("dingxuelian");

    // Memory-maintenance snapshots keep the tenant prefix.
    expect(
      resolveLlmConcurrencyUserKey({
        sessionKey:
          "agent:erp_manager:tenant:zhujinqiao:web:conv-1:role:user:memory-maintenance:abc",
        agentId: "erp_manager",
      }),
    ).toBe("zhujinqiao");

    // Subagents trace parent requester session key to recover the LoongX user.
    expect(
      resolveLlmConcurrencyUserKey({
        sessionKey: "agent:erp_manager:subagent:child-1",
        agentId: "erp_manager",
        resolveParentSessionKey: (key) =>
          key === "agent:erp_manager:subagent:child-1"
            ? "agent:erp_manager:tenant:hehengqiang:web:conv-9:role:user"
            : undefined,
      }),
    ).toBe("hehengqiang");

    // Cron sessions fall back to agentId.
    expect(
      resolveLlmConcurrencyUserKey({
        sessionKey: "agent:hehengqiang:cron:job-1",
        agentId: "hehengqiang",
      }),
    ).toBe("hehengqiang");
  });

  it("classifies priorities for interactive, subagent, and background runs", () => {
    expect(
      resolveLlmConcurrencyPriority({
        sessionKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-1:role:user",
        trigger: "user",
      }),
    ).toBe("interactive");
    expect(
      resolveLlmConcurrencyPriority({
        sessionKey: "agent:hehengqiang:subagent:child-1",
      }),
    ).toBe("subagent");
    expect(
      resolveLlmConcurrencyPriority({
        sessionKey:
          "agent:hehengqiang:tenant:hehengqiang:web:conv-1:role:user:memory-maintenance:1",
        trigger: "memory",
      }),
    ).toBe("background");
    expect(
      resolveLlmConcurrencyPriority({
        sessionKey: "agent:hehengqiang:cron:job-1",
      }),
    ).toBe("background");
  });

  it("enforces per-user cap while allowing other users to proceed up to provider cap", async () => {
    const limiter = new LlmConcurrencyLimiter();
    const cfg = makeProviderCfg({ maxConcurrent: 4, maxConcurrentPerUser: 2 });

    const u1a = await limiter.acquire({ provider: "ddww", userKey: "hehengqiang", cfg });
    const u1b = await limiter.acquire({ provider: "ddww", userKey: "hehengqiang", cfg });

    let u1cAcquired = false;
    const u1cPromise = limiter
      .acquire({ provider: "ddww", userKey: "hehengqiang", cfg })
      .then((lease) => {
        u1cAcquired = true;
        return lease;
      });

    await Promise.resolve();
    expect(u1cAcquired).toBe(false);

    // A second user is NOT blocked by hehengqiang's queued request.
    const u2a = await limiter.acquire({ provider: "ddww", userKey: "xuebing", cfg });
    const u2b = await limiter.acquire({ provider: "ddww", userKey: "xuebing", cfg });
    expect(u1cAcquired).toBe(false);

    // Releasing one slot for hehengqiang still waits for global cap (currently 4/4 active -> 3/4 after release).
    u1a.release();
    const u1c = await u1cPromise;
    expect(u1cAcquired).toBe(true);

    u1b.release();
    u1c.release();
    u2a.release();
    u2b.release();
    expect(limiter.snapshot()).toEqual({ providers: {}, users: {} });
  });

  it("releases user slot if aborted while waiting for provider slot", async () => {
    const limiter = new LlmConcurrencyLimiter();
    const cfg = makeProviderCfg({ maxConcurrent: 1, maxConcurrentPerUser: 1 });

    const hold = await limiter.acquire({ provider: "ddww", userKey: "alice", cfg });

    const ac = new AbortController();
    const bobPromise = limiter.acquire({
      provider: "ddww",
      userKey: "bob",
      cfg,
      signal: ac.signal,
    });
    await Promise.resolve();
    // Bob holds his user slot (1) and is queued on the provider slot (1).
    expect(limiter.snapshot().users["ddww\0bob"]).toEqual({ active: 1, queued: 0 });
    expect(limiter.snapshot().providers.ddww).toEqual({ active: 1, queued: 1 });

    ac.abort(new Error("user stopped"));
    await expect(bobPromise).rejects.toThrow("user stopped");

    // Bob's user slot MUST have been released cleanly.
    expect(limiter.snapshot().users["ddww\0bob"]).toBeUndefined();
    expect(limiter.snapshot().providers.ddww).toEqual({ active: 1, queued: 0 });

    hold.release();
    expect(limiter.snapshot()).toEqual({ providers: {}, users: {} });
  });

  it("prioritizes interactive > subagent > background and applies aging", async () => {
    vi.useFakeTimers();
    const limiter = new LlmConcurrencyLimiter();
    const cfg = makeProviderCfg({ maxConcurrent: 1, maxConcurrentPerUser: 1 });

    const first = await limiter.acquire({ provider: "ddww", userKey: "hehengqiang", cfg });
    const order: string[] = [];

    const bg = limiter
      .acquire({ provider: "ddww", userKey: "hehengqiang", priority: "background", cfg })
      .then((lease) => {
        order.push("background");
        return lease;
      });
    const sub = limiter
      .acquire({ provider: "ddww", userKey: "hehengqiang", priority: "subagent", cfg })
      .then((lease) => {
        order.push("subagent");
        return lease;
      });
    const inter = limiter
      .acquire({ provider: "ddww", userKey: "hehengqiang", priority: "interactive", cfg })
      .then((lease) => {
        order.push("interactive");
        return lease;
      });

    first.release();
    const l1 = await inter;
    expect(order).toEqual(["interactive"]);

    // Advance 65s so background ages past subagent (boost=2 -> effective prio 0 vs subagent 0, earlier enqueuedAt wins).
    vi.advanceTimersByTime(65_000);
    l1.release();
    const l2 = await bg;
    expect(order).toEqual(["interactive", "background"]);

    l2.release();
    const l3 = await sub;
    expect(order).toEqual(["interactive", "background", "subagent"]);
    l3.release();
  });

  it("wakes queued waiters immediately when hot-reloaded limits increase", async () => {
    const limiter = new LlmConcurrencyLimiter();
    limiter.applyConfig(makeProviderCfg({ maxConcurrent: 1, maxConcurrentPerUser: 1 }));

    const first = await limiter.acquire({ provider: "ddww", userKey: "hehengqiang" });
    let secondDone = false;
    const secondPromise = limiter
      .acquire({ provider: "ddww", userKey: "hehengqiang" })
      .then((lease) => {
        secondDone = true;
        return lease;
      });

    await Promise.resolve();
    expect(secondDone).toBe(false);

    // Hot-reload higher limits.
    limiter.applyConfig(makeProviderCfg({ maxConcurrent: 4, maxConcurrentPerUser: 2 }));
    const second = await secondPromise;
    expect(secondDone).toBe(true);

    first.release();
    second.release();
    expect(limiter.snapshot()).toEqual({ providers: {}, users: {} });
  });

  it("holds stream slot until stream finishes and does not trigger inner idle timeout while queued", async () => {
    vi.useFakeTimers();
    const limiter = new LlmConcurrencyLimiter();
    const cfg = makeProviderCfg({ maxConcurrent: 1, maxConcurrentPerUser: 1 });

    const s1 = createControllableStream();
    const s2 = createControllableStream();
    let callCount = 0;

    const base = vi.fn(() => {
      callCount += 1;
      return (callCount === 1 ? s1.stream : s2.stream) as never;
    });

    // Idle timeout is INNER (5s); concurrency limiter is OUTER.
    const withIdle = wrapStreamFnWithIdleTimeout({
      baseStreamFn: base,
      idleTimeoutMs: 5_000,
    });
    const wrapped = wrapStreamFnWithLlmConcurrency({
      baseStreamFn: withIdle,
      provider: "ddww",
      userKey: "hehengqiang",
      priority: "interactive",
      cfg,
      limiter,
    });

    const model = { provider: "ddww", id: "loongx-llm" } as never;
    const context = { messages: [] } as never;

    const stream1 = await wrapped(model, context, {});
    const iter1 = stream1[Symbol.asyncIterator]();
    const next1 = iter1.next();

    // Start second request: it will sit in the concurrency queue.
    const stream2Promise = wrapped(model, context, {});
    await Promise.resolve();
    expect(base).toHaveBeenCalledTimes(1);

    // Advance 4s (within stream1 idle timeout) then complete stream1; even if queued longer than inner idle timeout
    // in real scenarios (e.g. multiple active turns ahead), stream2's inner idle timer has NOT started yet.
    await vi.advanceTimersByTimeAsync(4_000);
    s1.gate.resolve();
    await next1;
    // Drain stream1 to completion -> releases concurrency slot.
    expect((await iter1.next()).done).toBe(true);

    const stream2 = await stream2Promise;
    expect(base).toHaveBeenCalledTimes(2);
    const iter2 = stream2[Symbol.asyncIterator]();
    const next2 = iter2.next();
    s2.gate.resolve();
    await next2;
    // Early return must also release slot cleanly without leaking.
    await iter2.return?.();
    expect(limiter.snapshot()).toEqual({ providers: {}, users: {} });
  });

  it("validates provider/subagent concurrency fields in OpenClawSchema and strips them from models.json", () => {
    const parsed = OpenClawSchema.safeParse({
      models: {
        providers: {
          ddww: {
            baseUrl: "https://x-api.llmrelay-q7x9.internal/v1",
            maxConcurrent: 9,
            maxConcurrentPerUser: 3,
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          subagents: {
            maxChildrenPerAgent: 4,
            maxChildrenPerUser: 4,
          },
        },
      },
    });
    expect(parsed.success).toBe(true);

    const invalid = OpenClawSchema.safeParse({
      models: {
        providers: {
          ddww: {
            baseUrl: "https://x-api.llmrelay-q7x9.internal/v1",
            maxConcurrentPerUser: 0,
            models: [],
          },
        },
      },
    });
    expect(invalid.success).toBe(false);

    const normalized = normalizeProviders({
      agentDir: "/tmp/openclaw-test-agent",
      providers: {
        ddww: {
          baseUrl: "https://x-api.llmrelay-q7x9.internal/v1",
          maxConcurrent: 9,
          maxConcurrentPerUser: 3,
          models: [],
        },
      },
    });
    expect(normalized?.ddww?.maxConcurrent).toBeUndefined();
    expect(normalized?.ddww?.maxConcurrentPerUser).toBeUndefined();
  });
});
