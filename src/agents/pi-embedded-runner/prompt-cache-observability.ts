import crypto from "node:crypto";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { OpenClawConfig } from "../../config/config.js";
import {
  derivePromptTokens,
  normalizeUsage,
  type NormalizedUsage,
  type UsageLike,
} from "../usage.js";
import { resolveCacheRetention } from "./anthropic-stream-wrappers.js";

export type PromptCacheChangeCode =
  | "cacheRetention"
  | "contextGuard"
  | "memoryTurnTail"
  | "midTurn"
  | "model"
  | "streamStrategy"
  | "systemPrompt"
  | "thinking"
  | "tools"
  | "transport";

export type PromptCacheChange = {
  code: PromptCacheChangeCode;
  detail: string;
};

export type PromptCacheSnapshot = {
  provider: string;
  modelId: string;
  modelApi?: string | null;
  cacheRetention?: "none" | "short" | "long";
  thinkLevel?: string;
  streamStrategy: string;
  transport?: string;
  systemPromptDigest: string;
  toolDigest: string;
  toolCount: number;
  toolNames: string[];
};

export type PromptCacheObservationStart = {
  snapshot: PromptCacheSnapshot;
  changes: PromptCacheChange[] | null;
  previousCacheRead: number | null;
};

export type PromptCacheBreak = {
  previousCacheRead: number;
  cacheRead: number;
  changes: PromptCacheChange[] | null;
};

type PromptCacheTracker = {
  snapshot: PromptCacheSnapshot;
  lastCacheRead: number | null;
  pendingChanges: PromptCacheChange[] | null;
};

const trackers = new Map<string, PromptCacheTracker>();
const MAX_TRACKERS = 512;

const MIN_CACHE_BREAK_TOKEN_DROP = 1_000;
const MAX_STABLE_CACHE_READ_RATIO = 0.95;

function digestText(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function buildTrackerKey(params: { sessionKey?: string; sessionId: string }): string {
  return params.sessionKey?.trim() || params.sessionId;
}

function buildToolDigest(toolNames: string[]): string {
  // Treat diagnostics as set-stable here: order changes alone should not look
  // like a real cache break when the same tool set is still present.
  return digestText(JSON.stringify([...toolNames].toSorted()));
}

function setTracker(key: string, tracker: PromptCacheTracker): void {
  if (trackers.has(key)) {
    trackers.delete(key);
  } else if (trackers.size >= MAX_TRACKERS) {
    const oldestKey = trackers.keys().next().value;
    if (typeof oldestKey === "string") {
      trackers.delete(oldestKey);
    }
  }
  trackers.set(key, tracker);
}

function isMeaningfulCacheReadDrop(previousCacheRead: number, nextCacheRead: number): boolean {
  if (previousCacheRead <= 0) {
    return false;
  }
  const tokenDrop = previousCacheRead - nextCacheRead;
  return (
    nextCacheRead < previousCacheRead * MAX_STABLE_CACHE_READ_RATIO &&
    tokenDrop >= MIN_CACHE_BREAK_TOKEN_DROP
  );
}

function diffSnapshots(
  previous: PromptCacheSnapshot,
  next: PromptCacheSnapshot,
): PromptCacheChange[] | null {
  const changes: PromptCacheChange[] = [];
  if (previous.provider !== next.provider || previous.modelId !== next.modelId) {
    changes.push({
      code: "model",
      detail: `${previous.provider}/${previous.modelId} -> ${next.provider}/${next.modelId}`,
    });
  } else if ((previous.modelApi ?? null) !== (next.modelApi ?? null)) {
    changes.push({
      code: "model",
      detail: `${previous.modelApi ?? "unknown"} -> ${next.modelApi ?? "unknown"}`,
    });
  }
  if (previous.cacheRetention !== next.cacheRetention) {
    changes.push({
      code: "cacheRetention",
      detail: `${previous.cacheRetention ?? "default"} -> ${next.cacheRetention ?? "default"}`,
    });
  }
  if (previous.thinkLevel !== next.thinkLevel) {
    changes.push({
      code: "thinking",
      detail: `${previous.thinkLevel ?? "default"} -> ${next.thinkLevel ?? "default"}`,
    });
  }
  if (previous.transport !== next.transport) {
    changes.push({
      code: "transport",
      detail: `${previous.transport ?? "default"} -> ${next.transport ?? "default"}`,
    });
  }
  if (previous.streamStrategy !== next.streamStrategy) {
    changes.push({
      code: "streamStrategy",
      detail: `${previous.streamStrategy} -> ${next.streamStrategy}`,
    });
  }
  if (previous.systemPromptDigest !== next.systemPromptDigest) {
    changes.push({
      code: "systemPrompt",
      detail: "system prompt digest changed",
    });
  }
  if (previous.toolDigest !== next.toolDigest) {
    changes.push({
      code: "tools",
      detail:
        previous.toolCount === next.toolCount
          ? "tool set changed with same count"
          : `${previous.toolCount} -> ${next.toolCount} tools`,
    });
  }
  return changes.length > 0 ? changes : null;
}

export function collectPromptCacheToolNames(tools: Array<{ name?: string }>): string[] {
  return tools.map((tool) => tool.name?.trim()).filter((name): name is string => Boolean(name));
}

export function resolveObservedCacheRetention(params: {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  modelApi?: string | null;
  supportsPromptCacheKey?: boolean;
  agentId?: string;
  streamParams?: Record<string, unknown>;
}): "none" | "short" | "long" | undefined {
  const modelKey = `${params.provider}/${params.modelId}`;
  const globalParams = params.cfg?.agents?.defaults?.models?.[modelKey]?.params;
  const agentParams =
    params.agentId && params.cfg?.agents?.list
      ? params.cfg.agents.list.find((agent) => agent.id === params.agentId)?.params
      : undefined;
  const merged: Record<string, unknown> = {};
  if (globalParams) {
    Object.assign(merged, globalParams);
  }
  if (agentParams) {
    Object.assign(merged, agentParams);
  }
  if (params.streamParams) {
    for (const [key, value] of Object.entries(params.streamParams)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  return resolveCacheRetention(
    Object.keys(merged).length > 0 ? merged : undefined,
    params.provider,
    params.modelApi ?? undefined,
    params.supportsPromptCacheKey,
  );
}

/**
 * Extracts per-call `cacheRead` values for non-zero prompt calls in an attempt's
 * new assistant messages. Trailing aborted/error calls with zero prompt tokens
 * are ignored so aborts do not masquerade as prompt-cache drops.
 */
export function extractAttemptCacheReadSequence(messages: readonly AgentMessage[]): number[] {
  const reads: number[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object" || message.role !== "assistant") {
      continue;
    }
    const rawUsage = (message as { usage?: UsageLike }).usage;
    const normalized = normalizeUsage(rawUsage);
    if (!normalized || derivePromptTokens(normalized) === undefined) {
      continue;
    }
    const cacheRead = normalized.cacheRead;
    if (typeof cacheRead === "number" && Number.isFinite(cacheRead)) {
      reads.push(cacheRead);
    }
  }
  return reads;
}

export function beginPromptCacheObservation(params: {
  sessionId: string;
  sessionKey?: string;
  provider: string;
  modelId: string;
  modelApi?: string | null;
  cacheRetention?: "none" | "short" | "long";
  thinkLevel?: string;
  streamStrategy: string;
  transport?: string;
  systemPrompt: string;
  toolNames: string[];
}): PromptCacheObservationStart {
  const key = buildTrackerKey(params);
  const snapshot: PromptCacheSnapshot = {
    provider: params.provider,
    modelId: params.modelId,
    modelApi: params.modelApi,
    cacheRetention: params.cacheRetention,
    thinkLevel: params.thinkLevel,
    streamStrategy: params.streamStrategy,
    transport: params.transport,
    systemPromptDigest: digestText(params.systemPrompt),
    toolDigest: buildToolDigest(params.toolNames),
    toolCount: params.toolNames.length,
    toolNames: [...params.toolNames],
  };
  const previous = trackers.get(key);
  const changes = previous ? diffSnapshots(previous.snapshot, snapshot) : null;
  setTracker(key, {
    snapshot,
    lastCacheRead: previous?.lastCacheRead ?? null,
    pendingChanges: changes,
  });
  return {
    snapshot,
    changes,
    previousCacheRead: previous?.lastCacheRead ?? null,
  };
}

export function completePromptCacheObservation(params: {
  sessionId: string;
  sessionKey?: string;
  usage?: NormalizedUsage;
  /** Per-call cacheRead sequence produced during this attempt, in chronological order. */
  callCacheReads?: readonly number[];
  /** True when compaction rebuilt session context during this attempt. */
  compactionOccurred?: boolean;
  /** Runtime prefix mutations detected during this attempt (e.g. memory-turn-tail reset, context guard). */
  runtimeChanges?: readonly PromptCacheChange[];
}): PromptCacheBreak | null {
  const key = buildTrackerKey(params);
  const tracker = trackers.get(key);
  if (!tracker) {
    return null;
  }

  const validSequence = (params.callCacheReads ?? []).filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  const fallbackCacheRead = params.usage?.cacheRead;
  const hasFallbackCacheRead =
    typeof fallbackCacheRead === "number" && Number.isFinite(fallbackCacheRead);

  if (validSequence.length === 0 && !hasFallbackCacheRead) {
    tracker.pendingChanges = null;
    return null;
  }

  const firstCallCacheRead = validSequence.length > 0 ? validSequence[0] : fallbackCacheRead!;
  const lastCallCacheRead =
    validSequence.length > 0 ? validSequence[validSequence.length - 1] : fallbackCacheRead!;

  const previousCacheRead = tracker.lastCacheRead;
  tracker.lastCacheRead = lastCallCacheRead;
  const pendingChanges = tracker.pendingChanges;
  tracker.pendingChanges = null;

  if (params.compactionOccurred) {
    return null;
  }

  const runtimeChanges =
    params.runtimeChanges && params.runtimeChanges.length > 0 ? [...params.runtimeChanges] : [];

  // 1. Cross-turn check against the first call of this attempt.
  if (
    previousCacheRead != null &&
    isMeaningfulCacheReadDrop(previousCacheRead, firstCallCacheRead)
  ) {
    const combinedChanges = [...(pendingChanges ?? []), ...runtimeChanges];
    return {
      previousCacheRead,
      cacheRead: firstCallCacheRead,
      changes: combinedChanges.length > 0 ? combinedChanges : null,
    };
  }

  // 2. Within-attempt check across consecutive tool-loop calls.
  for (let i = 1; i < validSequence.length; i += 1) {
    const prevStep = validSequence[i - 1];
    const nextStep = validSequence[i];
    if (isMeaningfulCacheReadDrop(prevStep, nextStep)) {
      return {
        previousCacheRead: prevStep,
        cacheRead: nextStep,
        changes: [
          {
            code: "midTurn",
            detail: `call ${i} -> ${i + 1} within attempt`,
          },
          ...runtimeChanges,
        ],
      };
    }
  }

  return null;
}

export function resetPromptCacheObservabilityForTest(): void {
  trackers.clear();
}
