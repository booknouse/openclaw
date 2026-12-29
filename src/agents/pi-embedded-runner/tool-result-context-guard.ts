import type { AgentMessage } from "@mariozechner/pi-agent-core";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE,
  type MessageCharEstimateCache,
  createMessageCharEstimateCache,
  estimateContextChars,
  estimateMessageCharsCached,
  getToolResultText,
  invalidateMessageCharsCacheEntry,
  isToolResultMessage,
} from "./tool-result-char-estimator.js";

// Keep a conservative input budget to absorb tokenizer variance and provider framing overhead.
const CONTEXT_INPUT_HEADROOM_RATIO = 0.75;
// When compaction triggers, batch-free historical tool results down to this fraction of budget
// so subsequent tool steps preserve prompt cache stability instead of mutating the prefix every step.
const CONTEXT_COMPACTION_TARGET_RATIO = 0.75;
const SINGLE_TOOL_RESULT_CONTEXT_SHARE = 0.5;
const MAX_STICKY_WATERMARKS = 1_024;

export const CONTEXT_LIMIT_TRUNCATION_NOTICE = "[truncated: output exceeded context limit]";
const CONTEXT_LIMIT_TRUNCATION_SUFFIX = `\n${CONTEXT_LIMIT_TRUNCATION_NOTICE}`;

export const PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER =
  "[compacted: tool output removed to free context]";

const COMPACTED_PLACEHOLDER_ESTIMATED_CHARS = Math.max(
  PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER.length,
  Math.ceil(
    PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER.length *
      (CHARS_PER_TOKEN_ESTIMATE / TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE),
  ),
);

const stickyCompactionWatermarks = new Map<string, string>();

function getStickyCompactionWatermark(key?: string): string | undefined {
  if (!key) {
    return undefined;
  }
  const value = stickyCompactionWatermarks.get(key);
  if (value !== undefined) {
    stickyCompactionWatermarks.delete(key);
    stickyCompactionWatermarks.set(key, value);
  }
  return value;
}

function setStickyCompactionWatermark(
  key: string | undefined,
  toolResultId: string | undefined,
): void {
  if (!key || !toolResultId) {
    return;
  }
  stickyCompactionWatermarks.delete(key);
  stickyCompactionWatermarks.set(key, toolResultId);
  while (stickyCompactionWatermarks.size > MAX_STICKY_WATERMARKS) {
    const oldestKey = stickyCompactionWatermarks.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    stickyCompactionWatermarks.delete(oldestKey);
  }
}

export function clearToolResultContextGuardWatermark(stickyCacheKey?: string): void {
  if (stickyCacheKey === undefined) {
    stickyCompactionWatermarks.clear();
    return;
  }
  stickyCompactionWatermarks.delete(stickyCacheKey);
}

function getToolResultId(msg: AgentMessage): string | undefined {
  if (!isToolResultMessage(msg)) {
    return undefined;
  }
  const record = msg as unknown as { toolCallId?: unknown; tool_call_id?: unknown };
  const raw =
    typeof record.toolCallId === "string"
      ? record.toolCallId
      : typeof record.tool_call_id === "string"
        ? record.tool_call_id
        : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveProtectedStartIndex(messages: AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      return i + 1;
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isToolResultMessage(messages[i])) {
      return i;
    }
  }
  return messages.length;
}

type GuardableTransformContext = (
  messages: AgentMessage[],
  signal: AbortSignal,
) => AgentMessage[] | Promise<AgentMessage[]>;

type GuardableAgent = object;

type GuardableAgentRecord = {
  transformContext?: GuardableTransformContext;
};

function truncateTextToBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }

  if (maxChars <= 0) {
    return CONTEXT_LIMIT_TRUNCATION_NOTICE;
  }

  const bodyBudget = Math.max(0, maxChars - CONTEXT_LIMIT_TRUNCATION_SUFFIX.length);
  if (bodyBudget <= 0) {
    return CONTEXT_LIMIT_TRUNCATION_NOTICE;
  }

  let cutPoint = bodyBudget;
  const newline = text.lastIndexOf("\n", bodyBudget);
  if (newline > bodyBudget * 0.7) {
    cutPoint = newline;
  }

  return text.slice(0, cutPoint) + CONTEXT_LIMIT_TRUNCATION_SUFFIX;
}

function replaceToolResultText(msg: AgentMessage, text: string): AgentMessage {
  const content = (msg as { content?: unknown }).content;
  const replacementContent =
    typeof content === "string" || content === undefined ? text : [{ type: "text", text }];

  const sourceRecord = msg as unknown as Record<string, unknown>;
  const { details: _details, ...rest } = sourceRecord;
  return {
    ...rest,
    content: replacementContent,
  } as AgentMessage;
}

function truncateToolResultToChars(
  msg: AgentMessage,
  maxChars: number,
  cache: MessageCharEstimateCache,
): AgentMessage {
  if (!isToolResultMessage(msg)) {
    return msg;
  }

  const estimatedChars = estimateMessageCharsCached(msg, cache);
  if (estimatedChars <= maxChars) {
    return msg;
  }

  const rawText = getToolResultText(msg);
  if (!rawText) {
    return replaceToolResultText(msg, CONTEXT_LIMIT_TRUNCATION_NOTICE);
  }

  const truncatedText = truncateTextToBudget(rawText, maxChars);
  return replaceToolResultText(msg, truncatedText);
}

function compactSingleToolResultInPlace(
  msg: AgentMessage,
  cache: MessageCharEstimateCache,
): number {
  if (!isToolResultMessage(msg)) {
    return 0;
  }

  const before = estimateMessageCharsCached(msg, cache);
  if (before <= COMPACTED_PLACEHOLDER_ESTIMATED_CHARS) {
    return 0;
  }

  const compacted = replaceToolResultText(msg, PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  applyMessageMutationInPlace(msg, compacted, cache);
  const after = estimateMessageCharsCached(msg, cache);
  return after < before ? before - after : 0;
}

export type ToolResultContextGuardCompactionEvent = {
  compactedCount: number;
  freedChars: number;
  watermarkAdvanced: boolean;
};

function replayStickyWatermarkInPlace(params: {
  messages: AgentMessage[];
  protectedStartIndex: number;
  stickyCacheKey?: string;
  cache: MessageCharEstimateCache;
}): { freedChars: number; watermarkIndex: number } {
  const { messages, protectedStartIndex, stickyCacheKey, cache } = params;
  const priorWatermark = getStickyCompactionWatermark(stickyCacheKey);
  if (!priorWatermark) {
    return { freedChars: 0, watermarkIndex: -1 };
  }
  let watermarkIndex = -1;
  for (let i = 0; i < protectedStartIndex; i++) {
    if (getToolResultId(messages[i]) === priorWatermark) {
      watermarkIndex = i;
      break;
    }
  }
  if (watermarkIndex < 0) {
    clearToolResultContextGuardWatermark(stickyCacheKey);
    return { freedChars: 0, watermarkIndex: -1 };
  }
  let freedChars = 0;
  for (let i = 0; i <= watermarkIndex; i++) {
    freedChars += compactSingleToolResultInPlace(messages[i], cache);
  }
  return { freedChars, watermarkIndex };
}

function compactExistingToolResultsInPlace(params: {
  messages: AgentMessage[];
  currentChars: number;
  contextBudgetChars: number;
  compactionTargetChars: number;
  protectedStartIndex: number;
  startIndex: number;
  stickyCacheKey?: string;
  cache: MessageCharEstimateCache;
  onCompact?: (event: ToolResultContextGuardCompactionEvent) => void;
}): number {
  const {
    messages,
    contextBudgetChars,
    compactionTargetChars,
    protectedStartIndex,
    startIndex,
    stickyCacheKey,
    cache,
    onCompact,
  } = params;
  let remainingChars = params.currentChars;
  if (remainingChars <= contextBudgetChars) {
    return 0;
  }

  let reduced = 0;
  let newlyCompactedCount = 0;

  // Batch-compact historical tool results oldest-first down to compactionTargetChars
  // so subsequent tool steps stay under budget without mutating the prompt prefix every step.
  let lastHistoricalCompactedId: string | undefined;
  for (let i = startIndex; i < protectedStartIndex; i++) {
    if (remainingChars <= compactionTargetChars) {
      break;
    }
    const msg = messages[i];
    const freed = compactSingleToolResultInPlace(msg, cache);
    if (freed > 0) {
      reduced += freed;
      newlyCompactedCount += 1;
      remainingChars -= freed;
      const id = getToolResultId(msg);
      if (id) {
        lastHistoricalCompactedId = id;
      }
    }
  }

  if (lastHistoricalCompactedId) {
    setStickyCompactionWatermark(stickyCacheKey, lastHistoricalCompactedId);
  }

  // Protect the latest step's tool outputs from extra hysteresis compaction; only compact them
  // when strictly required to stay under the hard context budget.
  for (let i = protectedStartIndex; i < messages.length; i++) {
    if (remainingChars <= contextBudgetChars) {
      break;
    }
    const freed = compactSingleToolResultInPlace(messages[i], cache);
    if (freed > 0) {
      reduced += freed;
      newlyCompactedCount += 1;
      remainingChars -= freed;
    }
  }

  if (newlyCompactedCount > 0) {
    onCompact?.({
      compactedCount: newlyCompactedCount,
      freedChars: reduced,
      watermarkAdvanced: Boolean(lastHistoricalCompactedId),
    });
  }

  return reduced;
}

function applyMessageMutationInPlace(
  target: AgentMessage,
  source: AgentMessage,
  cache?: MessageCharEstimateCache,
): void {
  if (target === source) {
    return;
  }

  const targetRecord = target as unknown as Record<string, unknown>;
  const sourceRecord = source as unknown as Record<string, unknown>;
  for (const key of Object.keys(targetRecord)) {
    if (!(key in sourceRecord)) {
      delete targetRecord[key];
    }
  }
  Object.assign(targetRecord, sourceRecord);
  if (cache) {
    invalidateMessageCharsCacheEntry(cache, target);
  }
}

function enforceToolResultContextBudgetInPlace(params: {
  messages: AgentMessage[];
  contextBudgetChars: number;
  compactionTargetChars: number;
  maxSingleToolResultChars: number;
  stickyCacheKey?: string;
  onCompact?: (event: ToolResultContextGuardCompactionEvent) => void;
}): void {
  const {
    messages,
    contextBudgetChars,
    compactionTargetChars,
    maxSingleToolResultChars,
    stickyCacheKey,
    onCompact,
  } = params;
  const estimateCache = createMessageCharEstimateCache();

  // Ensure each tool result has an upper bound before considering total context usage.
  for (const message of messages) {
    if (!isToolResultMessage(message)) {
      continue;
    }
    const truncated = truncateToolResultToChars(message, maxSingleToolResultChars, estimateCache);
    applyMessageMutationInPlace(message, truncated, estimateCache);
  }

  const protectedStartIndex = resolveProtectedStartIndex(messages);
  // Always replay an existing session compaction watermark before checking budget so
  // disk reloads keep a shrink-only, byte-identical prefix across turns.
  const { watermarkIndex } = replayStickyWatermarkInPlace({
    messages,
    protectedStartIndex,
    stickyCacheKey,
    cache: estimateCache,
  });

  const currentChars = estimateContextChars(messages, estimateCache);
  if (currentChars <= contextBudgetChars) {
    return;
  }

  // Compact oldest tool outputs first with hysteresis headroom until back safely under budget.
  compactExistingToolResultsInPlace({
    messages,
    currentChars,
    contextBudgetChars,
    compactionTargetChars,
    protectedStartIndex,
    startIndex: watermarkIndex >= 0 ? watermarkIndex + 1 : 0,
    stickyCacheKey,
    cache: estimateCache,
    onCompact,
  });
}

export function installToolResultContextGuard(params: {
  agent: GuardableAgent;
  contextWindowTokens: number;
  stickyCacheKey?: string;
  onCompact?: (event: ToolResultContextGuardCompactionEvent) => void;
}): () => void {
  const contextWindowTokens = Math.max(1, Math.floor(params.contextWindowTokens));
  const contextBudgetChars = Math.max(
    1_024,
    Math.floor(contextWindowTokens * CHARS_PER_TOKEN_ESTIMATE * CONTEXT_INPUT_HEADROOM_RATIO),
  );
  const compactionTargetChars = Math.max(
    1_024,
    Math.floor(contextBudgetChars * CONTEXT_COMPACTION_TARGET_RATIO),
  );
  const maxSingleToolResultChars = Math.max(
    1_024,
    Math.floor(
      contextWindowTokens * TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE * SINGLE_TOOL_RESULT_CONTEXT_SHARE,
    ),
  );
  const stickyCacheKey = params.stickyCacheKey?.trim() || undefined;
  const onCompact = params.onCompact;

  // Agent.transformContext is private in pi-coding-agent, so access it via a
  // narrow runtime view to keep callsites type-safe while preserving behavior.
  const mutableAgent = params.agent as GuardableAgentRecord;
  const originalTransformContext = mutableAgent.transformContext;

  mutableAgent.transformContext = (async (messages: AgentMessage[], signal: AbortSignal) => {
    const transformed = originalTransformContext
      ? await originalTransformContext.call(mutableAgent, messages, signal)
      : messages;

    const contextMessages = Array.isArray(transformed) ? transformed : messages;
    enforceToolResultContextBudgetInPlace({
      messages: contextMessages,
      contextBudgetChars,
      compactionTargetChars,
      maxSingleToolResultChars,
      stickyCacheKey,
      onCompact,
    });

    return contextMessages;
  }) as GuardableTransformContext;

  return () => {
    mutableAgent.transformContext = originalTransformContext;
  };
}
