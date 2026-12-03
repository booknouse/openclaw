import { estimateTokens } from "@mariozechner/pi-coding-agent";
import { emitAgentEvent } from "../infra/agent-events.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { beginCompaction, endCompaction } from "./compaction-status.js";
import type { EmbeddedPiSubscribeContext } from "./pi-embedded-subscribe.handlers.types.js";
import { getCompactionSafeguardRuntime } from "./pi-extensions/compaction-safeguard-runtime.js";
import { stripToolResultDetails } from "./session-transcript-repair.js";
import { makeZeroUsageSnapshot } from "./usage.js";

export function handleAutoCompactionStart(ctx: EmbeddedPiSubscribeContext) {
  ctx.state.compactionInFlight = true;
  const statusSessionId = ctx.params.session.sessionId ?? ctx.params.sessionId;
  if (statusSessionId) {
    beginCompaction(statusSessionId, ctx.params.sessionKey, `auto:${ctx.params.runId}`);
  }
  ctx.ensureCompactionPromise();
  ctx.log.debug(`embedded run compaction start: runId=${ctx.params.runId}`);
  emitAgentEvent({
    runId: ctx.params.runId,
    stream: "compaction",
    data: { phase: "start" },
  });
  void ctx.params.onAgentEvent?.({
    stream: "compaction",
    data: { phase: "start" },
  });

  // Run before_compaction plugin hook (fire-and-forget)
  const hookRunner = getGlobalHookRunner();
  if (hookRunner?.hasHooks("before_compaction")) {
    void hookRunner
      .runBeforeCompaction(
        {
          messageCount: ctx.params.session.messages?.length ?? 0,
          messages: ctx.params.session.messages,
          sessionFile: ctx.params.session.sessionFile,
        },
        {
          sessionKey: ctx.params.sessionKey,
        },
      )
      .catch((err) => {
        ctx.log.warn(`before_compaction hook failed: ${String(err)}`);
      });
  }
}

export function handleAutoCompactionEnd(
  ctx: EmbeddedPiSubscribeContext,
  evt: { willRetry?: unknown; result?: unknown; aborted?: unknown },
) {
  ctx.state.compactionInFlight = false;
  const willRetry = Boolean(evt.willRetry);
  // Increment counter whenever compaction actually produced a result,
  // regardless of willRetry.  Overflow-triggered compaction sets willRetry=true
  // (the framework retries the LLM request), but the compaction itself succeeded
  // and context was trimmed — the counter must reflect that.  (#38905)
  const hasResult = evt.result != null;
  const wasAborted = Boolean(evt.aborted);
  const failure = getCompactionSafeguardRuntime(ctx.params.session?.sessionManager)?.failure;
  if (failure?.code.startsWith("protected_context_")) {
    // Pi resumes after a cancelled compaction unless the enclosing run is stopped.
    // This callback aborts its provider guard before another long-context request.
    ctx.params.onCompactionBlocked?.(failure);
  }
  const outcome = failure
    ? "failed"
    : wasAborted
      ? "cancelled"
      : hasResult
        ? "succeeded"
        : "failed";
  const statusSessionId = ctx.params.session.sessionId ?? ctx.params.sessionId;
  if (statusSessionId) {
    endCompaction(statusSessionId, `auto:${ctx.params.runId}`, outcome);
  }
  if (hasResult && !wasAborted) {
    ctx.incrementCompactionCount?.();
  }
  if (willRetry) {
    ctx.noteCompactionRetry();
    ctx.resetForCompactionRetry();
    ctx.log.debug(`embedded run compaction retry: runId=${ctx.params.runId}`);
  } else {
    ctx.maybeResolveCompactionWait();
    if (hasResult && !wasAborted && !failure) {
      clearStaleAssistantUsageOnSessionMessages(ctx);
    }
  }
  if (hasResult && !wasAborted && !failure) {
    ctx.recordCompactionTokensAfter?.(estimateCompactionTokensAfter(ctx, evt.result));
  }
  emitAgentEvent({
    runId: ctx.params.runId,
    stream: "compaction",
    data: {
      phase: "end",
      willRetry,
      outcome,
      ...(failure ? { errorCode: failure.code, error: failure.message } : {}),
    },
  });
  void ctx.params.onAgentEvent?.({
    stream: "compaction",
    data: {
      phase: "end",
      willRetry,
      outcome,
      ...(failure ? { errorCode: failure.code, error: failure.message } : {}),
    },
  });

  // Run after_compaction plugin hook (fire-and-forget)
  if (!willRetry) {
    const hookRunnerEnd = getGlobalHookRunner();
    if (hookRunnerEnd?.hasHooks("after_compaction")) {
      void hookRunnerEnd
        .runAfterCompaction(
          {
            messageCount: ctx.params.session.messages?.length ?? 0,
            compactedCount: ctx.getCompactionCount(),
          },
          {},
        )
        .catch((err) => {
          ctx.log.warn(`after_compaction hook failed: ${String(err)}`);
        });
    }
  }
}

function clearStaleAssistantUsageOnSessionMessages(ctx: EmbeddedPiSubscribeContext): void {
  const messages = ctx.params.session.messages;
  if (!Array.isArray(messages)) {
    return;
  }
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const candidate = message as { role?: unknown; usage?: unknown };
    if (candidate.role !== "assistant") {
      continue;
    }
    // pi-coding-agent expects assistant usage to exist when computing context usage.
    // Reset stale snapshots to zeros instead of deleting the field.
    candidate.usage = makeZeroUsageSnapshot();
  }
}

function resolvePositiveTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function estimateCompactionTokensAfter(
  ctx: EmbeddedPiSubscribeContext,
  result: unknown,
): number | undefined {
  const resultRecord =
    result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
  const reportedTokensAfter = resolvePositiveTokens(resultRecord?.tokensAfter);
  if (reportedTokensAfter !== undefined) {
    return reportedTokensAfter;
  }
  const messages = ctx.params.session?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return undefined;
  }
  try {
    let estimated = 0;
    for (const message of stripToolResultDetails(messages)) {
      estimated += estimateTokens(message);
    }
    const tokensBefore = resolvePositiveTokens(resultRecord?.tokensBefore);
    if (tokensBefore !== undefined && estimated > tokensBefore) {
      return undefined;
    }
    return resolvePositiveTokens(estimated);
  } catch {
    return undefined;
  }
}
