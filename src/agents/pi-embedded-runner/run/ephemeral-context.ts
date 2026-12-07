import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import type { Message } from "@mariozechner/pi-ai";

export const MAX_EPHEMERAL_CONTEXT_CHARS = 200_000;

export function normalizeEphemeralContext(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function formatEphemeralContextBlock(ephemeralContext: string): string {
  return `<ephemeral_context>\n${ephemeralContext}\n</ephemeral_context>`;
}

export function appendEphemeralContextToUserMessage<T extends AgentMessage | Message>(
  msg: T,
  block: string,
): T {
  const record = msg as unknown as Record<string, unknown>;
  const content = record.content;
  if (typeof content === "string") {
    return {
      ...record,
      content: content.length > 0 ? `${content}\n\n${block}` : block,
    } as unknown as T;
  }
  if (Array.isArray(content)) {
    return {
      ...record,
      content: [...content, { type: "text", text: `\n\n${block}` }],
    } as unknown as T;
  }
  return {
    ...record,
    content: [{ type: "text", text: block }],
  } as unknown as T;
}

function findLastUserMessageIndex(messages: readonly unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (entry && typeof entry === "object" && (entry as { role?: unknown }).role === "user") {
      return i;
    }
  }
  return -1;
}

/**
 * Attaches single-turn ephemeral context onto a shallow copy of the active
 * user turn inside streamFn right before LLM invocation. Persisted session
 * history, compaction inputs, and prompt prefixes before the active turn stay
 * untouched, preserving both prefix and intra-turn prompt cache hits.
 */
export function wrapStreamFnWithEphemeralContext(params: {
  baseStreamFn: StreamFn;
  ephemeralContext?: string;
}): StreamFn {
  const normalized = normalizeEphemeralContext(params.ephemeralContext);
  if (!normalized) {
    return params.baseStreamFn;
  }
  const block = formatEphemeralContextBlock(normalized);
  let pinnedUserMessage: unknown = undefined;

  return (model, context, options) => {
    const messages = context?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return params.baseStreamFn(model, context, options);
    }

    let targetIndex =
      pinnedUserMessage !== undefined ? messages.indexOf(pinnedUserMessage as never) : -1;
    if (targetIndex < 0) {
      targetIndex = findLastUserMessageIndex(messages);
      if (targetIndex < 0) {
        return params.baseStreamFn(model, context, options);
      }
      pinnedUserMessage = messages[targetIndex];
    }

    const nextMessages = messages.slice();
    nextMessages[targetIndex] = appendEphemeralContextToUserMessage(messages[targetIndex], block);
    return params.baseStreamFn(model, { ...context, messages: nextMessages }, options);
  };
}
