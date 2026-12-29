import type { StreamFn } from "@mariozechner/pi-agent-core";
import { streamSimple, type Context, type Message, type Model } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearMemoryTurnTailSeries, wrapStreamWithMemoryTurnTail } from "../../memory-turn-tail.js";
import { wrapStreamWithResponsesToolScope } from "../../responses-tool-scope.js";
import { buildAgentSystemPrompt } from "../../system-prompt.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import {
  formatEphemeralContextBlock,
  wrapStreamFnWithEphemeralContext,
} from "./ephemeral-context.js";

const RESPONSES_MODEL: Model<"openai-responses"> = {
  id: "test-model",
  name: "test-model",
  provider: "ddww",
  api: "openai-responses",
  baseUrl: "https://example.invalid/v1",
  reasoning: true,
  input: ["text"],
  contextWindow: 32_000,
  maxTokens: 100,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const ANTHROPIC_MODEL = {
  id: "claude-sonnet",
  api: "anthropic-messages",
} as unknown as Model<"anthropic-messages">;

afterEach(() => vi.unstubAllGlobals());

describe("wrapStreamFnWithEphemeralContext", () => {
  it("returns baseStreamFn untouched when ephemeralContext is empty", () => {
    const base = vi.fn() as unknown as StreamFn;
    expect(wrapStreamFnWithEphemeralContext({ baseStreamFn: base, ephemeralContext: "   " })).toBe(
      base,
    );
    expect(wrapStreamFnWithEphemeralContext({ baseStreamFn: base })).toBe(base);
  });

  it("appends ephemeral context to the wire tail on openai-responses without mutating context messages", () => {
    const observedContexts: Context[] = [];
    const observedPayloads: Array<{ input?: unknown[] }> = [];
    const base = vi.fn((model, context, options) => {
      observedContexts.push(context);
      const wire = {
        input: [
          { role: "developer", content: "sys" },
          { role: "user", content: [{ type: "input_text", text: "move U1 left" }] },
        ],
      };
      const patched = options?.onPayload?.(wire, model) ?? wire;
      observedPayloads.push(patched as { input?: unknown[] });
      return {} as ReturnType<StreamFn>;
    }) as unknown as StreamFn;

    const wrapped = wrapStreamFnWithEphemeralContext({
      baseStreamFn: base,
      ephemeralContext: "FeengX KiCad page state",
    });

    const activeUser = { role: "user", content: "move U1 left", timestamp: 3 };
    void wrapped(RESPONSES_MODEL, { messages: [activeUser] } as unknown as Context, undefined);

    expect(activeUser.content).toBe("move U1 left");
    expect(observedContexts[0]?.messages[0]).toBe(activeUser);
    expect(observedPayloads[0]?.input).toEqual([
      { role: "developer", content: "sys" },
      { role: "user", content: [{ type: "input_text", text: "move U1 left" }] },
      {
        role: "user",
        content: [
          { type: "input_text", text: formatEphemeralContextBlock("FeengX KiCad page state") },
        ],
      },
    ]);
  });

  it("keeps user turns byte-identical across turns and prevents memory-turn-tail resets", async () => {
    type WireRequest = { input: Array<{ role?: string; content?: unknown }> };
    const requests: WireRequest[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      if (typeof init.body !== "string") {
        throw new Error("Expected a JSON request body");
      }
      requests.push(JSON.parse(init.body) as WireRequest);
      return new Response(
        'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });

    const root = "/workspace/ephemeral-cache";
    const memoryPath = `${root}/MEMORY.md`;
    const sessionKey = "ephemeral-turn-tail-session";
    clearMemoryTurnTailSeries(sessionKey);

    const resetReasons: string[] = [];
    const sendTurn = async (messages: Message[], ephemeralContext: string, memory = "fact A") => {
      const withEphemeral = wrapStreamFnWithEphemeralContext({
        baseStreamFn: streamSimple,
        ephemeralContext,
      });
      const withMemory = wrapStreamWithMemoryTurnTail(withEphemeral, {
        route: RESPONSES_MODEL,
        sessionKey,
        epoch: "stable-epoch",
        path: memoryPath,
        memory,
        onReset: (reason) => resetReasons.push(reason),
      });
      const wrapped = wrapStreamWithResponsesToolScope(withMemory);
      const ctx: Context = {
        systemPrompt: buildAgentSystemPrompt({
          workspaceDir: root,
          contextFiles: [
            { path: `${root}/AGENTS.md`, content: "Workspace rules" },
            { path: memoryPath, content: memory },
          ],
        }),
        messages,
      };
      await (await wrapped(RESPONSES_MODEL, ctx, { apiKey: "test", sessionId: "s-1" })).result();
      return requests.at(-1)!;
    };

    const u1: Message = { role: "user", content: "first question", timestamp: 1 };
    const tcId = "call_1|fc_1";
    const a1Tool = makeAssistantMessageFixture({
      provider: RESPONSES_MODEL.provider,
      model: RESPONSES_MODEL.id,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: tcId, name: "read", arguments: {} }],
    });
    const tr1: Message = {
      role: "toolResult",
      toolCallId: tcId,
      toolName: "read",
      content: [{ type: "text", text: "tool output 1" }],
      isError: false,
      timestamp: 2,
    };
    const a1Final = makeAssistantMessageFixture({
      provider: RESPONSES_MODEL.provider,
      model: RESPONSES_MODEL.id,
      stopReason: "stop",
      content: [{ type: "text", text: "answer 1" }],
    });
    const u2: Message = { role: "user", content: "second question", timestamp: 3 };

    const turn1Call1 = await sendTurn([u1], "caller=alice; turn=1");
    const turn1Call2 = await sendTurn([u1, a1Tool, tr1], "caller=alice; turn=1");
    const turn2Call1 = await sendTurn([u1, a1Tool, tr1, a1Final, u2], "caller=alice; turn=2");

    expect(resetReasons).toEqual([]);
    // Turn 1 call 2 preserves everything before the trailing ephemeral item from turn 1 call 1.
    expect(turn1Call2.input.slice(0, turn1Call1.input.length - 1)).toEqual(
      turn1Call1.input.slice(0, -1),
    );
    // Turn 2 preserves the entire Turn 1 history + memory snapshot prefix byte-identically!
    expect(turn2Call1.input.slice(0, turn1Call2.input.length - 1)).toEqual(
      turn1Call2.input.slice(0, -1),
    );
    // Ephemeral context sits at the absolute tail of each call.
    expect(turn1Call1.input.at(-1)).toEqual({
      role: "user",
      content: [{ type: "input_text", text: formatEphemeralContextBlock("caller=alice; turn=1") }],
    });
    expect(turn2Call1.input.at(-1)).toEqual({
      role: "user",
      content: [{ type: "input_text", text: formatEphemeralContextBlock("caller=alice; turn=2") }],
    });
    clearMemoryTurnTailSeries(sessionKey);
  });

  it("falls back to shallow-copy pinned active user message on non-responses APIs", () => {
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

    void wrapped(ANTHROPIC_MODEL, { messages: [activeUser] } as unknown as Context, undefined);
    void wrapped(
      ANTHROPIC_MODEL,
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

    const compactedUser = { role: "user", content: "resumed turn", timestamp: 20 };
    void wrapped(ANTHROPIC_MODEL, { messages: [compactedUser] } as unknown as Context, undefined);
    expect(observedContexts[2]?.messages[0]?.content).toContain(
      "<ephemeral_context>\npage-meta-v1\n</ephemeral_context>",
    );
  });
});
