import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTwoTierRunTimeoutController,
  resolveLlmIdleTimeoutMs,
  resolveRunTimeoutBudget,
  wrapStreamFnWithIdleTimeout,
  wrapStreamFnWithSoftWrapUp,
} from "./run-timeout-controller.js";

describe("run-timeout-controller", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("resolveRunTimeoutBudget", () => {
    it("defaults 15m base timeout to 30m hard ceiling with 5m extensions and 3m wrap-up", () => {
      const budget = resolveRunTimeoutBudget({ baseTimeoutMs: 900_000 });
      expect(budget).toEqual({
        baseTimeoutMs: 900_000,
        hardMaxTimeoutMs: 1_800_000,
        extensionStepMs: 300_000,
        wrapUpLeadMs: 180_000,
        progressExtensionEnabled: true,
      });
    });

    it("does not extend short (<60s) or probe timeouts by default", () => {
      expect(resolveRunTimeoutBudget({ baseTimeoutMs: 10_000 }).progressExtensionEnabled).toBe(
        false,
      );
      expect(
        resolveRunTimeoutBudget({ baseTimeoutMs: 900_000, isProbeSession: true })
          .progressExtensionEnabled,
      ).toBe(false);
    });

    it("honors explicit maxTimeoutSeconds override and 0 opt-out", () => {
      const disabled = resolveRunTimeoutBudget({
        baseTimeoutMs: 900_000,
        cfg: { agents: { defaults: { maxTimeoutSeconds: 0 } } },
      });
      expect(disabled.hardMaxTimeoutMs).toBe(900_000);
      expect(disabled.progressExtensionEnabled).toBe(false);

      const custom = resolveRunTimeoutBudget({
        baseTimeoutMs: 900_000,
        cfg: { agents: { defaults: { maxTimeoutSeconds: 2400 } } },
      });
      expect(custom.hardMaxTimeoutMs).toBe(2_400_000);
      expect(custom.progressExtensionEnabled).toBe(true);
    });
  });

  describe("resolveLlmIdleTimeoutMs", () => {
    it("uses 360s for max/xhigh thinking and 180s for standard thinking by default", () => {
      expect(
        resolveLlmIdleTimeoutMs({
          baseTimeoutMs: 900_000,
          hardMaxTimeoutMs: 1_800_000,
          thinkLevel: "max",
        }),
      ).toBe(360_000);
      expect(
        resolveLlmIdleTimeoutMs({
          baseTimeoutMs: 900_000,
          hardMaxTimeoutMs: 1_800_000,
          thinkLevel: "high",
        }),
      ).toBe(180_000);
    });

    it("disables idle timeout when llmIdleTimeoutSeconds=0 or for short/probe runs", () => {
      expect(
        resolveLlmIdleTimeoutMs({
          baseTimeoutMs: 900_000,
          hardMaxTimeoutMs: 1_800_000,
          thinkLevel: "max",
          cfg: { agents: { defaults: { llmIdleTimeoutSeconds: 0 } } },
        }),
      ).toBeUndefined();
      expect(
        resolveLlmIdleTimeoutMs({
          baseTimeoutMs: 10_000,
          hardMaxTimeoutMs: 10_000,
          thinkLevel: "high",
        }),
      ).toBeUndefined();
    });
  });

  describe("createTwoTierRunTimeoutController", () => {
    it("fires base_timeout when no progress extends the deadline", () => {
      vi.useFakeTimers();
      let now = 1_000_000;
      const onTimeout = vi.fn();
      const budget = resolveRunTimeoutBudget({ baseTimeoutMs: 900_000 });
      const controller = createTwoTierRunTimeoutController({
        budget,
        now: () => now,
        onTimeout,
      });

      now += 900_000;
      vi.advanceTimersByTime(900_000);

      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(onTimeout).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "base_timeout",
          extensions: 0,
        }),
      );
      controller.dispose();
    });

    it("extends on forward progress and caps strictly at hardMaxTimeoutMs", () => {
      vi.useFakeTimers();
      let now = 1_000_000;
      const onExtend = vi.fn();
      const onTimeout = vi.fn();
      const budget = resolveRunTimeoutBudget({ baseTimeoutMs: 900_000 });
      const controller = createTwoTierRunTimeoutController({
        budget,
        now: () => now,
        onExtend,
        onTimeout,
      });

      // Early progress at 5m does not push past 15m base deadline.
      now += 300_000;
      vi.advanceTimersByTime(300_000);
      expect(controller.noteProgress("tool_end")).toBe(false);

      // Progress at 12m extends deadline from 15m -> 17m (12m + 5m).
      now += 420_000;
      vi.advanceTimersByTime(420_000);
      expect(controller.noteProgress("tool_end")).toBe(true);
      expect(onExtend).toHaveBeenCalledTimes(1);

      // Passing 15m does NOT time out because deadline is now 17m.
      now += 180_000;
      vi.advanceTimersByTime(180_000);
      expect(onTimeout).not.toHaveBeenCalled();

      // Keep making progress every 3m (< 5m extension window) until reaching the 30m hard ceiling.
      for (const deltaMs of [180_000, 180_000, 180_000, 180_000]) {
        controller.noteProgress("tool_end");
        now += deltaMs;
        vi.advanceTimersByTime(deltaMs);
      }
      controller.noteProgress("tool_end");
      expect(onTimeout).not.toHaveBeenCalled();

      // Advance to the 30m hard ceiling: must fire hard_timeout.
      const remainingToHard = 1_000_000 + 1_800_000 - now;
      now += remainingToHard;
      vi.advanceTimersByTime(remainingToHard);

      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(onTimeout).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "hard_timeout",
          hardMaxTimeoutMs: 1_800_000,
        }),
      );
      controller.dispose();
    });

    it("fires progress_timeout when an extended run stops making progress", () => {
      vi.useFakeTimers();
      let now = 1_000_000;
      const onTimeout = vi.fn();
      const budget = resolveRunTimeoutBudget({ baseTimeoutMs: 900_000 });
      const controller = createTwoTierRunTimeoutController({
        budget,
        now: () => now,
        onTimeout,
      });

      // Progress at 14m extends deadline to 19m (14m + 5m).
      now += 840_000;
      vi.advanceTimersByTime(840_000);
      expect(controller.noteProgress("tool_end")).toBe(true);

      // Stall for 5m -> fires at 19m, well before the 30m hard cap.
      now += 300_000;
      vi.advanceTimersByTime(300_000);

      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(onTimeout).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "progress_timeout",
          extensions: 1,
        }),
      );
      controller.dispose();
    });
  });

  describe("wrapStreamFnWithSoftWrapUp", () => {
    it("injects a one-shot wrap-up hint onto the tail toolResult without mutating input", () => {
      const seenContexts: Array<{ messages: AgentMessage[] }> = [];
      const baseStreamFn = vi.fn((_model, context) => {
        seenContexts.push(context as { messages: AgentMessage[] });
        return {} as ReturnType<StreamFn>;
      }) as unknown as StreamFn;

      let remainingMs = 400_000;
      const onInject = vi.fn();
      const wrapped = wrapStreamFnWithSoftWrapUp({
        baseStreamFn,
        wrapUpLeadMs: 180_000,
        getRemainingHardMs: () => remainingMs,
        onInject,
      });

      const originalToolResult = {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "exec",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 1,
      } as unknown as AgentMessage;

      // Plenty of time left: no injection.
      void wrapped({} as never, { messages: [originalToolResult] } as never, undefined);
      expect(onInject).not.toHaveBeenCalled();

      // Within 3m wrap-up window: inject once onto a shallow copy.
      remainingMs = 120_000;
      void wrapped({} as never, { messages: [originalToolResult] } as never, undefined);
      expect(onInject).toHaveBeenCalledTimes(1);
      expect((originalToolResult as { content: unknown[] }).content).toHaveLength(1);
      const injectedMsg = seenContexts[1]?.messages[0] as
        | { content: Array<{ text: string }> }
        | undefined;
      expect(injectedMsg?.content).toHaveLength(2);
      expect(injectedMsg?.content[1]?.text).toContain("System time-budget notice");

      // Second call after injection must not inject again.
      void wrapped({} as never, { messages: [originalToolResult] } as never, undefined);
      expect(onInject).toHaveBeenCalledTimes(1);
    });
  });

  describe("wrapStreamFnWithIdleTimeout", () => {
    it("aborts and rejects when stream emits no events within idleTimeoutMs", async () => {
      vi.useFakeTimers();
      let capturedSignal: AbortSignal | undefined;
      const onIdleTimeout = vi.fn();
      const hangingStreamFn: StreamFn = (_model, _context, options) => {
        capturedSignal = options?.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise(() => {}),
            };
          },
        } as unknown as ReturnType<StreamFn>;
      };

      const wrapped = wrapStreamFnWithIdleTimeout({
        baseStreamFn: hangingStreamFn,
        idleTimeoutMs: 5_000,
        onIdleTimeout,
      });

      const stream = wrapped({} as never, { messages: [] } as never, {});
      const iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      const pending = iterator.next();
      const expectation = expect(pending).rejects.toThrow("timed out after 5s");

      await vi.advanceTimersByTimeAsync(5_000);
      await expectation;
      expect(capturedSignal?.aborted).toBe(true);
      expect(onIdleTimeout).toHaveBeenCalledTimes(1);
    });

    it("resets the idle timer on every streamed event and completes normally", async () => {
      vi.useFakeTimers();
      const streamingFn: StreamFn = () => {
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise((resolve) => setTimeout(resolve, 3_000));
            yield { type: "delta", text: "a" };
            await new Promise((resolve) => setTimeout(resolve, 3_000));
            yield { type: "delta", text: "b" };
          },
        } as unknown as ReturnType<StreamFn>;
      };

      const wrapped = wrapStreamFnWithIdleTimeout({
        baseStreamFn: streamingFn,
        idleTimeoutMs: 5_000,
      });

      const stream = wrapped({} as never, { messages: [] } as never, {});
      const received: unknown[] = [];
      const consume = (async () => {
        for await (const chunk of stream as AsyncIterable<unknown>) {
          received.push(chunk);
        }
      })();

      await vi.advanceTimersByTimeAsync(6_500);
      await consume;
      expect(received).toHaveLength(2);
    });
  });
});
