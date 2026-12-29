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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendResponsesWireEphemeralContext(payload: unknown, block: string): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.input)) {
    return payload;
  }
  return {
    ...payload,
    input: [
      ...payload.input,
      {
        role: "user",
        content: [{ type: "input_text", text: block }],
      },
    ],
  };
}

/**
 * Attaches single-turn ephemeral context right before LLM invocation without
 * persisting it to session history.
 *
 * For `openai-responses`, appends a standalone wire item at the absolute tail
 * of `payload.input` inside `onPayload` (after outer wrappers such as
 * `memory-turn-tail`), keeping all user turns byte-identical across active and
 * historical replay so prefix prompt caches stay intact across turns.
 *
 * For other APIs, falls back to attaching onto a shallow copy of the pinned
 * active user message.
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
  let injectedIncrementalResponses = false;

  return (model, context, options) => {
    const messages = context?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return params.baseStreamFn(model, context, options);
    }

    if (model.api === "openai-responses") {
      const previous = options?.onPayload;
      return params.baseStreamFn(model, context, {
        ...options,
        onPayload(payload, currentModel) {
          const replacement = previous?.(payload, currentModel);
          const apply = (value: unknown) => {
            if (!isRecord(value) || !Array.isArray(value.input)) {
              return value;
            }
            if (value.previous_response_id != null) {
              if (injectedIncrementalResponses) {
                return value;
              }
              injectedIncrementalResponses = true;
            }
            return appendResponsesWireEphemeralContext(value, block);
          };
          return isRecord(replacement) && typeof replacement.then === "function"
            ? Promise.resolve(replacement).then((resolved) => apply(resolved ?? payload))
            : apply(replacement ?? payload);
        },
      });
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
