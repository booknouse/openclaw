import type { AssistantMessage } from "@mariozechner/pi-ai";
import { expect, it, vi } from "vitest";
import { createSubscribedSessionHarness } from "./pi-embedded-subscribe.e2e-harness.js";
import { subscribeEmbeddedPiSession } from "./pi-embedded-subscribe.js";
import { setCompactionSafeguardRuntime } from "./pi-extensions/compaction-safeguard-runtime.js";
import { makeZeroUsageSnapshot } from "./usage.js";

type Session = Parameters<typeof subscribeEmbeddedPiSession>[0]["session"];

it("does not use a historical assistant as the current attempt's reply or usage", () => {
  const historical: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "old response" }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    stopReason: "stop",
    timestamp: 0,
    usage: { ...makeZeroUsageSnapshot(), input: 63000, totalTokens: 63000 },
  };
  const h = createSubscribedSessionHarness({
    runId: "current-attempt-only",
    sessionExtras: { messages: [historical] },
  });
  try {
    expect(h.subscription.getLastAssistantMessage()).toBeUndefined();
    expect(h.subscription.getUsageTotals()).toBeUndefined();
    const current: AssistantMessage = {
      ...historical,
      content: [{ type: "text", text: "current response" }],
      usage: { ...makeZeroUsageSnapshot(), input: 100, totalTokens: 100 },
    };
    h.emit({ type: "message_start", message: current });
    h.emit({ type: "message_end", message: current });
    expect(h.subscription.getLastAssistantMessage()).toBe(current);
    expect(h.subscription.getUsageTotals()?.input).toBe(100);
    expect(historical.usage.input).toBe(63000);
  } finally {
    h.subscription.unsubscribe();
  }
});

it.each(["protected_context_too_large", "protected_context_evidence_unavailable"])(
  "stops the enclosing provider guard and reports %s without erasing usage",
  (code) => {
    const controller = new AbortController();
    const onCompactionBlocked = vi.fn(() => controller.abort(new Error(code)));
    const onAgentEvent = vi.fn();
    const manager = {} as Session["sessionManager"];
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "test",
      model: "test",
      stopReason: "stop",
      timestamp: 0,
      usage: { ...makeZeroUsageSnapshot(), input: 260000, totalTokens: 260000 },
    };
    const h = createSubscribedSessionHarness({
      runId: `test-${code}`,
      onCompactionBlocked,
      onAgentEvent,
      sessionExtras: { sessionManager: manager, messages: [message] },
    });
    try {
      setCompactionSafeguardRuntime(manager, {
        failure: { code, message: "History preserved; review constraints before continuing." },
      });
      h.emit({ type: "auto_compaction_start" });
      h.emit({ type: "auto_compaction_end", aborted: true, willRetry: false });
      expect(controller.signal.aborted).toBe(true);
      expect(onCompactionBlocked).toHaveBeenCalledOnce();
      expect(message.usage.input).toBe(260000);
      expect(h.subscription.getLastAssistantMessage()).toBeUndefined();
      expect(h.subscription.getUsageTotals()).toBeUndefined();
      expect(h.subscription.getCompactionCount()).toBe(0);
      expect(onAgentEvent).toHaveBeenCalledWith({
        stream: "compaction",
        data: expect.objectContaining({ outcome: "failed", errorCode: code }),
      });
    } finally {
      h.subscription.unsubscribe();
    }
  },
);

it("does not abort a successful compaction and clears only its stale usage", () => {
  const onCompactionBlocked = vi.fn();
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "test",
    model: "test",
    stopReason: "stop",
    timestamp: 0,
    usage: { ...makeZeroUsageSnapshot(), input: 260000, totalTokens: 260000 },
  };
  const h = createSubscribedSessionHarness({
    runId: "protected-success",
    onCompactionBlocked,
    sessionExtras: { messages: [message] },
  });
  try {
    h.emit({ type: "auto_compaction_end", willRetry: false, result: { summary: "complete" } });
    expect(onCompactionBlocked).not.toHaveBeenCalled();
    expect(message.usage.input).toBe(0);
    expect(h.subscription.getCompactionCount()).toBe(1);
  } finally {
    h.subscription.unsubscribe();
  }
});

it("retains last non-zero single-call usage when a subsequent call aborts with zero usage", () => {
  const first: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "step 1" }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    stopReason: "toolUse",
    timestamp: 1,
    usage: {
      ...makeZeroUsageSnapshot(),
      input: 110_000,
      cacheRead: 16_000,
      output: 500,
      totalTokens: 126_500,
    },
  };
  const second: AssistantMessage = {
    ...first,
    content: [{ type: "text", text: "step 2" }],
    timestamp: 2,
    usage: {
      ...makeZeroUsageSnapshot(),
      input: 1_283,
      cacheRead: 132_224,
      output: 66,
      totalTokens: 133_573,
    },
  };
  const aborted: AssistantMessage = {
    ...first,
    content: [],
    stopReason: "aborted",
    timestamp: 3,
    usage: makeZeroUsageSnapshot(),
  };
  const h = createSubscribedSessionHarness({ runId: "aborted-trailing-zero" });
  try {
    for (const message of [first, second, aborted]) {
      h.emit({ type: "message_start", message });
      h.emit({ type: "message_end", message });
    }
    expect(h.subscription.getUsageTotals()?.input).toBe(111_283);
    expect(h.subscription.getUsageTotals()?.cacheRead).toBe(148_224);
    expect(h.subscription.getLastCallUsage()).toMatchObject({
      input: 1_283,
      cacheRead: 132_224,
      output: 66,
    });
  } finally {
    h.subscription.unsubscribe();
  }
});

it("clears pre-compaction lastCallUsage and records post-compaction estimate until a new call arrives", () => {
  const pre: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "summary context ".repeat(40) }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    stopReason: "stop",
    timestamp: 1,
    usage: {
      ...makeZeroUsageSnapshot(),
      input: 230,
      cacheRead: 277_504,
      output: 235,
      totalTokens: 277_969,
    },
  };
  const h = createSubscribedSessionHarness({
    runId: "end-of-turn-compaction-usage",
    sessionExtras: { messages: [pre] },
  });
  try {
    h.emit({ type: "message_start", message: pre });
    h.emit({ type: "message_end", message: pre });
    expect(h.subscription.getLastCallUsage()?.cacheRead).toBe(277_504);

    h.emit({
      type: "auto_compaction_end",
      willRetry: false,
      result: { summary: "compacted", tokensBefore: 277_969 },
    });
    expect(h.subscription.getLastCallUsage()).toBeUndefined();
    const afterEstimate = h.subscription.getCompactionTokensAfter();
    expect(typeof afterEstimate).toBe("number");
    expect(afterEstimate!).toBeGreaterThan(0);
    expect(afterEstimate!).toBeLessThan(277_969);

    const post: AssistantMessage = {
      ...pre,
      timestamp: 2,
      usage: {
        ...makeZeroUsageSnapshot(),
        input: 12_000,
        cacheRead: 18_000,
        output: 100,
        totalTokens: 30_100,
      },
    };
    h.emit({ type: "message_start", message: post });
    h.emit({ type: "message_end", message: post });
    expect(h.subscription.getLastCallUsage()).toMatchObject({ input: 12_000, cacheRead: 18_000 });
    expect(h.subscription.getCompactionTokensAfter()).toBeUndefined();
  } finally {
    h.subscription.unsubscribe();
  }
});
