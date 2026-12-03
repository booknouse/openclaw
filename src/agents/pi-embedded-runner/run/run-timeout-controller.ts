import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import type { Message } from "@mariozechner/pi-ai";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import type { OpenClawConfig } from "../../../config/config.js";
import { isToolResultMessage } from "../tool-result-char-estimator.js";

const MAX_SAFE_TIMEOUT_MS = 2_147_000_000;
const MIN_ELIGIBLE_BASE_TIMEOUT_MS = 60_000;
const DEFAULT_HARD_MAX_TIMEOUT_CAP_MS = 30 * 60 * 1000;
const MIN_PROGRESS_EXTENSION_MS = 60_000;
const MAX_PROGRESS_EXTENSION_MS = 5 * 60 * 1000;
const DEFAULT_LLM_IDLE_TIMEOUT_MS = 180_000;
const DEEP_THINKING_LLM_IDLE_TIMEOUT_MS = 360_000;
const MIN_WRAP_UP_HARD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_WRAP_UP_LEAD_MS = 180_000;
const WRAP_UP_LEAD_RATIO = 0.12;

export type RunTimeoutReason = "base_timeout" | "progress_timeout" | "hard_timeout";

export type RunTimeoutBudget = {
  baseTimeoutMs: number;
  hardMaxTimeoutMs: number;
  extensionStepMs: number;
  wrapUpLeadMs: number;
  progressExtensionEnabled: boolean;
};

export type RunTimeoutEvent = {
  reason: RunTimeoutReason;
  elapsedMs: number;
  baseTimeoutMs: number;
  hardMaxTimeoutMs: number;
  extensions: number;
};

export type TwoTierRunTimeoutController = {
  budget: RunTimeoutBudget;
  startedAt: number;
  noteProgress: (source?: string) => boolean;
  getRemainingHardMs: () => number;
  getRemainingEffectiveMs: () => number;
  getExtensions: () => number;
  dispose: () => void;
};

function normalizeNonNegativeSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

export function resolveRunTimeoutBudget(params: {
  baseTimeoutMs: number;
  cfg?: OpenClawConfig;
  isProbeSession?: boolean;
}): RunTimeoutBudget {
  const baseTimeoutMs = Math.max(
    1,
    Math.min(Math.floor(params.baseTimeoutMs), MAX_SAFE_TIMEOUT_MS),
  );
  const isNoTimeout = baseTimeoutMs >= MAX_SAFE_TIMEOUT_MS;
  const configuredMaxSeconds = normalizeNonNegativeSeconds(
    params.cfg?.agents?.defaults?.maxTimeoutSeconds,
  );

  let hardMaxTimeoutMs = baseTimeoutMs;
  if (!isNoTimeout && !params.isProbeSession) {
    if (configuredMaxSeconds === 0) {
      hardMaxTimeoutMs = baseTimeoutMs;
    } else if (configuredMaxSeconds !== undefined) {
      hardMaxTimeoutMs = Math.max(
        baseTimeoutMs,
        Math.min(configuredMaxSeconds * 1000, MAX_SAFE_TIMEOUT_MS),
      );
    } else if (baseTimeoutMs >= MIN_ELIGIBLE_BASE_TIMEOUT_MS) {
      hardMaxTimeoutMs = Math.max(
        baseTimeoutMs,
        Math.min(baseTimeoutMs * 2, DEFAULT_HARD_MAX_TIMEOUT_CAP_MS),
      );
    }
  }

  const progressExtensionEnabled = hardMaxTimeoutMs > baseTimeoutMs;
  const extensionStepMs = progressExtensionEnabled
    ? Math.min(
        MAX_PROGRESS_EXTENSION_MS,
        Math.max(MIN_PROGRESS_EXTENSION_MS, Math.floor(baseTimeoutMs / 3)),
      )
    : 0;

  const wrapUpLeadMs =
    !isNoTimeout && !params.isProbeSession && hardMaxTimeoutMs >= MIN_WRAP_UP_HARD_TIMEOUT_MS
      ? Math.min(MAX_WRAP_UP_LEAD_MS, Math.floor(hardMaxTimeoutMs * WRAP_UP_LEAD_RATIO))
      : 0;

  return {
    baseTimeoutMs,
    hardMaxTimeoutMs,
    extensionStepMs,
    wrapUpLeadMs,
    progressExtensionEnabled,
  };
}

export function resolveLlmIdleTimeoutMs(params: {
  baseTimeoutMs: number;
  hardMaxTimeoutMs: number;
  thinkLevel?: ThinkLevel;
  cfg?: OpenClawConfig;
  isProbeSession?: boolean;
}): number | undefined {
  if (params.isProbeSession) {
    return undefined;
  }
  const configuredSeconds = normalizeNonNegativeSeconds(
    params.cfg?.agents?.defaults?.llmIdleTimeoutSeconds,
  );
  if (configuredSeconds === 0) {
    return undefined;
  }

  let candidateMs: number | undefined;
  if (configuredSeconds !== undefined) {
    candidateMs = configuredSeconds * 1000;
  } else if (
    params.baseTimeoutMs >= MIN_ELIGIBLE_BASE_TIMEOUT_MS &&
    params.baseTimeoutMs < MAX_SAFE_TIMEOUT_MS
  ) {
    candidateMs =
      params.thinkLevel === "max" || params.thinkLevel === "xhigh"
        ? DEEP_THINKING_LLM_IDLE_TIMEOUT_MS
        : DEFAULT_LLM_IDLE_TIMEOUT_MS;
  }

  if (candidateMs === undefined) {
    return undefined;
  }
  const ceilingMs = Math.max(1, Math.min(params.hardMaxTimeoutMs, MAX_SAFE_TIMEOUT_MS));
  return Math.max(1, Math.min(candidateMs, ceilingMs));
}

export function createTwoTierRunTimeoutController(params: {
  budget: RunTimeoutBudget;
  now?: () => number;
  onExtend?: (info: {
    source?: string;
    elapsedMs: number;
    previousDeadlineMs: number;
    nextDeadlineMs: number;
    hardDeadlineMs: number;
    extensions: number;
  }) => void;
  onTimeout: (event: RunTimeoutEvent) => void;
}): TwoTierRunTimeoutController {
  const nowFn = params.now ?? Date.now;
  const startedAt = nowFn();
  const hardDeadlineAt = startedAt + params.budget.hardMaxTimeoutMs;
  let effectiveDeadlineAt = startedAt + params.budget.baseTimeoutMs;
  let extensions = 0;
  let disposed = false;
  let fired = false;
  let timer: NodeJS.Timeout | undefined;

  const scheduleTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (disposed || fired) {
      return;
    }
    const remainingMs = Math.max(1, Math.min(effectiveDeadlineAt - nowFn(), MAX_SAFE_TIMEOUT_MS));
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || fired) {
        return;
      }
      const currentNow = nowFn();
      if (currentNow + 5 < effectiveDeadlineAt) {
        scheduleTimer();
        return;
      }
      fired = true;
      const elapsedMs = Math.max(0, currentNow - startedAt);
      const reason: RunTimeoutReason =
        extensions === 0
          ? "base_timeout"
          : effectiveDeadlineAt >= hardDeadlineAt
            ? "hard_timeout"
            : "progress_timeout";
      params.onTimeout({
        reason,
        elapsedMs,
        baseTimeoutMs: params.budget.baseTimeoutMs,
        hardMaxTimeoutMs: params.budget.hardMaxTimeoutMs,
        extensions,
      });
    }, remainingMs);
  };

  scheduleTimer();

  return {
    budget: params.budget,
    startedAt,
    noteProgress: (source?: string): boolean => {
      if (disposed || fired || !params.budget.progressExtensionEnabled) {
        return false;
      }
      const currentNow = nowFn();
      const candidateDeadlineAt = Math.min(
        hardDeadlineAt,
        currentNow + params.budget.extensionStepMs,
      );
      if (candidateDeadlineAt <= effectiveDeadlineAt) {
        return false;
      }
      const previousDeadlineMs = effectiveDeadlineAt - startedAt;
      effectiveDeadlineAt = candidateDeadlineAt;
      extensions += 1;
      scheduleTimer();
      params.onExtend?.({
        source,
        elapsedMs: Math.max(0, currentNow - startedAt),
        previousDeadlineMs,
        nextDeadlineMs: effectiveDeadlineAt - startedAt,
        hardDeadlineMs: params.budget.hardMaxTimeoutMs,
        extensions,
      });
      return true;
    },
    getRemainingHardMs: () => Math.max(0, hardDeadlineAt - nowFn()),
    getRemainingEffectiveMs: () => Math.max(0, effectiveDeadlineAt - nowFn()),
    getExtensions: () => extensions,
    dispose: () => {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

function appendWrapUpNoticeToToolResult<T extends AgentMessage | Message>(
  msg: T,
  notice: string,
): T {
  const record = msg as unknown as Record<string, unknown>;
  const content = record.content;
  if (typeof content === "string") {
    return {
      ...record,
      content: content.length > 0 ? `${content}\n\n${notice}` : notice,
    } as unknown as T;
  }
  if (Array.isArray(content)) {
    return {
      ...record,
      content: [...content, { type: "text", text: `\n\n${notice}` }],
    } as unknown as T;
  }
  return {
    ...record,
    content: [{ type: "text", text: notice }],
  } as unknown as T;
}

/**
 * Appends a single one-shot time-budget wrap-up notice to the newest tail
 * toolResult when approaching the hard timeout ceiling. Only mutates a shallow
 * copy of the outbound tail message, preserving both persisted history and the
 * cached prompt prefix.
 */
export function wrapStreamFnWithSoftWrapUp(params: {
  baseStreamFn: StreamFn;
  wrapUpLeadMs: number;
  getRemainingHardMs: () => number;
  onInject?: (remainingMs: number) => void;
}): StreamFn {
  if (params.wrapUpLeadMs <= 0) {
    return params.baseStreamFn;
  }
  let injected = false;
  return (model, context, options) => {
    if (!injected) {
      const remainingMs = params.getRemainingHardMs();
      const messages = context?.messages;
      const lastMessage =
        Array.isArray(messages) && messages.length > 0 ? messages[messages.length - 1] : undefined;
      if (
        remainingMs <= params.wrapUpLeadMs &&
        Array.isArray(messages) &&
        lastMessage &&
        isToolResultMessage(lastMessage)
      ) {
        injected = true;
        const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
        const notice =
          `[System time-budget notice: Less than ~${remainingMinutes} minute(s) remain before this run reaches its maximum time limit. ` +
          `Save any intermediate artifacts to disk, avoid starting new long-running loops, and provide a concise progress summary covering what is done, what remains, and how to continue.]`;
        const nextMessages = messages.slice();
        nextMessages[nextMessages.length - 1] = appendWrapUpNoticeToToolResult(lastMessage, notice);
        params.onInject?.(remainingMs);
        return params.baseStreamFn(model, { ...context, messages: nextMessages }, options);
      }
    }
    return params.baseStreamFn(model, context, options);
  };
}

/**
 * Wraps a StreamFn with a per-event streaming idle timeout so hung upstream
 * model connections fail fast instead of stalling until the outer run timeout.
 */
export function wrapStreamFnWithIdleTimeout(params: {
  baseStreamFn: StreamFn;
  idleTimeoutMs: number | undefined;
  onIdleTimeout?: (info: { idleTimeoutMs: number; error: Error }) => void;
}): StreamFn {
  const idleTimeoutMs = params.idleTimeoutMs;
  if (!idleTimeoutMs || idleTimeoutMs <= 0 || idleTimeoutMs >= MAX_SAFE_TIMEOUT_MS) {
    return params.baseStreamFn;
  }

  return (model, context, options) => {
    const streamAbortController = new AbortController();
    const sourceSignal = options?.signal;
    const onSourceAbort = () => {
      if (!streamAbortController.signal.aborted) {
        streamAbortController.abort(sourceSignal?.reason);
      }
    };
    if (sourceSignal) {
      if (sourceSignal.aborted) {
        streamAbortController.abort(sourceSignal.reason);
      } else {
        sourceSignal.addEventListener("abort", onSourceAbort, { once: true });
      }
    }
    const cleanupSourceSignal = () => {
      sourceSignal?.removeEventListener("abort", onSourceAbort);
    };

    const createIdleTimeoutError = () =>
      new Error(
        `LLM request timed out after ${Math.max(1, Math.round(idleTimeoutMs / 1000))}s without streaming activity`,
      );

    const abortForIdle = (error: Error) => {
      if (!streamAbortController.signal.aborted) {
        streamAbortController.abort(error);
      }
      params.onIdleTimeout?.({ idleTimeoutMs, error });
    };

    const wrappedOptions = {
      ...options,
      signal: streamAbortController.signal,
    };

    const wrapStream = <T extends AsyncIterable<unknown>>(stream: T): T => {
      const originalAsyncIterator = stream[Symbol.asyncIterator]?.bind(stream);
      if (!originalAsyncIterator) {
        cleanupSourceSignal();
        return stream;
      }

      (stream as Record<symbol, unknown>)[Symbol.asyncIterator] = () => {
        const iterator = originalAsyncIterator();
        let idleTimer: NodeJS.Timeout | undefined;
        const clearIdleTimer = () => {
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
        };
        const cleanup = () => {
          clearIdleTimer();
          cleanupSourceSignal();
        };

        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          async next() {
            const nextPromise = iterator.next();
            let rejectIdle: ((err: Error) => void) | undefined;
            const timeoutPromise = new Promise<never>((_, reject) => {
              rejectIdle = reject;
              idleTimer = setTimeout(() => {
                idleTimer = undefined;
                const error = createIdleTimeoutError();
                abortForIdle(error);
                rejectIdle?.(error);
              }, idleTimeoutMs);
              idleTimer.unref?.();
            });

            try {
              const result = await Promise.race([nextPromise, timeoutPromise]);
              clearIdleTimer();
              if (result.done) {
                cleanup();
              }
              return result;
            } catch (error) {
              // Prevent unhandled rejections if the aborted underlying iterator settles later.
              void nextPromise.catch(() => {});
              cleanup();
              throw error;
            }
          },
          async return(value?: unknown) {
            cleanup();
            return iterator.return
              ? await iterator.return(value)
              : { value: undefined, done: true as const };
          },
          async throw(err?: unknown) {
            cleanup();
            if (iterator.throw) {
              return await iterator.throw(err);
            }
            throw err;
          },
        };
      };

      return stream;
    };

    let maybeStream: ReturnType<StreamFn>;
    try {
      maybeStream = params.baseStreamFn(model, context, wrappedOptions);
    } catch (error) {
      cleanupSourceSignal();
      throw error;
    }

    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      let createTimer: NodeJS.Timeout | undefined;
      const clearCreateTimer = () => {
        if (createTimer) {
          clearTimeout(createTimer);
          createTimer = undefined;
        }
      };
      const streamPromise = Promise.resolve(maybeStream);
      const createTimeoutPromise = new Promise<never>((_, reject) => {
        createTimer = setTimeout(() => {
          createTimer = undefined;
          const error = createIdleTimeoutError();
          abortForIdle(error);
          reject(error);
        }, idleTimeoutMs);
        createTimer.unref?.();
      });

      return Promise.race([streamPromise, createTimeoutPromise]).then(
        (stream) => {
          clearCreateTimer();
          return wrapStream(stream as AsyncIterable<unknown>);
        },
        (error) => {
          void streamPromise.catch(() => {});
          clearCreateTimer();
          cleanupSourceSignal();
          throw error;
        },
      ) as ReturnType<StreamFn>;
    }

    return wrapStream(maybeStream as AsyncIterable<unknown>) as ReturnType<StreamFn>;
  };
}
