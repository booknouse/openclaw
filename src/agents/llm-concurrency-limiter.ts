import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { OpenClawConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isCronSessionKey, isSubagentSessionKey } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveUserKeyFromSessionLineage } from "./llm-concurrency-user.js";
import * as subagentRegistry from "./subagent-registry.js";

export { extractTenantUserFromSessionKey } from "./llm-concurrency-user.js";

const log = createSubsystemLogger("llm-concurrency");

export type LlmConcurrencyPriority = "interactive" | "subagent" | "background";

export type ProviderLlmConcurrencyLimits = {
  maxConcurrent?: number;
  maxConcurrentPerUser?: number;
};

export type LlmConcurrencyLease = {
  waitMs: number;
  provider: string;
  userKey: string;
  priority: LlmConcurrencyPriority;
  release: () => void;
};

export type AcquireLlmConcurrencyParams = {
  provider: string;
  userKey: string;
  priority?: LlmConcurrencyPriority;
  cfg?: OpenClawConfig;
  signal?: AbortSignal;
  limitsOverride?: ProviderLlmConcurrencyLimits;
};

const PRIORITY_RANK: Record<LlmConcurrencyPriority, number> = {
  interactive: 0,
  subagent: 1,
  background: 2,
};

/** Promote long-waiting lower-priority requests by 1 tier per aging window to prevent starvation. */
const PRIORITY_AGING_MS = 30_000;
const MAX_BUCKET_QUEUE_SIZE = 256;
const WAIT_WARN_THRESHOLD_MS = 1_000;

function normalizeProviderKey(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "z.ai" || normalized === "z-ai") {
    return "zai";
  }
  if (normalized === "opencode-zen") {
    return "opencode";
  }
  if (normalized === "qwen") {
    return "qwen-portal";
  }
  if (normalized === "kimi-code") {
    return "kimi-coding";
  }
  return normalized;
}

function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const floored = Math.floor(value);
  return floored >= 1 ? floored : undefined;
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(
    typeof reason === "string" && reason ? reason : "LLM concurrency wait aborted",
  );
  err.name = "AbortError";
  return err;
}

function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) {
    if (a === b) {
      return a;
    }
    return AbortSignal.any([a, b]);
  }
  return a ?? b;
}

export function resolveLlmConcurrencyUserKey(params: {
  sessionKey?: string;
  agentId?: string;
  spawnedBy?: string;
  resolveParentSessionKey?: (childSessionKey: string) => string | undefined;
}): string {
  const resolveParent =
    params.resolveParentSessionKey ??
    ((childKey: string) =>
      typeof subagentRegistry.resolveRequesterForChildSession === "function"
        ? subagentRegistry.resolveRequesterForChildSession(childKey)?.requesterSessionKey
        : undefined);
  return resolveUserKeyFromSessionLineage({
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    spawnedBy: params.spawnedBy,
    resolveParentSessionKey: resolveParent,
  });
}

export function resolveLlmConcurrencyPriority(params: {
  sessionKey?: string;
  trigger?: string;
  lane?: string;
}): LlmConcurrencyPriority {
  const trigger = params.trigger?.trim().toLowerCase();
  const lane = params.lane?.trim().toLowerCase();
  if (
    trigger === "memory" ||
    trigger === "heartbeat" ||
    trigger === "cron" ||
    lane === "memory-maintenance" ||
    lane === "cron" ||
    isCronSessionKey(params.sessionKey)
  ) {
    return "background";
  }
  if (lane === "subagent" || isSubagentSessionKey(params.sessionKey)) {
    return "subagent";
  }
  return "interactive";
}

export function extractProviderLimitsMap(
  cfg?: OpenClawConfig,
): Map<string, ProviderLlmConcurrencyLimits> {
  const map = new Map<string, ProviderLlmConcurrencyLimits>();
  const providers = cfg?.models?.providers;
  if (!providers || typeof providers !== "object") {
    return map;
  }
  for (const [rawKey, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const maxConcurrent = normalizePositiveInt(entry.maxConcurrent);
    const maxConcurrentPerUser = normalizePositiveInt(entry.maxConcurrentPerUser);
    if (maxConcurrent === undefined && maxConcurrentPerUser === undefined) {
      continue;
    }
    const key = normalizeProviderKey(rawKey);
    if (!key) {
      continue;
    }
    map.set(key, { maxConcurrent, maxConcurrentPerUser });
  }
  return map;
}

export function resolveProviderLlmConcurrencyLimits(
  cfg: OpenClawConfig | undefined,
  provider: string,
): ProviderLlmConcurrencyLimits {
  const normalized = normalizeProviderKey(provider);
  if (!normalized || !cfg?.models?.providers) {
    return {};
  }
  const direct = cfg.models.providers[provider] ?? cfg.models.providers[normalized];
  if (direct) {
    return {
      maxConcurrent: normalizePositiveInt(direct.maxConcurrent),
      maxConcurrentPerUser: normalizePositiveInt(direct.maxConcurrentPerUser),
    };
  }
  for (const [key, entry] of Object.entries(cfg.models.providers)) {
    if (normalizeProviderKey(key) === normalized && entry) {
      return {
        maxConcurrent: normalizePositiveInt(entry.maxConcurrent),
        maxConcurrentPerUser: normalizePositiveInt(entry.maxConcurrentPerUser),
      };
    }
  }
  return {};
}

type BucketWaiter = {
  id: number;
  priority: LlmConcurrencyPriority;
  enqueuedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
};

type BucketState = {
  active: number;
  queue: BucketWaiter[];
};

class PriorityKeyedSemaphore {
  private buckets = new Map<string, BucketState>();
  private nextId = 1;

  private getOrCreate(key: string): BucketState {
    let state = this.buckets.get(key);
    if (!state) {
      state = { active: 0, queue: [] };
      this.buckets.set(key, state);
    }
    return state;
  }

  private cleanupIfIdle(key: string, state: BucketState): void {
    if (state.active === 0 && state.queue.length === 0) {
      this.buckets.delete(key);
    }
  }

  private effectivePriority(waiter: BucketWaiter, now: number): number {
    const base = PRIORITY_RANK[waiter.priority];
    const waited = Math.max(0, now - waiter.enqueuedAt);
    const boost = Math.floor(waited / PRIORITY_AGING_MS);
    return Math.max(0, base - boost);
  }

  private pickNextWaiterIndex(queue: BucketWaiter[], now: number): number {
    let bestIdx = 0;
    let bestPrio = this.effectivePriority(queue[0], now);
    for (let i = 1; i < queue.length; i += 1) {
      const candidate = queue[i];
      const prio = this.effectivePriority(candidate, now);
      if (
        prio < bestPrio ||
        (prio === bestPrio &&
          (candidate.enqueuedAt < queue[bestIdx].enqueuedAt ||
            (candidate.enqueuedAt === queue[bestIdx].enqueuedAt &&
              candidate.id < queue[bestIdx].id)))
      ) {
        bestIdx = i;
        bestPrio = prio;
      }
    }
    return bestIdx;
  }

  private makeRelease(key: string, getLimit: (key: string) => number | undefined): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const state = this.buckets.get(key);
      if (!state) {
        return;
      }
      state.active = Math.max(0, state.active - 1);
      this.drain(key, getLimit(key), getLimit);
    };
  }

  drain(
    key: string,
    limit: number | undefined,
    getLimit: (key: string) => number | undefined,
  ): void {
    const state = this.buckets.get(key);
    if (!state) {
      return;
    }
    const effectiveLimit = limit ?? Number.POSITIVE_INFINITY;
    const now = Date.now();
    while (state.queue.length > 0 && state.active < effectiveLimit) {
      const idx = this.pickNextWaiterIndex(state.queue, now);
      const [waiter] = state.queue.splice(idx, 1);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(makeAbortError(waiter.signal));
        continue;
      }
      state.active += 1;
      waiter.resolve(this.makeRelease(key, getLimit));
    }
    this.cleanupIfIdle(key, state);
  }

  drainAll(getLimit: (key: string) => number | undefined): void {
    for (const key of Array.from(this.buckets.keys())) {
      this.drain(key, getLimit(key), getLimit);
    }
  }

  acquire(params: {
    key: string;
    limit: number | undefined;
    priority: LlmConcurrencyPriority;
    signal?: AbortSignal;
    getLimit: (key: string) => number | undefined;
  }): Promise<() => void> {
    const { key, limit, priority, signal, getLimit } = params;
    if (limit === undefined || limit <= 0) {
      return Promise.resolve(() => {});
    }
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(signal));
    }
    const state = this.getOrCreate(key);
    if (state.active < limit && state.queue.length === 0) {
      state.active += 1;
      return Promise.resolve(this.makeRelease(key, getLimit));
    }
    if (state.queue.length >= MAX_BUCKET_QUEUE_SIZE) {
      return Promise.reject(new Error(`LLM concurrency queue full for ${key}`));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: BucketWaiter = {
        id: this.nextId++,
        priority,
        enqueuedAt: Date.now(),
        signal,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = () => {
          const idx = state.queue.indexOf(waiter);
          if (idx >= 0) {
            state.queue.splice(idx, 1);
            this.cleanupIfIdle(key, state);
            reject(makeAbortError(signal));
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      state.queue.push(waiter);
      this.drain(key, limit, getLimit);
    });
  }

  snapshot(): Record<string, { active: number; queued: number }> {
    const out: Record<string, { active: number; queued: number }> = {};
    for (const [key, state] of this.buckets.entries()) {
      out[key] = { active: state.active, queued: state.queue.length };
    }
    return out;
  }

  reset(): void {
    for (const state of this.buckets.values()) {
      for (const waiter of state.queue) {
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        waiter.reject(new Error("LLM concurrency limiter reset"));
      }
    }
    this.buckets.clear();
  }
}

export class LlmConcurrencyLimiter {
  private readonly userBuckets = new PriorityKeyedSemaphore();
  private readonly providerBuckets = new PriorityKeyedSemaphore();
  private gatewayLimits = new Map<string, ProviderLlmConcurrencyLimits>();
  private hasGatewayConfig = false;
  private lastKnownProviderLimits = new Map<string, ProviderLlmConcurrencyLimits>();

  applyConfig(cfg?: OpenClawConfig): void {
    this.gatewayLimits = extractProviderLimitsMap(cfg);
    this.hasGatewayConfig = true;
    this.drainAll();
  }

  private getProviderLimitForDrain = (providerKey: string): number | undefined => {
    if (this.hasGatewayConfig) {
      return this.gatewayLimits.get(providerKey)?.maxConcurrent;
    }
    return this.lastKnownProviderLimits.get(providerKey)?.maxConcurrent;
  };

  private getUserLimitForDrain = (compositeKey: string): number | undefined => {
    const sep = compositeKey.indexOf("\0");
    const providerKey = sep >= 0 ? compositeKey.slice(0, sep) : compositeKey;
    if (this.hasGatewayConfig) {
      return this.gatewayLimits.get(providerKey)?.maxConcurrentPerUser;
    }
    return this.lastKnownProviderLimits.get(providerKey)?.maxConcurrentPerUser;
  };

  private drainAll(): void {
    this.providerBuckets.drainAll(this.getProviderLimitForDrain);
    this.userBuckets.drainAll(this.getUserLimitForDrain);
  }

  resolveLimits(params: {
    provider: string;
    cfg?: OpenClawConfig;
    limitsOverride?: ProviderLlmConcurrencyLimits;
  }): ProviderLlmConcurrencyLimits {
    if (
      params.limitsOverride &&
      (params.limitsOverride.maxConcurrent !== undefined ||
        params.limitsOverride.maxConcurrentPerUser !== undefined)
    ) {
      return {
        maxConcurrent: normalizePositiveInt(params.limitsOverride.maxConcurrent),
        maxConcurrentPerUser: normalizePositiveInt(params.limitsOverride.maxConcurrentPerUser),
      };
    }
    const providerKey = normalizeProviderKey(params.provider);
    if (!providerKey) {
      return {};
    }
    if (this.hasGatewayConfig) {
      return this.gatewayLimits.get(providerKey) ?? {};
    }
    const fromCfg = resolveProviderLlmConcurrencyLimits(params.cfg, params.provider);
    if (fromCfg.maxConcurrent !== undefined || fromCfg.maxConcurrentPerUser !== undefined) {
      this.lastKnownProviderLimits.set(providerKey, fromCfg);
    }
    return fromCfg;
  }

  /**
   * Acquire per-user slot FIRST, then per-provider slot SECOND.
   * Releasing happens in reverse order (provider first, user second).
   * This prevents a single heavy user from flooding the global provider queue
   * and eliminates deadlock/starvation between the two levels.
   */
  async acquire(params: AcquireLlmConcurrencyParams): Promise<LlmConcurrencyLease> {
    const providerKey =
      normalizeProviderKey(params.provider) || params.provider.trim().toLowerCase();
    const userKey = params.userKey.trim().toLowerCase() || "default";
    const priority = params.priority ?? "interactive";
    const limits = this.resolveLimits({
      provider: params.provider,
      cfg: params.cfg,
      limitsOverride: params.limitsOverride,
    });

    if (limits.maxConcurrent === undefined && limits.maxConcurrentPerUser === undefined) {
      return {
        waitMs: 0,
        provider: providerKey,
        userKey,
        priority,
        release: () => {},
      };
    }

    const startedAt = Date.now();
    const userBucketKey = `${providerKey}\0${userKey}`;

    const releaseUser = await this.userBuckets.acquire({
      key: userBucketKey,
      limit: limits.maxConcurrentPerUser,
      priority,
      signal: params.signal,
      getLimit: (key) =>
        params.limitsOverride?.maxConcurrentPerUser !== undefined
          ? normalizePositiveInt(params.limitsOverride.maxConcurrentPerUser)
          : this.getUserLimitForDrain(key),
    });

    let releaseProvider: () => void;
    try {
      const liveLimits = this.resolveLimits({
        provider: params.provider,
        cfg: params.cfg,
        limitsOverride: params.limitsOverride,
      });
      releaseProvider = await this.providerBuckets.acquire({
        key: providerKey,
        limit: liveLimits.maxConcurrent,
        priority,
        signal: params.signal,
        getLimit: (key) =>
          params.limitsOverride?.maxConcurrent !== undefined
            ? normalizePositiveInt(params.limitsOverride.maxConcurrent)
            : this.getProviderLimitForDrain(key),
      });
    } catch (err) {
      releaseUser();
      throw err;
    }

    const waitMs = Date.now() - startedAt;
    if (waitMs >= WAIT_WARN_THRESHOLD_MS) {
      log.info(
        `llm concurrency wait: provider=${providerKey} user=${userKey} priority=${priority} waitMs=${waitMs}`,
      );
    }

    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      releaseProvider();
      releaseUser();
    };

    return { waitMs, provider: providerKey, userKey, priority, release };
  }

  snapshot() {
    return {
      providers: this.providerBuckets.snapshot(),
      users: this.userBuckets.snapshot(),
    };
  }

  reset(): void {
    this.providerBuckets.reset();
    this.userBuckets.reset();
    this.gatewayLimits.clear();
    this.lastKnownProviderLimits.clear();
    this.hasGatewayConfig = false;
  }
}

const LLM_CONCURRENCY_LIMITER_KEY = Symbol.for("openclaw.llmConcurrencyLimiter");
const globalLimiter = resolveGlobalSingleton(
  LLM_CONCURRENCY_LIMITER_KEY,
  () => new LlmConcurrencyLimiter(),
);

export function getLlmConcurrencyLimiter(): LlmConcurrencyLimiter {
  return globalLimiter;
}

export function applyLlmConcurrencyConfig(cfg?: OpenClawConfig): void {
  globalLimiter.applyConfig(cfg);
}

export function resetLlmConcurrencyLimiterForTests(): void {
  globalLimiter.reset();
}

export async function runWithLlmConcurrency<T>(
  params: AcquireLlmConcurrencyParams & {
    run: (lease: LlmConcurrencyLease) => Promise<T>;
  },
): Promise<T> {
  const lease = await globalLimiter.acquire(params);
  try {
    return await params.run(lease);
  } finally {
    lease.release();
  }
}

function attachStreamRelease<T extends ReturnType<StreamFn>>(
  stream: Awaited<T>,
  release: () => void,
): Awaited<T> {
  if (!stream || typeof stream !== "object") {
    release();
    return stream;
  }

  const candidate = stream as unknown as {
    result?: () => Promise<unknown>;
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
  };

  let attached = false;
  if (typeof candidate.result === "function") {
    attached = true;
    try {
      void candidate.result().then(
        () => release(),
        () => release(),
      );
    } catch {
      release();
    }
  }

  const rawIteratorFactory = candidate[Symbol.asyncIterator];
  if (typeof rawIteratorFactory === "function") {
    attached = true;
    const originalIteratorFactory = rawIteratorFactory.bind(candidate);
    candidate[Symbol.asyncIterator] = () => {
      const iterator = originalIteratorFactory();
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          try {
            const res = await iterator.next();
            if (res.done) {
              release();
            }
            return res;
          } catch (err) {
            release();
            throw err;
          }
        },
        async return(value?: unknown) {
          try {
            return iterator.return
              ? await iterator.return(value)
              : { value: undefined, done: true as const };
          } finally {
            release();
          }
        },
        async throw(err?: unknown) {
          try {
            if (iterator.throw) {
              return await iterator.throw(err);
            }
            throw err;
          } finally {
            release();
          }
        },
      };
    };
  }

  if (!attached) {
    release();
  }
  return stream;
}

/**
 * Wrap a `StreamFn` with per-user + per-provider LLM request concurrency control.
 * Must wrap OUTSIDE `wrapStreamFnWithIdleTimeout` so queue wait time does not count
 * against streaming idle timeout.
 */
export function wrapStreamFnWithLlmConcurrency(params: {
  baseStreamFn: StreamFn;
  provider: string;
  userKey: string;
  priority: LlmConcurrencyPriority;
  cfg?: OpenClawConfig;
  abortSignal?: AbortSignal;
  limiter?: LlmConcurrencyLimiter;
  limitsOverride?: ProviderLlmConcurrencyLimits;
  onWait?: (info: {
    waitMs: number;
    provider: string;
    userKey: string;
    priority: LlmConcurrencyPriority;
  }) => void;
}): StreamFn {
  const limiter = params.limiter ?? globalLimiter;
  return async (model, context, options) => {
    const provider = model?.provider?.trim() || params.provider;
    const signal = combineAbortSignals(options?.signal, params.abortSignal);
    const lease = await limiter.acquire({
      provider,
      userKey: params.userKey,
      priority: params.priority,
      cfg: params.cfg,
      signal,
      limitsOverride: params.limitsOverride,
    });
    if (lease.waitMs > 0) {
      params.onWait?.({
        waitMs: lease.waitMs,
        provider: lease.provider,
        userKey: lease.userKey,
        priority: lease.priority,
      });
    }
    try {
      const stream = await params.baseStreamFn(model, context, options);
      return attachStreamRelease(stream, lease.release);
    } catch (err) {
      lease.release();
      throw err;
    }
  };
}
