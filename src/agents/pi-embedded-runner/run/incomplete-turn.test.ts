import type { AssistantMessage } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import {
  isIncompleteTerminalToolUseTurn,
  resolveIncompleteToolUseTurnNotice,
} from "./incomplete-turn.js";

function makeToolUseAssistant(withPreToolText: boolean): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-responses",
    provider: "ddww",
    model: "loongx-max",
    stopReason: "toolUse",
    timestamp: Date.now(),
    content: [
      ...(withPreToolText ? [{ type: "text" as const, text: "Initial analysis..." }] : []),
      {
        type: "toolCall" as const,
        id: "call_1",
        name: "read",
        arguments: { path: "src/index.ts" },
      },
    ],
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

describe("incomplete-turn (#76477)", () => {
  it("flags toolUse terminal turns even when pre-tool text exists", () => {
    expect(
      isIncompleteTerminalToolUseTurn({
        lastAssistant: makeToolUseAssistant(true),
      }),
    ).toBe(true);

    const notice = resolveIncompleteToolUseTurnNotice({
      aborted: false,
      timedOut: false,
      attempt: {
        assistantTexts: ["Initial analysis..."],
        lastAssistant: makeToolUseAssistant(true),
        toolMetas: [{ toolName: "read" }],
        didSendViaMessagingTool: false,
      },
    });
    expect(notice).toBe("⚠️ Agent couldn't generate a response. Please try again.");
  });

  it("warns about potential side effects when mutating tools ran", () => {
    const notice = resolveIncompleteToolUseTurnNotice({
      aborted: false,
      timedOut: false,
      attempt: {
        assistantTexts: ["Updating config now..."],
        lastAssistant: makeToolUseAssistant(true),
        toolMetas: [{ toolName: "write" }],
        didSendViaMessagingTool: false,
      },
    });
    expect(notice).toContain("some tool actions may have already been executed");
  });

  it("skips notice for aborted, timedOut, yielded, clientToolCall, or normal stop turns", () => {
    const baseAttempt = {
      assistantTexts: ["Initial analysis..."],
      lastAssistant: makeToolUseAssistant(true),
      toolMetas: [{ toolName: "read" }],
      didSendViaMessagingTool: false,
    };

    expect(
      resolveIncompleteToolUseTurnNotice({ aborted: true, timedOut: false, attempt: baseAttempt }),
    ).toBeNull();
    expect(
      resolveIncompleteToolUseTurnNotice({ aborted: false, timedOut: true, attempt: baseAttempt }),
    ).toBeNull();
    expect(
      resolveIncompleteToolUseTurnNotice({
        aborted: false,
        timedOut: false,
        attempt: { ...baseAttempt, yieldDetected: true },
      }),
    ).toBeNull();
    expect(
      resolveIncompleteToolUseTurnNotice({
        aborted: false,
        timedOut: false,
        attempt: { ...baseAttempt, clientToolCall: { name: "hosted_tool", params: {} } },
      }),
    ).toBeNull();
    expect(
      resolveIncompleteToolUseTurnNotice({
        aborted: false,
        timedOut: false,
        attempt: {
          ...baseAttempt,
          lastAssistant: { ...makeToolUseAssistant(true), stopReason: "stop" },
        },
      }),
    ).toBeNull();
  });
});
