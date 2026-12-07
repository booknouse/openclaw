import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context, Model } from "@mariozechner/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
  formatEphemeralContextBlock,
  wrapStreamFnWithEphemeralContext,
} from "./ephemeral-context.js";

const FAKE_MODEL = {
  id: "test-model",
  api: "openai-responses",
} as unknown as Model<"openai-responses">;

describe("wrapStreamFnWithEphemeralContext", () => {
  it("returns baseStreamFn untouched when ephemeralContext is empty", () => {
    const base = vi.fn() as unknown as StreamFn;
    expect(wrapStreamFnWithEphemeralContext({ baseStreamFn: base, ephemeralContext: "   " })).toBe(
      base,
    );
    expect(wrapStreamFnWithEphemeralContext({ baseStreamFn: base })).toBe(base);
  });

  it("attaches ephemeral context to a shallow copy of the active user message without mutating input", () => {
    const observedContexts: Context[] = [];
    const base = vi.fn((_model, context) => {
      observedContexts.push(context);
      return {} as ReturnType<StreamFn>;
    }) as unknown as StreamFn;

    const wrapped = wrapStreamFnWithEphemeralContext({
      baseStreamFn: base,
      ephemeralContext: "FeengX KiCad page state",
    });

    const priorUser = { role: "user", content: "earlier turn", timestamp: 1 };
    const priorAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      timestamp: 2,
    };
    const activeUser = { role: "user", content: "move U1 left", timestamp: 3 };
    const originalMessages = [priorUser, priorAssistant, activeUser];

    void wrapped(FAKE_MODEL, { messages: originalMessages } as unknown as Context, undefined);

    // Original array & message objects remain completely untouched (not persisted to JSONL).
    expect(activeUser.content).toBe("move U1 left");
    expect(priorUser.content).toBe("earlier turn");

    const sentMessages = observedContexts[0]?.messages ?? [];
    expect(sentMessages[0]).toBe(priorUser);
    expect(sentMessages[1]).toBe(priorAssistant);
    expect(sentMessages[2]).not.toBe(activeUser);
    expect(sentMessages[2]?.content).toBe(
      `move U1 left\n\n${formatEphemeralContextBlock("FeengX KiCad page state")}`,
    );
  });

  it("pins the active user message across intra-turn tool loops and handles content arrays", () => {
    const observedContexts: Context[] = [];
    const base = vi.fn((_model, context) => {
      observedContexts.push(context);
      return {} as ReturnType<StreamFn>;
    }) as unknown as StreamFn;

    const wrapped = wrapStreamFnWithEphemeralContext({
      baseStreamFn: base,
      ephemeralContext: "page-meta-v1",
    });

    const activeUser = {
      role: "user",
      content: [{ type: "text", text: "analyze board" }],
      timestamp: 10,
    };
    const toolCall = {
      role: "assistant",
      content: [{ type: "text", text: "running" }],
      timestamp: 11,
    };
    const toolResult = {
      role: "toolResult",
      content: [{ type: "text", text: "done" }],
      timestamp: 12,
    };
    const steeringUser = { role: "user", content: "also check L2", timestamp: 13 };

    // Call 1: initial turn prompt
    void wrapped(FAKE_MODEL, { messages: [activeUser] } as unknown as Context, undefined);
    // Call 2: tool loop + mid-turn steering user message — keeps pinned index so prefix cache stays intact
    void wrapped(
      FAKE_MODEL,
      { messages: [activeUser, toolCall, toolResult, steeringUser] } as unknown as Context,
      undefined,
    );

    expect(activeUser.content).toHaveLength(1);
    const call1User = observedContexts[0]?.messages[0];
    const call2User = observedContexts[1]?.messages[0];
    const call2Steering = observedContexts[1]?.messages[3];
    expect(call1User?.content).toEqual([
      { type: "text", text: "analyze board" },
      { type: "text", text: `\n\n${formatEphemeralContextBlock("page-meta-v1")}` },
    ]);
    expect(call2User?.content).toEqual(call1User?.content);
    expect(call2Steering).toBe(steeringUser);

    // Call 3: if compaction replaces message objects, re-anchor safely to latest user message
    const compactedUser = { role: "user", content: "resumed turn", timestamp: 20 };
    void wrapped(FAKE_MODEL, { messages: [compactedUser] } as unknown as Context, undefined);
    expect(observedContexts[2]?.messages[0]?.content).toContain(
      "<ephemeral_context>\npage-meta-v1\n</ephemeral_context>",
    );
  });
});
