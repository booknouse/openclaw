import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  beginPromptCacheObservation,
  collectPromptCacheToolNames,
  completePromptCacheObservation,
  extractAttemptCacheReadSequence,
  resetPromptCacheObservabilityForTest,
  resolveObservedCacheRetention,
} from "./prompt-cache-observability.js";

describe("prompt-cache-observability (#60707)", () => {
  beforeEach(() => {
    resetPromptCacheObservabilityForTest();
  });

  it("reports a cache break and attributes systemPrompt, tools, and thinking changes", () => {
    beginPromptCacheObservation({
      sessionId: "sess-1",
      sessionKey: "agent:main:webchat",
      provider: "ddww",
      modelId: "loongx-max",
      modelApi: "openai-responses",
      thinkLevel: "high",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "base system prompt",
      toolNames: ["read", "exec"],
    });
    expect(
      completePromptCacheObservation({
        sessionId: "sess-1",
        sessionKey: "agent:main:webchat",
        usage: { cacheRead: 80_000 },
      }),
    ).toBeNull();

    beginPromptCacheObservation({
      sessionId: "sess-1",
      sessionKey: "agent:main:webchat",
      provider: "ddww",
      modelId: "loongx-max",
      modelApi: "openai-responses",
      thinkLevel: "max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "mutated system prompt",
      toolNames: ["read", "exec", "write"],
    });
    const cacheBreak = completePromptCacheObservation({
      sessionId: "sess-1",
      sessionKey: "agent:main:webchat",
      usage: { cacheRead: 0 },
    });

    expect(cacheBreak).toEqual({
      previousCacheRead: 80_000,
      cacheRead: 0,
      changes: [
        { code: "thinking", detail: "high -> max" },
        { code: "systemPrompt", detail: "system prompt digest changed" },
        { code: "tools", detail: "2 -> 3 tools" },
      ],
    });
  });

  it("treats tool order permutations as cache-stable", () => {
    beginPromptCacheObservation({
      sessionId: "sess-order",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: collectPromptCacheToolNames([{ name: "write" }, { name: "read" }]),
    });
    completePromptCacheObservation({
      sessionId: "sess-order",
      usage: { cacheRead: 50_000 },
    });

    const next = beginPromptCacheObservation({
      sessionId: "sess-order",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: collectPromptCacheToolNames([{ name: "read" }, { name: "write" }]),
    });
    expect(next.changes).toBeNull();
  });

  it("avoids false positives across multi-call attempts and detects mid-turn drops", () => {
    beginPromptCacheObservation({
      sessionId: "sess-multi",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    // Turn 1 had 4 tool calls; baseline should track the last single call (90_000), not the sum.
    expect(
      completePromptCacheObservation({
        sessionId: "sess-multi",
        callCacheReads: [75_000, 80_000, 85_000, 90_000],
      }),
    ).toBeNull();

    // Turn 2 has a single call hitting 92_000 — must not false-alarm.
    beginPromptCacheObservation({
      sessionId: "sess-multi",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    expect(
      completePromptCacheObservation({
        sessionId: "sess-multi",
        callCacheReads: [92_000],
      }),
    ).toBeNull();

    // Turn 3 hits cache on call 1 (93_000) then drops to 10_000 on call 2 (mid-turn break).
    beginPromptCacheObservation({
      sessionId: "sess-multi",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    const midTurnBreak = completePromptCacheObservation({
      sessionId: "sess-multi",
      callCacheReads: [93_000, 10_000, 95_000],
    });
    expect(midTurnBreak).toEqual({
      previousCacheRead: 93_000,
      cacheRead: 10_000,
      changes: [{ code: "midTurn", detail: "call 1 -> 2 within attempt" }],
    });
  });

  it("ignores intentional compaction drops while updating the post-compaction baseline", () => {
    beginPromptCacheObservation({
      sessionId: "sess-compact",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    completePromptCacheObservation({
      sessionId: "sess-compact",
      callCacheReads: [180_000],
    });

    beginPromptCacheObservation({
      sessionId: "sess-compact",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    expect(
      completePromptCacheObservation({
        sessionId: "sess-compact",
        callCacheReads: [20_000],
        compactionOccurred: true,
      }),
    ).toBeNull();

    // Subsequent turn compares against the new 20_000 baseline, not 180_000.
    beginPromptCacheObservation({
      sessionId: "sess-compact",
      provider: "ddww",
      modelId: "loongx-max",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    expect(
      completePromptCacheObservation({
        sessionId: "sess-compact",
        callCacheReads: [22_000],
      }),
    ).toBeNull();
  });

  it("skips zero-usage aborted assistant messages when extracting per-call cache reads", () => {
    const messages = [
      {
        role: "assistant",
        usage: { input: 2_000, cacheRead: 100_000, cacheWrite: 0, output: 100 },
      },
      {
        role: "assistant",
        stopReason: "aborted",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    ] as unknown as AgentMessage[];

    expect(extractAttemptCacheReadSequence(messages)).toEqual([100_000]);
  });

  it("attributes runtimeChanges on both cross-turn and mid-turn drops and resolves openai-responses cacheRetention", () => {
    beginPromptCacheObservation({
      sessionId: "sess-runtime",
      provider: "ddww",
      modelId: "loongx-llm",
      modelApi: "openai-responses",
      cacheRetention: resolveObservedCacheRetention({
        cfg: {
          agents: {
            defaults: {
              models: {
                "ddww/loongx-llm": { params: { cacheRetention: "long" } },
              },
            },
          },
        },
        provider: "ddww",
        modelId: "loongx-llm",
        modelApi: "openai-responses",
      }),
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    completePromptCacheObservation({
      sessionId: "sess-runtime",
      callCacheReads: [120_000],
    });

    beginPromptCacheObservation({
      sessionId: "sess-runtime",
      provider: "ddww",
      modelId: "loongx-llm",
      modelApi: "openai-responses",
      cacheRetention: "long",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    const crossTurnBreak = completePromptCacheObservation({
      sessionId: "sess-runtime",
      callCacheReads: [20_000],
      runtimeChanges: [{ code: "memoryTurnTail", detail: "prefix_mismatch" }],
    });
    expect(crossTurnBreak?.changes).toEqual([
      { code: "memoryTurnTail", detail: "prefix_mismatch" },
    ]);

    beginPromptCacheObservation({
      sessionId: "sess-runtime",
      provider: "ddww",
      modelId: "loongx-llm",
      modelApi: "openai-responses",
      cacheRetention: "long",
      streamStrategy: "stream-simple:openai-responses",
      systemPrompt: "stable",
      toolNames: ["read"],
    });
    const midTurnBreak = completePromptCacheObservation({
      sessionId: "sess-runtime",
      callCacheReads: [180_000, 20_000],
      runtimeChanges: [{ code: "contextGuard", detail: "compacted 3 tool results" }],
    });
    expect(midTurnBreak?.changes).toEqual([
      { code: "midTurn", detail: "call 1 -> 2 within attempt" },
      { code: "contextGuard", detail: "compacted 3 tool results" },
    ]);
  });
});
