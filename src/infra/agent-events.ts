import type { VerboseLevel } from "../auto-reply/thinking.js";

export type AgentEventStream = "lifecycle" | "tool" | "assistant" | "error" | (string & {});

export type AgentEventPayload = {
  runId: string;
  seq: number;
  stream: AgentEventStream;
  ts: number;
  data: Record<string, unknown>;
  sessionKey?: string;
};

export type AgentRunContext = {
  sessionKey?: string;
  verboseLevel?: VerboseLevel;
  isHeartbeat?: boolean;
  /** Whether control UI clients should receive chat/agent updates for this run. */
  isControlUiVisible?: boolean;
};

// Keep per-run counters so streams stay strictly monotonic per runId.
const seqByRun = new Map<string, number>();
const listeners = new Set<(evt: AgentEventPayload) => void>();
const runContextById = new Map<string, AgentRunContext>();
type AgentEvent = Omit<AgentEventPayload, "seq" | "ts">;
type ChatRunLifecycle = {
  sessionKey: string;
  signal: AbortSignal;
  error?: AgentEvent;
  ended: boolean;
  aborted: boolean;
};
const chatRunLifecycles = new Map<string, ChatRunLifecycle>();

// Pi emits agent_end before it decides to retry. Keep an attempt error private
// until chat dispatch has also finished its provider fallback and HTTP retries.
export function deferAgentRunErrors(runId: string, sessionKey: string, signal: AbortSignal) {
  const run: ChatRunLifecycle = { sessionKey, signal, ended: false, aborted: false };
  chatRunLifecycles.set(runId, run);
  return {
    get pendingError() {
      return signal.aborted ? undefined : run.error;
    },
    get ended() {
      return run.ended;
    },
    get aborted() {
      return run.aborted;
    },
    finish() {
      if (chatRunLifecycles.get(runId) === run) {
        chatRunLifecycles.delete(runId);
        if (run.error && !signal.aborted) {
          emitAgentEvent({ ...run.error, sessionKey: run.error.sessionKey ?? sessionKey });
        }
      }
    },
  };
}

export function registerAgentRunContext(runId: string, context: AgentRunContext) {
  if (!runId) {
    return;
  }
  const existing = runContextById.get(runId);
  if (!existing) {
    runContextById.set(runId, { ...context });
    return;
  }
  if (context.sessionKey && existing.sessionKey !== context.sessionKey) {
    existing.sessionKey = context.sessionKey;
  }
  if (context.verboseLevel && existing.verboseLevel !== context.verboseLevel) {
    existing.verboseLevel = context.verboseLevel;
  }
  if (context.isControlUiVisible !== undefined) {
    existing.isControlUiVisible = context.isControlUiVisible;
  }
  if (context.isHeartbeat !== undefined && existing.isHeartbeat !== context.isHeartbeat) {
    existing.isHeartbeat = context.isHeartbeat;
  }
}

export function getAgentRunContext(runId: string) {
  return runContextById.get(runId);
}

export function clearAgentRunContext(runId: string) {
  runContextById.delete(runId);
}

export function resetAgentRunContextForTest() {
  runContextById.clear();
}

export function emitAgentEvent(event: AgentEvent) {
  const owner = chatRunLifecycles.get(event.runId);
  const chat = !event.sessionKey || event.sessionKey === owner?.sessionKey ? owner : undefined;
  if (chat?.ended && chat.signal.aborted) {
    return;
  }
  if (chat?.error && event.stream === "lifecycle" && event.data.phase === "start") {
    event = { ...event, data: { ...event.data, retryAfterError: true } };
  }
  if (
    chat &&
    event.stream === "lifecycle" &&
    (event.data.phase === "end" || event.data.phase === "error")
  ) {
    if (chat.ended) {
      return;
    }
    if (event.data.phase === "error" && !chat.signal.aborted) {
      chat.error = event;
      return;
    }
    chat.error = undefined;
    chat.ended = true;
    chat.aborted = event.data.phase === "end" && event.data.aborted === true;
  }
  const nextSeq = (seqByRun.get(event.runId) ?? 0) + 1;
  seqByRun.set(event.runId, nextSeq);
  const context = runContextById.get(event.runId);
  const isControlUiVisible = context?.isControlUiVisible ?? true;
  const eventSessionKey =
    typeof event.sessionKey === "string" && event.sessionKey.trim() ? event.sessionKey : undefined;
  const sessionKey = isControlUiVisible ? (eventSessionKey ?? context?.sessionKey) : undefined;
  const enriched: AgentEventPayload = {
    ...event,
    sessionKey,
    seq: nextSeq,
    ts: Date.now(),
  };
  for (const listener of listeners) {
    try {
      listener(enriched);
    } catch {
      /* ignore */
    }
  }
}

export function onAgentEvent(listener: (evt: AgentEventPayload) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
