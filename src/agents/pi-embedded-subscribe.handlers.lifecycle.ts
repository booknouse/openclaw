import { emitAgentEvent } from "../infra/agent-events.js";
import { createInlineCodeState } from "../markdown/code-spans.js";
import {
  buildApiErrorObservationFields,
  buildTextObservationFields,
  sanitizeForConsole,
} from "./pi-embedded-error-observation.js";
import {
  classifyFailoverReason,
  formatAssistantErrorText,
  isLikelyContextOverflowError,
  isFailoverAssistantError,
} from "./pi-embedded-helpers.js";
import { isIncompleteTerminalToolUseTurn } from "./pi-embedded-runner/run/incomplete-turn.js";
import type { EmbeddedPiSubscribeContext } from "./pi-embedded-subscribe.handlers.types.js";
import { isAssistantMessage } from "./pi-embedded-utils.js";

export {
  handleAutoCompactionEnd,
  handleAutoCompactionStart,
} from "./pi-embedded-subscribe.handlers.compaction.js";

export function handleAgentStart(ctx: EmbeddedPiSubscribeContext) {
  ctx.log.debug(`embedded run agent start: runId=${ctx.params.runId}`);
  emitAgentEvent({
    runId: ctx.params.runId,
    stream: "lifecycle",
    data: {
      phase: "start",
      startedAt: Date.now(),
    },
  });
  void ctx.params.onAgentEvent?.({
    stream: "lifecycle",
    data: { phase: "start" },
  });
}

export function handleAgentEnd(ctx: EmbeddedPiSubscribeContext) {
  const lastAssistant = ctx.state.lastAssistant;
  const isError = isAssistantMessage(lastAssistant) && lastAssistant.stopReason === "error";

  if (isError && lastAssistant) {
    const friendlyError = formatAssistantErrorText(lastAssistant, {
      cfg: ctx.params.config,
      sessionKey: ctx.params.sessionKey,
      provider: lastAssistant.provider,
      model: lastAssistant.model,
    });
    const rawError = lastAssistant.errorMessage?.trim();
    const failoverReason = classifyFailoverReason(rawError ?? "");
    const errorText = (friendlyError || lastAssistant.errorMessage || "LLM request failed.").trim();
    const observedError = buildApiErrorObservationFields(rawError);
    const safeErrorText =
      buildTextObservationFields(errorText).textPreview ?? "LLM request failed.";
    const safeRunId = sanitizeForConsole(ctx.params.runId) ?? "-";
    const safeModel = sanitizeForConsole(lastAssistant.model) ?? "unknown";
    const safeProvider = sanitizeForConsole(lastAssistant.provider) ?? "unknown";
    ctx.log.warn("embedded run agent end", {
      event: "embedded_run_agent_end",
      tags: ["error_handling", "lifecycle", "agent_end", "assistant_error"],
      runId: ctx.params.runId,
      isError: true,
      error: safeErrorText,
      failoverReason,
      model: lastAssistant.model,
      provider: lastAssistant.provider,
      ...observedError,
      consoleMessage: `embedded run agent end: runId=${safeRunId} isError=true model=${safeModel} provider=${safeProvider} error=${safeErrorText}`,
    });
    // SDK agent_end precedes its auto-compaction check. Keep the request linked
    // while the outer runner owns overflow recovery and the eventual terminal event.
    const phase = isLikelyContextOverflowError(rawError ?? "")
      ? "recovering"
      : ctx.params.deferModelFallbackErrors && isFailoverAssistantError(lastAssistant)
        ? "model_fallback"
        : "error";
    emitAgentEvent({
      runId: ctx.params.runId,
      stream: "lifecycle",
      data: {
        phase,
        error: safeErrorText,
        ...(phase === "error" ? { endedAt: Date.now() } : {}),
      },
    });
    void ctx.params.onAgentEvent?.({
      stream: "lifecycle",
      data: {
        phase,
        error: safeErrorText,
      },
    });
  } else if (ctx.params.isRunAborted?.()) {
    const timedOut = ctx.params.isRunTimedOut?.() === true;
    const stopReason = timedOut ? "timeout" : "aborted";
    ctx.log.debug(
      `embedded run agent end: runId=${ctx.params.runId} aborted=true stopReason=${stopReason}`,
    );
    emitAgentEvent({
      runId: ctx.params.runId,
      stream: "lifecycle",
      data: {
        phase: "end",
        aborted: true,
        stopReason,
        endedAt: Date.now(),
      },
    });
    void ctx.params.onAgentEvent?.({
      stream: "lifecycle",
      data: { phase: "end", aborted: true, stopReason },
    });
  } else {
    const hadDeterministicSideEffect =
      ctx.state.deterministicApprovalPromptSent ||
      (ctx.state.messagingToolSentTexts?.length ?? 0) > 0 ||
      (ctx.state.messagingToolSentMediaUrls?.length ?? 0) > 0;
    const incompleteTerminalToolUse =
      isAssistantMessage(lastAssistant) &&
      isIncompleteTerminalToolUseTurn({ lastAssistant }) &&
      !hadDeterministicSideEffect &&
      ctx.params.isRunYielded?.() !== true &&
      ctx.params.hasClientToolCall?.() !== true;

    if (incompleteTerminalToolUse) {
      // Tool-use terminal guard: when the last assistant message ended with a
      // tool-call stop reason, the turn is incomplete even when pre-tool text
      // exists — mark as abandoned so lifecycle consumers do not treat an
      // interrupted tool chain as a clean completion. (#76477)
      ctx.log.warn(
        `embedded run agent end: runId=${ctx.params.runId} incompleteToolUse=true stopReason=toolUse`,
      );
      emitAgentEvent({
        runId: ctx.params.runId,
        stream: "lifecycle",
        data: {
          phase: "end",
          livenessState: "abandoned",
          replayInvalid: true,
          stopReason: "toolUse",
          endedAt: Date.now(),
        },
      });
      void ctx.params.onAgentEvent?.({
        stream: "lifecycle",
        data: {
          phase: "end",
          livenessState: "abandoned",
          replayInvalid: true,
          stopReason: "toolUse",
        },
      });
    } else {
      ctx.log.debug(`embedded run agent end: runId=${ctx.params.runId} isError=${isError}`);
      emitAgentEvent({
        runId: ctx.params.runId,
        stream: "lifecycle",
        data: {
          phase: "end",
          endedAt: Date.now(),
        },
      });
      void ctx.params.onAgentEvent?.({
        stream: "lifecycle",
        data: { phase: "end" },
      });
    }
  }

  ctx.flushBlockReplyBuffer();
  // Flush the reply pipeline so the response reaches the channel before
  // compaction wait blocks the run.  This mirrors the pattern used by
  // handleToolExecutionStart and ensures delivery is not held hostage to
  // long-running compaction (#35074).
  void ctx.params.onBlockReplyFlush?.();

  ctx.state.blockState.thinking = false;
  ctx.state.blockState.final = false;
  ctx.state.blockState.inlineCode = createInlineCodeState();

  if (ctx.state.pendingCompactionRetry > 0) {
    ctx.resolveCompactionRetry();
  } else {
    ctx.maybeResolveCompactionWait();
  }
}
