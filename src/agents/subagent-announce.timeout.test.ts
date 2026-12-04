import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type GatewayCall = {
  method?: string;
  timeoutMs?: number;
  expectFinal?: boolean;
  params?: Record<string, unknown>;
};

const gatewayCalls: GatewayCall[] = [];
let callGatewayImpl: (request: GatewayCall) => Promise<unknown> = async (request) => {
  if (request.method === "chat.history") {
    return { messages: [] };
  }
  return {};
};
let sessionStore: Record<string, Record<string, unknown>> = {};
let configOverride: ReturnType<(typeof import("../config/config.js"))["loadConfig"]> = {
  session: {
    mainKey: "main",
    scope: "per-sender",
  },
};
let requesterDepthResolver: (sessionKey?: string) => number = () => 0;
let subagentSessionRunActive = true;
let shouldIgnorePostCompletion = false;
let pendingDescendantRuns = 0;
let fallbackRequesterResolution: {
  requesterSessionKey: string;
  requesterOrigin?: { channel?: string; to?: string; accountId?: string };
} | null = null;

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async (request: GatewayCall) => {
    gatewayCalls.push(request);
    return await callGatewayImpl(request);
  }),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => configOverride,
  };
});

vi.mock("../config/sessions.js", () => ({
  loadSessionStore: vi.fn(() => sessionStore),
  resolveAgentIdFromSessionKey: () => "main",
  resolveStorePath: () => "/tmp/sessions-main.json",
  resolveMainSessionKey: () => "agent:main:main",
}));

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: (sessionKey?: string) => requesterDepthResolver(sessionKey),
}));

let embeddedPiRunActive = false;
const queuedEmbeddedMessages: Array<{ sessionId: string; message: string }> = [];
let queueEmbeddedPiMessageResult = false;

vi.mock("./pi-embedded.js", () => ({
  isEmbeddedPiRunActive: () => embeddedPiRunActive,
  queueEmbeddedPiMessage: (sessionId: string, message: string) => {
    queuedEmbeddedMessages.push({ sessionId, message });
    return queueEmbeddedPiMessageResult;
  },
  waitForEmbeddedPiRunEnd: async () => true,
}));

vi.mock("./subagent-registry.js", () => ({
  countActiveDescendantRuns: () => 0,
  countPendingDescendantRuns: () => pendingDescendantRuns,
  listSubagentRunsForRequester: () => [],
  isSubagentSessionRunActive: () => subagentSessionRunActive,
  shouldIgnorePostCompletionAnnounceForSession: () => shouldIgnorePostCompletion,
  resolveRequesterForChildSession: () => fallbackRequesterResolution,
}));

import { resetAnnounceQueuesForTests } from "./subagent-announce-queue.js";
import { runSubagentAnnounceFlow } from "./subagent-announce.js";

type AnnounceFlowParams = Parameters<typeof runSubagentAnnounceFlow>[0];

const defaultSessionConfig = {
  mainKey: "main",
  scope: "per-sender",
} as const;

const baseAnnounceFlowParams = {
  childSessionKey: "agent:main:subagent:worker",
  requesterSessionKey: "agent:main:main",
  requesterDisplayKey: "main",
  task: "do thing",
  timeoutMs: 1_000,
  cleanup: "keep",
  roundOneReply: "done",
  waitForCompletion: false,
  outcome: { status: "ok" as const },
} satisfies Omit<AnnounceFlowParams, "childRunId">;

function setConfiguredAnnounceTimeout(timeoutMs: number): void {
  configOverride = {
    session: defaultSessionConfig,
    agents: {
      defaults: {
        subagents: {
          announceTimeoutMs: timeoutMs,
        },
      },
    },
  };
}

async function runAnnounceFlowForTest(
  childRunId: string,
  overrides: Partial<AnnounceFlowParams> = {},
): Promise<boolean> {
  return await runSubagentAnnounceFlow({
    ...baseAnnounceFlowParams,
    childRunId,
    ...overrides,
  });
}

function findGatewayCall(predicate: (call: GatewayCall) => boolean): GatewayCall | undefined {
  return gatewayCalls.find(predicate);
}

function findFinalDirectAgentCall(): GatewayCall | undefined {
  return findGatewayCall((call) => call.method === "agent" && call.expectFinal === true);
}

function setupParentSessionFallback(parentSessionKey: string): void {
  requesterDepthResolver = (sessionKey?: string) =>
    sessionKey === parentSessionKey ? 1 : sessionKey?.includes(":subagent:") ? 1 : 0;
  subagentSessionRunActive = false;
  shouldIgnorePostCompletion = false;
  fallbackRequesterResolution = {
    requesterSessionKey: "agent:main:main",
    requesterOrigin: { channel: "discord", to: "chan-main", accountId: "acct-main" },
  };
}

describe("subagent announce timeout config", () => {
  beforeEach(() => {
    gatewayCalls.length = 0;
    callGatewayImpl = async (request) => {
      if (request.method === "chat.history") {
        return { messages: [] };
      }
      return {};
    };
    sessionStore = {};
    configOverride = {
      session: defaultSessionConfig,
    };
    requesterDepthResolver = () => 0;
    subagentSessionRunActive = true;
    shouldIgnorePostCompletion = false;
    pendingDescendantRuns = 0;
    fallbackRequesterResolution = null;
    embeddedPiRunActive = false;
    queuedEmbeddedMessages.length = 0;
    queueEmbeddedPiMessageResult = false;
    resetAnnounceQueuesForTests();
  });

  afterEach(() => {
    resetAnnounceQueuesForTests();
  });

  it("uses 90s timeout by default for direct announce agent call", async () => {
    await runAnnounceFlowForTest("run-default-timeout");

    const directAgentCall = findGatewayCall(
      (call) => call.method === "agent" && call.expectFinal === true,
    );
    expect(directAgentCall?.timeoutMs).toBe(90_000);
  });

  it("honors configured announce timeout for direct announce agent call", async () => {
    setConfiguredAnnounceTimeout(90_000);
    await runAnnounceFlowForTest("run-config-timeout-agent");

    const directAgentCall = findGatewayCall(
      (call) => call.method === "agent" && call.expectFinal === true,
    );
    expect(directAgentCall?.timeoutMs).toBe(90_000);
  });

  it("honors configured announce timeout for completion direct agent call", async () => {
    setConfiguredAnnounceTimeout(90_000);
    await runAnnounceFlowForTest("run-config-timeout-send", {
      requesterOrigin: {
        channel: "discord",
        to: "12345",
      },
      expectsCompletionMessage: true,
    });

    const completionDirectAgentCall = findGatewayCall(
      (call) => call.method === "agent" && call.expectFinal === true,
    );
    expect(completionDirectAgentCall?.timeoutMs).toBe(90_000);
  });

  it("does not retry gateway timeout for externally delivered completion announces", async () => {
    vi.useFakeTimers();
    try {
      callGatewayImpl = async (request) => {
        if (request.method === "chat.history") {
          return { messages: [] };
        }
        throw new Error("gateway timeout after 90000ms");
      };

      await expect(
        runAnnounceFlowForTest("run-completion-timeout-no-retry", {
          requesterOrigin: {
            channel: "telegram",
            to: "12345",
          },
          expectsCompletionMessage: true,
        }),
      ).resolves.toBe(false);

      const directAgentCalls = gatewayCalls.filter(
        (call) => call.method === "agent" && call.expectFinal === true,
      );
      expect(directAgentCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("regression, skips parent announce while descendants are still pending", async () => {
    requesterDepthResolver = () => 1;
    pendingDescendantRuns = 2;

    const didAnnounce = await runAnnounceFlowForTest("run-pending-descendants", {
      requesterSessionKey: "agent:main:subagent:parent",
      requesterDisplayKey: "agent:main:subagent:parent",
    });

    expect(didAnnounce).toBe(false);
    expect(
      findGatewayCall((call) => call.method === "agent" && call.expectFinal === true),
    ).toBeUndefined();
  });

  it("regression, supports cron announceType without declaration order errors", async () => {
    const didAnnounce = await runAnnounceFlowForTest("run-announce-type", {
      announceType: "cron job",
      expectsCompletionMessage: true,
      requesterOrigin: { channel: "discord", to: "channel:cron" },
    });

    expect(didAnnounce).toBe(true);
    const directAgentCall = findGatewayCall(
      (call) => call.method === "agent" && call.expectFinal === true,
    );
    const internalEvents =
      (directAgentCall?.params?.internalEvents as Array<{ announceType?: string }>) ?? [];
    expect(internalEvents[0]?.announceType).toBe("cron job");
  });

  it("regression, keeps child announce internal when requester is a cron run session", async () => {
    const cronSessionKey = "agent:main:cron:daily-check:run:run-123";

    await runAnnounceFlowForTest("run-cron-internal", {
      requesterSessionKey: cronSessionKey,
      requesterDisplayKey: cronSessionKey,
      requesterOrigin: { channel: "discord", to: "channel:cron-results", accountId: "acct-1" },
    });

    const directAgentCall = findFinalDirectAgentCall();
    expect(directAgentCall?.params?.sessionKey).toBe(cronSessionKey);
    expect(directAgentCall?.params?.deliver).toBe(false);
    expect(directAgentCall?.params?.channel).toBeUndefined();
    expect(directAgentCall?.params?.to).toBeUndefined();
    expect(directAgentCall?.params?.accountId).toBeUndefined();
  });

  it("regression, routes child announce to parent session instead of grandparent when parent session still exists", async () => {
    const parentSessionKey = "agent:main:subagent:parent";
    setupParentSessionFallback(parentSessionKey);
    // No sessionId on purpose: existence in store should still count as alive.
    sessionStore[parentSessionKey] = { updatedAt: Date.now() };

    await runAnnounceFlowForTest("run-parent-route", {
      requesterSessionKey: parentSessionKey,
      requesterDisplayKey: parentSessionKey,
      childSessionKey: `${parentSessionKey}:subagent:child`,
    });

    const directAgentCall = findFinalDirectAgentCall();
    expect(directAgentCall?.params?.sessionKey).toBe(parentSessionKey);
    expect(directAgentCall?.params?.deliver).toBe(false);
  });

  it("regression, falls back to grandparent only when parent subagent session is missing", async () => {
    const parentSessionKey = "agent:main:subagent:parent-missing";
    setupParentSessionFallback(parentSessionKey);

    await runAnnounceFlowForTest("run-parent-fallback", {
      requesterSessionKey: parentSessionKey,
      requesterDisplayKey: parentSessionKey,
      childSessionKey: `${parentSessionKey}:subagent:child`,
    });

    const directAgentCall = findFinalDirectAgentCall();
    expect(directAgentCall?.params?.sessionKey).toBe("agent:main:main");
    expect(directAgentCall?.params?.deliver).toBe(true);
    expect(directAgentCall?.params?.channel).toBe("discord");
    expect(directAgentCall?.params?.to).toBe("chan-main");
    expect(directAgentCall?.params?.accountId).toBe("acct-main");
  });

  it("steers immediately without blocking direct agent RPC for active internal webchat completion announce", async () => {
    embeddedPiRunActive = true;
    queueEmbeddedPiMessageResult = true;
    sessionStore["agent:main:main"] = {
      sessionId: "parent-webchat-active",
      queueMode: "steer",
    };

    const didAnnounce = await runAnnounceFlowForTest("run-webchat-active-steer", {
      requesterOrigin: { channel: "webchat" },
      expectsCompletionMessage: true,
    });

    expect(didAnnounce).toBe(true);
    expect(queuedEmbeddedMessages).toHaveLength(1);
    expect(queuedEmbeddedMessages[0]?.sessionId).toBe("parent-webchat-active");
    expect(queuedEmbeddedMessages[0]?.message).toContain("[Internal task completion event]");
    expect(findFinalDirectAgentCall()).toBeUndefined();
  });

  it("does not retry or fall back to steer when internal completion direct announce hits gateway timeout", async () => {
    vi.useFakeTimers();
    try {
      sessionStore["agent:main:main"] = {
        sessionId: "parent-webchat-race",
        queueMode: "steer",
      };
      // Parent appears idle when dispatch starts, then becomes busy while direct agent RPC times out.
      embeddedPiRunActive = false;
      queueEmbeddedPiMessageResult = true;
      callGatewayImpl = async (request) => {
        if (request.method === "chat.history") {
          return { messages: [] };
        }
        embeddedPiRunActive = true;
        throw new Error("gateway timeout after 90000ms");
      };

      const firstAttempt = await runAnnounceFlowForTest("run-webchat-timeout-dedupe", {
        requesterOrigin: { channel: "webchat" },
        expectsCompletionMessage: true,
      });
      expect(firstAttempt).toBe(false);
      expect(
        gatewayCalls.filter((call) => call.method === "agent" && call.expectFinal === true),
      ).toHaveLength(1);
      expect(queuedEmbeddedMessages).toHaveLength(0);

      // Even if cleanup retries while the parent is now active, do not switch to steer
      // because the same direct idempotencyKey is already accepted in the parent lane.
      const secondAttempt = await runAnnounceFlowForTest("run-webchat-timeout-dedupe", {
        requesterOrigin: { channel: "webchat" },
        expectsCompletionMessage: true,
      });
      expect(secondAttempt).toBe(false);
      expect(queuedEmbeddedMessages).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues active internal webchat completion announce with deliver=false in collect mode", async () => {
    vi.useFakeTimers();
    try {
      embeddedPiRunActive = true;
      sessionStore["agent:main:main"] = {
        sessionId: "parent-webchat-collect",
        channel: "webchat",
        queueMode: "collect",
      };
      configOverride = {
        session: defaultSessionConfig,
        messages: {
          queue: {
            mode: "collect",
            debounceMs: 10,
          },
        },
      };

      const didAnnounce = await runAnnounceFlowForTest("run-webchat-active-collect", {
        requesterOrigin: { channel: "webchat" },
        expectsCompletionMessage: true,
      });
      expect(didAnnounce).toBe(true);

      await vi.advanceTimersByTimeAsync(50);

      const queuedAgentCalls = gatewayCalls.filter((call) => call.method === "agent");
      expect(queuedAgentCalls).toHaveLength(1);
      expect(queuedAgentCalls[0]?.expectFinal).toBeUndefined();
      expect(queuedAgentCalls[0]?.params?.sessionKey).toBe("agent:main:main");
      expect(queuedAgentCalls[0]?.params?.deliver).toBe(false);
      expect(queuedAgentCalls[0]?.params?.channel).toBeUndefined();
      expect(queuedAgentCalls[0]?.params?.to).toBeUndefined();
      expect(queuedAgentCalls[0]?.params?.message).toContain("[Internal task completion event]");
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves external delivery target when queued announce drains for external channel", async () => {
    vi.useFakeTimers();
    try {
      embeddedPiRunActive = true;
      sessionStore["agent:main:main"] = {
        sessionId: "parent-discord-collect",
        queueMode: "collect",
      };
      configOverride = {
        session: defaultSessionConfig,
        messages: {
          queue: {
            mode: "collect",
            debounceMs: 10,
          },
        },
      };
      let agentCalls = 0;
      callGatewayImpl = async (request) => {
        if (request.method === "chat.history") {
          return { messages: [] };
        }
        if (request.method === "agent") {
          agentCalls += 1;
          if (agentCalls === 1 && request.expectFinal === true) {
            throw new Error("direct failed");
          }
        }
        return {};
      };

      const didAnnounce = await runAnnounceFlowForTest("run-discord-queue-fallback", {
        requesterOrigin: { channel: "discord", to: "channel:123", accountId: "acct-1" },
        expectsCompletionMessage: true,
      });
      expect(didAnnounce).toBe(true);

      await vi.advanceTimersByTimeAsync(50);

      const queuedCall = gatewayCalls.find(
        (call) => call.method === "agent" && call.expectFinal !== true,
      );
      expect(queuedCall).toBeDefined();
      expect(queuedCall?.params?.deliver).toBe(true);
      expect(queuedCall?.params?.channel).toBe("discord");
      expect(queuedCall?.params?.to).toBe("channel:123");
      expect(queuedCall?.params?.accountId).toBe("acct-1");
    } finally {
      vi.useRealTimers();
    }
  });
});
