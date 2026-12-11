type Job = {
  isolated?: boolean;
  controller: AbortController;
  cancelledByUser?: boolean;
  timedOut?: boolean;
  timer?: NodeJS.Timeout;
  task?: Promise<void>;
};
const jobs = new Map<string, Job>();
const cooldownUntil = new Map<string, number>();
const MAX_PENDING = 128;
const MAX_RUNNING = 2;
const DEFAULT_IDLE_MEMORY_FLUSH_TIMEOUT_MS = 120_000;
const FAILURE_COOLDOWN_MS = 10 * 60_000;
const MAX_COOLDOWN_ENTRIES = 512;
let running = 0;

function isInFailureCooldown(key: string, now: number): boolean {
  const until = cooldownUntil.get(key);
  if (until === undefined) {
    return false;
  }
  if (now >= until) {
    cooldownUntil.delete(key);
    return false;
  }
  return true;
}

function recordFailureCooldown(key: string, now: number): void {
  if (cooldownUntil.size >= MAX_COOLDOWN_ENTRIES) {
    for (const [entryKey, until] of cooldownUntil.entries()) {
      if (now >= until) {
        cooldownUntil.delete(entryKey);
      }
    }
    if (cooldownUntil.size >= MAX_COOLDOWN_ENTRIES) {
      const oldest = cooldownUntil.keys().next().value;
      if (oldest !== undefined) {
        cooldownUntil.delete(oldest);
      }
    }
  }
  cooldownUntil.set(key, now + FAILURE_COOLDOWN_MS);
}

export function resetIdleMemoryFlushCooldownForTests(): void {
  cooldownUntil.clear();
}

/** A new user turn takes priority over this session's internal maintenance. */
function takeAndAbort(key: string): Job | undefined {
  const job = jobs.get(key);
  if (!job) {
    return undefined;
  }
  job.cancelledByUser = true;
  if (!job.task) {
    jobs.delete(key);
  }
  clearTimeout(job.timer);
  job.controller.abort();
  return job;
}

export function abortIdleMemoryFlush(key: string): boolean {
  return Boolean(takeAndAbort(key));
}

export async function cancelIdleMemoryFlush(key: string): Promise<boolean> {
  const existing = jobs.get(key);
  if (!existing) {
    return false;
  }
  // An isolated flush already running on a detached transcript snapshot does not
  // contend with the live session writer; let it finish writing memory/YYYY-MM-DD.md
  // rather than aborting it mid-write when an active user sends the next turn.
  if (existing.isolated && existing.task) {
    return false;
  }
  const job = takeAndAbort(key);
  if (!job) {
    return false;
  }
  const wasRunning = Boolean(job.task);
  if (!job.isolated) {
    await job.task;
  }
  return wasRunning;
}

/** Start only after the reply, once the session and its background summary are idle. */
export function scheduleIdleMemoryFlush(params: {
  key: string;
  isolated?: boolean;
  timeoutMs?: number;
  ready: () => boolean;
  run: (signal: AbortSignal) => Promise<unknown>;
  onError: () => void;
}): void {
  if (jobs.has(params.key) || jobs.size >= MAX_PENDING) {
    return;
  }
  const now = Date.now();
  if (isInFailureCooldown(params.key, now)) {
    return;
  }
  const timeoutMs =
    typeof params.timeoutMs === "number" &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs >= 1_000
      ? Math.floor(params.timeoutMs)
      : DEFAULT_IDLE_MEMORY_FLUSH_TIMEOUT_MS;
  const job: Job = { controller: new AbortController(), isolated: params.isolated };
  const expiresAt = now + 5 * 60_000;
  jobs.set(params.key, job);
  const poll = () => {
    if (jobs.get(params.key) !== job || job.controller.signal.aborted) {
      return;
    }
    if (Date.now() >= expiresAt) {
      jobs.delete(params.key);
      return;
    }
    if (running >= MAX_RUNNING || !params.ready()) {
      job.timer = setTimeout(poll, 2_000);
      job.timer.unref?.();
      return;
    }
    running++;
    const deadline = setTimeout(() => {
      if (!job.cancelledByUser) {
        job.timedOut = true;
      }
      job.controller.abort();
    }, timeoutMs);
    deadline.unref?.();
    job.task = Promise.resolve()
      .then(() => {
        job.controller.signal.throwIfAborted();
        return params.run(job.controller.signal);
      })
      .then(
        () => {
          if (job.timedOut && !job.cancelledByUser) {
            recordFailureCooldown(params.key, Date.now());
          } else if (!job.controller.signal.aborted) {
            cooldownUntil.delete(params.key);
          }
        },
        () => {
          if (!job.cancelledByUser) {
            recordFailureCooldown(params.key, Date.now());
          }
          if (!job.controller.signal.aborted) {
            params.onError();
          }
        },
      )
      .finally(() => {
        clearTimeout(deadline);
        running--;
        if (jobs.get(params.key) === job) {
          jobs.delete(params.key);
        }
      });
  };
  job.timer = setTimeout(poll, 2_000);
  job.timer.unref?.();
}
