import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { describe, expect, it } from "vitest";
import { castAgentMessage } from "../test-helpers/agent-message-fixtures.js";
import {
  CONTEXT_LIMIT_TRUNCATION_NOTICE,
  PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
  clearToolResultContextGuardWatermark,
  installToolResultContextGuard,
} from "./tool-result-context-guard.js";

function makeAssistant(text = "ok"): AgentMessage {
  return castAgentMessage({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  });
}

function makeUser(text: string): AgentMessage {
  return castAgentMessage({
    role: "user",
    content: text,
    timestamp: Date.now(),
  });
}

function makeToolResult(id: string, text: string): AgentMessage {
  return castAgentMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  });
}

function makeLegacyToolResult(id: string, text: string): AgentMessage {
  return castAgentMessage({
    role: "tool",
    tool_call_id: id,
    tool_name: "read",
    content: text,
  });
}

function makeToolResultWithDetails(id: string, text: string, detailText: string): AgentMessage {
  return castAgentMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    details: {
      truncation: {
        truncated: true,
        outputLines: 100,
        content: detailText,
      },
    },
    isError: false,
    timestamp: Date.now(),
  });
}

function getToolResultText(msg: AgentMessage): string {
  const content = (msg as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return "";
  }
  const block = content.find(
    (entry) => entry && typeof entry === "object" && (entry as { type?: string }).type === "text",
  ) as { text?: string } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

function makeGuardableAgent(
  transformContext?: (
    messages: AgentMessage[],
    signal: AbortSignal,
  ) => AgentMessage[] | Promise<AgentMessage[]>,
) {
  return { transformContext };
}

function makeTwoToolResultOverflowContext(): AgentMessage[] {
  return [
    makeUser("u".repeat(2_000)),
    makeToolResult("call_old", "x".repeat(1_000)),
    makeToolResult("call_new", "y".repeat(1_000)),
  ];
}

async function applyGuardToContext(
  agent: { transformContext?: (messages: AgentMessage[], signal: AbortSignal) => unknown },
  contextForNextCall: AgentMessage[],
) {
  installToolResultContextGuard({
    agent,
    contextWindowTokens: 1_000,
  });
  return await agent.transformContext?.(contextForNextCall, new AbortController().signal);
}

function expectCompactedToolResultsWithoutContextNotice(
  contextForNextCall: AgentMessage[],
  oldIndex: number,
  newIndex: number,
) {
  const oldResultText = getToolResultText(contextForNextCall[oldIndex]);
  const newResultText = getToolResultText(contextForNextCall[newIndex]);
  expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  expect(newResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  expect(newResultText).not.toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
}

describe("installToolResultContextGuard", () => {
  it("compacts oldest-first when total context overflows, even if each result fits individually", async () => {
    const agent = makeGuardableAgent();
    const contextForNextCall = makeTwoToolResultOverflowContext();
    const transformed = await applyGuardToContext(agent, contextForNextCall);

    expect(transformed).toBe(contextForNextCall);
    expectCompactedToolResultsWithoutContextNotice(contextForNextCall, 1, 2);
  });

  it("keeps compacting oldest-first until context is back under budget", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(2_200)),
      makeToolResult("call_1", "a".repeat(800)),
      makeToolResult("call_2", "b".repeat(800)),
      makeToolResult("call_3", "c".repeat(800)),
    ];

    await agent.transformContext?.(contextForNextCall, new AbortController().signal);

    const first = getToolResultText(contextForNextCall[1]);
    const second = getToolResultText(contextForNextCall[2]);
    const third = getToolResultText(contextForNextCall[3]);

    expect(first).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(second).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(third).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  });

  it("survives repeated large tool results by compacting older outputs before later turns", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 100_000,
    });

    const contextForNextCall: AgentMessage[] = [makeUser("stress")];
    for (let i = 1; i <= 4; i++) {
      contextForNextCall.push(makeToolResult(`call_${i}`, String(i).repeat(95_000)));
      await agent.transformContext?.(contextForNextCall, new AbortController().signal);
    }

    const toolResultTexts = contextForNextCall
      .filter((msg) => msg.role === "toolResult")
      .map((msg) => getToolResultText(msg as AgentMessage));

    expect(toolResultTexts[0]).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(toolResultTexts[3]?.length).toBe(95_000);
    expect(toolResultTexts.join("\n")).not.toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
  });

  it("truncates an individually oversized tool result with a context-limit notice", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [makeToolResult("call_big", "z".repeat(5_000))];

    await agent.transformContext?.(contextForNextCall, new AbortController().signal);

    const newResultText = getToolResultText(contextForNextCall[0]);
    expect(newResultText.length).toBeLessThan(5_000);
    expect(newResultText).toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
  });

  it("keeps compacting oldest-first until overflow clears, including the newest tool result when needed", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(2_600)),
      makeToolResult("call_old", "x".repeat(700)),
      makeToolResult("call_new", "y".repeat(1_000)),
    ];

    await agent.transformContext?.(contextForNextCall, new AbortController().signal);
    expectCompactedToolResultsWithoutContextNotice(contextForNextCall, 1, 2);
  });

  it("wraps an existing transformContext and guards the transformed output", async () => {
    const agent = makeGuardableAgent((messages) => {
      return messages.map((msg) =>
        castAgentMessage({
          ...(msg as unknown as Record<string, unknown>),
        }),
      );
    });
    const contextForNextCall = makeTwoToolResultOverflowContext();
    const transformed = await applyGuardToContext(agent, contextForNextCall);

    expect(transformed).not.toBe(contextForNextCall);
    const transformedMessages = transformed as AgentMessage[];
    const oldResultText = getToolResultText(transformedMessages[1]);
    expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  });

  it("handles legacy role=tool string outputs when enforcing context budget", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(2_000)),
      makeLegacyToolResult("call_old", "x".repeat(1_000)),
      makeLegacyToolResult("call_new", "y".repeat(1_000)),
    ];

    await agent.transformContext?.(contextForNextCall, new AbortController().signal);

    const oldResultText = (contextForNextCall[1] as { content?: unknown }).content;
    const newResultText = (contextForNextCall[2] as { content?: unknown }).content;

    expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(newResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  });

  it("drops oversized read-tool details payloads when compacting tool results", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(1_600)),
      makeToolResultWithDetails("call_old", "x".repeat(900), "d".repeat(8_000)),
      makeToolResultWithDetails("call_new", "y".repeat(900), "d".repeat(8_000)),
    ];

    await agent.transformContext?.(contextForNextCall, new AbortController().signal);

    const oldResult = contextForNextCall[1] as {
      details?: unknown;
    };
    const newResult = contextForNextCall[2] as {
      details?: unknown;
    };
    const oldResultText = getToolResultText(contextForNextCall[1]);
    const newResultText = getToolResultText(contextForNextCall[2]);

    expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(newResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(oldResult.details).toBeUndefined();
    expect(newResult.details).toBeUndefined();
  });

  it("ignores unsent toolResult.details payloads when estimating context budget", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 10_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(1_000)),
      makeToolResultWithDetails("call_1", "a".repeat(1_000), "d".repeat(40_000)),
      makeToolResultWithDetails("call_2", "b".repeat(1_000), "d".repeat(40_000)),
    ];

    await agent.transformContext?.(contextForNextCall, new AbortController().signal);

    expect(getToolResultText(contextForNextCall[1])).toBe("a".repeat(1_000));
    expect(getToolResultText(contextForNextCall[2])).toBe("b".repeat(1_000));
  });

  it("batch-compacts historical tool results with hysteresis so subsequent steps keep prefix stable", async () => {
    const agent = makeGuardableAgent();

    // budget = 10_000 * 4 * 0.75 = 30_000; target = 22_500
    installToolResultContextGuard({
      agent,
      contextWindowTokens: 10_000,
    });

    const contextForNextCall: AgentMessage[] = [
      makeUser("start"),
      makeAssistant(),
      makeToolResult("call_1", "1".repeat(3_000)),
      makeAssistant(),
      makeToolResult("call_2", "2".repeat(3_000)),
      makeAssistant(),
      makeToolResult("call_3", "3".repeat(3_000)),
      makeAssistant(),
      makeToolResult("call_4", "4".repeat(3_000)),
      makeAssistant(),
      makeToolResult("call_5", "5".repeat(3_000)),
      makeAssistant(),
      makeToolResult("call_6", "6".repeat(2_000)),
    ];

    // 34_000+ weighted chars > 30_000: compacts call_1 & call_2 down below 22_500 in one batch.
    await agent.transformContext?.(contextForNextCall, new AbortController().signal);
    expect(getToolResultText(contextForNextCall[2])).toBe(
      PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
    );
    expect(getToolResultText(contextForNextCall[4])).toBe(
      PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
    );
    expect(getToolResultText(contextForNextCall[6])).toBe("3".repeat(3_000));
    expect(getToolResultText(contextForNextCall[12])).toBe("6".repeat(2_000));

    // Subsequent tool calls stay below 30_000 without mutating call_3.
    contextForNextCall.push(makeAssistant(), makeToolResult("call_7", "7".repeat(2_000)));
    await agent.transformContext?.(contextForNextCall, new AbortController().signal);
    expect(getToolResultText(contextForNextCall[6])).toBe("3".repeat(3_000));

    contextForNextCall.push(makeAssistant(), makeToolResult("call_8", "8".repeat(1_500)));
    await agent.transformContext?.(contextForNextCall, new AbortController().signal);
    expect(getToolResultText(contextForNextCall[6])).toBe("3".repeat(3_000));
  });

  it("protects latest-step tool results from extra hysteresis compaction", async () => {
    const agent = makeGuardableAgent();

    // budget = 30_000, target = 22_500
    installToolResultContextGuard({
      agent,
      contextWindowTokens: 10_000,
    });

    const contextForNextCall: AgentMessage[] = [
      makeUser("u".repeat(14_000)),
      makeAssistant(),
      makeToolResult("call_old", "a".repeat(4_000)),
      makeAssistant(),
      makeToolResult("call_fresh", "b".repeat(4_500)),
    ];

    // Total = 14_000 + 8_000 + 9_000 = 31_000 > 30_000.
    // Compacting call_old leaves ~23_100 (<= 30_000, > 22_500); call_fresh must stay intact.
    await agent.transformContext?.(contextForNextCall, new AbortController().signal);
    expect(getToolResultText(contextForNextCall[2])).toBe(
      PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
    );
    expect(getToolResultText(contextForNextCall[4])).toBe("b".repeat(4_500));
  });

  it("replays sticky session watermark across disk reloads until hard budget is exceeded", async () => {
    const cacheKey = "test-session-sticky-watermark";
    clearToolResultContextGuardWatermark(cacheKey);
    try {
      const buildTurn1DiskMessages = (): AgentMessage[] => [
        makeUser("start"),
        makeAssistant(),
        makeToolResult("call_1", "1".repeat(3_000)),
        makeAssistant(),
        makeToolResult("call_2", "2".repeat(3_000)),
        makeAssistant(),
        makeToolResult("call_3", "3".repeat(3_000)),
        makeAssistant(),
        makeToolResult("call_4", "4".repeat(3_000)),
        makeAssistant(),
        makeToolResult("call_5", "5".repeat(3_000)),
        makeAssistant(),
        makeToolResult("call_6", "6".repeat(2_000)),
      ];

      // Turn 1: compacts call_1 & call_2 and records watermark = call_2.
      const agentTurn1 = makeGuardableAgent();
      installToolResultContextGuard({
        agent: agentTurn1,
        contextWindowTokens: 10_000,
        stickyCacheKey: cacheKey,
      });
      const turn1Messages = buildTurn1DiskMessages();
      await agentTurn1.transformContext?.(turn1Messages, new AbortController().signal);
      expect(getToolResultText(turn1Messages[2])).toBe(
        PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
      );
      expect(getToolResultText(turn1Messages[4])).toBe(
        PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
      );
      expect(getToolResultText(turn1Messages[6])).toBe("3".repeat(3_000));

      // Turn 2: fresh reload from disk with all old results uncompacted + 1 new tool result.
      // Replaying watermark (call_1..call_2) drops total to ~26_200 <= 30_000 -> call_3 stays untouched!
      const agentTurn2 = makeGuardableAgent();
      installToolResultContextGuard({
        agent: agentTurn2,
        contextWindowTokens: 10_000,
        stickyCacheKey: cacheKey,
      });
      const turn2Messages = [
        ...buildTurn1DiskMessages(),
        makeAssistant(),
        makeToolResult("call_7", "7".repeat(2_000)),
      ];
      await agentTurn2.transformContext?.(turn2Messages, new AbortController().signal);
      expect(getToolResultText(turn2Messages[2])).toBe(
        PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
      );
      expect(getToolResultText(turn2Messages[4])).toBe(
        PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
      );
      expect(getToolResultText(turn2Messages[6])).toBe("3".repeat(3_000));

      // Turn 3: grows further past 30_000 even after replaying call_1..call_2 -> advances watermark.
      const agentTurn3 = makeGuardableAgent();
      installToolResultContextGuard({
        agent: agentTurn3,
        contextWindowTokens: 10_000,
        stickyCacheKey: cacheKey,
      });
      const turn3Messages = [
        ...buildTurn1DiskMessages(),
        makeAssistant(),
        makeToolResult("call_7", "7".repeat(2_000)),
        makeAssistant(),
        makeToolResult("call_8", "8".repeat(3_000)),
      ];
      await agentTurn3.transformContext?.(turn3Messages, new AbortController().signal);
      expect(getToolResultText(turn3Messages[6])).toBe(
        PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
      );

      // Post-compaction reload where previous watermarked IDs no longer exist resets cleanly.
      const agentPostCompaction = makeGuardableAgent();
      installToolResultContextGuard({
        agent: agentPostCompaction,
        contextWindowTokens: 10_000,
        stickyCacheKey: cacheKey,
      });
      const postCompactionMessages: AgentMessage[] = [
        makeUser("compacted summary"),
        makeAssistant(),
        makeToolResult("call_post_1", "p".repeat(8_000)),
        makeAssistant(),
        makeToolResult("call_post_2", "q".repeat(8_000)),
      ];
      await agentPostCompaction.transformContext?.(
        postCompactionMessages,
        new AbortController().signal,
      );
      expect(getToolResultText(postCompactionMessages[2])).toBe(
        PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
      );
      expect(getToolResultText(postCompactionMessages[4])).toBe("q".repeat(8_000));
    } finally {
      clearToolResultContextGuardWatermark(cacheKey);
    }
  });

  it("notifies onCompact only on newly compacted tool results and replays watermark even below budget", async () => {
    const cacheKey = "test-session-oncompact-and-shrink-only";
    clearToolResultContextGuardWatermark(cacheKey);
    try {
      const events: Array<{
        compactedCount: number;
        freedChars: number;
        watermarkAdvanced: boolean;
      }> = [];
      const agentTurn1 = makeGuardableAgent();
      installToolResultContextGuard({
        agent: agentTurn1,
        contextWindowTokens: 10_000,
        stickyCacheKey: cacheKey,
        onCompact: (event) => events.push(event),
      });
      const turn1Messages: AgentMessage[] = [
        makeUser("start"),
        makeAssistant(),
        makeToolResult("call_1", "1".repeat(8_000)),
        makeAssistant(),
        makeToolResult("call_2", "2".repeat(8_000)),
        makeAssistant(),
        makeToolResult("call_3", "3".repeat(2_000)),
      ];
      await agentTurn1.transformContext?.(turn1Messages, new AbortController().signal);
      expect(events).toHaveLength(1);
      expect(events[0]?.compactedCount).toBe(1);
      expect(events[0]?.watermarkAdvanced).toBe(true);

      // Next turn reloads from disk with a smaller subset still under budget: watermark replays
      // shrink-only to keep prefix byte-identical, without firing a new onCompact cache-break event.
      const agentTurn2 = makeGuardableAgent();
      installToolResultContextGuard({
        agent: agentTurn2,
        contextWindowTokens: 10_000,
        stickyCacheKey: cacheKey,
        onCompact: (event) => events.push(event),
      });
      const turn2Messages: AgentMessage[] = [
        makeUser("start"),
        makeAssistant(),
        makeToolResult("call_1", "1".repeat(8_000)),
        makeAssistant(),
        makeToolResult("call_2", "2".repeat(2_000)),
      ];
      await agentTurn2.transformContext?.(turn2Messages, new AbortController().signal);
      expect(getToolResultText(turn2Messages[2])).toBe(
        PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
      );
      expect(getToolResultText(turn2Messages[4])).toBe("2".repeat(2_000));
      expect(events).toHaveLength(1);
    } finally {
      clearToolResultContextGuardWatermark(cacheKey);
    }
  });
});
