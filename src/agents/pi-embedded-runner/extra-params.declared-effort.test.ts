import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import { streamSimpleOpenAIResponses } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { applyExtraParamsToAgent } from "./extra-params.js";

const model: Model<"openai-responses"> = {
  id: "gpt-6.1-terra",
  name: "gpt-6.1-terra",
  provider: "ddww",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:1/v1",
  reasoning: true,
  input: ["text"],
  contextWindow: 128000,
  maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function config(): OpenClawConfig {
  return {
    models: {
      providers: {
        ddww: {
          baseUrl: model.baseUrl,
          api: "openai-responses",
          models: [
            {
              ...model,
              compat: {
                supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
              },
            },
          ],
        },
      },
    },
  };
}

describe("declared reasoning effort transport", () => {
  it.each(["off", "low", "medium", "high", "xhigh", "max"] as const)(
    "preserves %s in the real SDK payload before any network request",
    async (level) => {
      // Simulate PI's older internal budget enum. The request must retain the requested level.
      const internalReasoning = level === "off" ? undefined : "high";
      const agent = { streamFn: streamSimpleOpenAIResponses as StreamFn };
      applyExtraParamsToAgent(agent, config(), "ddww", model.id, undefined, level);
      let payload: Record<string, unknown> | undefined;
      const stream = await agent.streamFn(
        model,
        { messages: [{ role: "user", content: "test", timestamp: 0 }] },
        {
          apiKey: "not-a-real-key",
          reasoning: internalReasoning,
          onPayload(value) {
            payload = value as Record<string, unknown>;
            throw new Error("STOP_BEFORE_NETWORK");
          },
        },
      );
      const result = await stream.result();
      expect(result.errorMessage).toBe("STOP_BEFORE_NETWORK");
      expect(payload?.reasoning).toMatchObject({ effort: level === "off" ? "none" : level });
    },
  );

  it("leaves undeclared endpoints unchanged", () => {
    const payload = { reasoning: { effort: "high" } };
    const base: StreamFn = (m, _context, options) => {
      options?.onPayload?.(payload, m);
      return {} as ReturnType<StreamFn>;
    };
    const agent = { streamFn: base };
    applyExtraParamsToAgent(agent, {}, "ddww", model.id, undefined, "max");
    void agent.streamFn(model, { messages: [] });
    expect(payload.reasoning.effort).toBe("high");
  });

  it("does not inject effort into an unrelated fallback model", () => {
    const payload = {};
    const agent = {
      streamFn: ((m, _context, options) => {
        options?.onPayload?.(payload, m);
        return {} as ReturnType<StreamFn>;
      }) as StreamFn,
    };
    applyExtraParamsToAgent(agent, config(), "ddww", model.id, undefined, "max");
    void agent.streamFn({ ...model, id: "other-model" }, { messages: [] });
    expect(payload).not.toHaveProperty("reasoning");
  });

  it("rejects unsupported efforts before requesting a response and lists supported values", () => {
    const cfg = config();
    cfg.models!.providers!.ddww.models[0].compat!.supportedReasoningEfforts = ["low", "high"];
    const agent = { streamFn: streamSimpleOpenAIResponses as StreamFn };
    applyExtraParamsToAgent(agent, cfg, "ddww", model.id, undefined, "max");
    expect(() => agent.streamFn(model, { messages: [] })).toThrow(
      /Reasoning effort "max" is not supported.*Supported values are: 'low', 'high'/,
    );
  });

  it("clamps thinkingLevel=off to the lowest supported effort when none is not declared", () => {
    const cfg = config();
    cfg.models!.providers!.ddww.models[0].compat!.supportedReasoningEfforts = [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ];
    let observedEffort: unknown;
    const base: StreamFn = (m, _context, options) => {
      const payload: Record<string, unknown> = {};
      options?.onPayload?.(payload, m);
      observedEffort = (payload.reasoning as Record<string, unknown> | undefined)?.effort;
      return {} as ReturnType<StreamFn>;
    };
    const agent = { streamFn: base };
    applyExtraParamsToAgent(agent, cfg, "ddww", model.id, undefined, "off");
    void agent.streamFn(model, { messages: [] });
    expect(observedEffort).toBe("low");
  });

  it("keeps max effort unchanged across tool continuations by default to preserve prompt cache", () => {
    const observedEfforts: Array<unknown> = [];
    const base: StreamFn = (m, _context, options) => {
      const payload: Record<string, unknown> = {};
      options?.onPayload?.(payload, m);
      observedEfforts.push((payload.reasoning as Record<string, unknown> | undefined)?.effort);
      return {} as ReturnType<StreamFn>;
    };
    const agent = { streamFn: base };
    applyExtraParamsToAgent(agent, config(), "ddww", model.id, undefined, "max", undefined, {
      timeoutMs: 900_000,
      now: () => 1_000,
    });

    const userContext = { messages: [{ role: "user" as const, content: "plan", timestamp: 1 }] };
    const toolContext = {
      messages: [
        { role: "user" as const, content: "plan", timestamp: 1 },
        {
          role: "toolResult" as const,
          toolCallId: "call_1",
          toolName: "exec",
          content: [{ type: "text" as const, text: "ok" }],
          isError: false,
          timestamp: 2,
        },
      ],
    };

    void agent.streamFn(model, userContext);
    for (let i = 0; i < 6; i++) {
      void agent.streamFn(model, toolContext);
    }

    expect(observedEfforts).toEqual(["max", "max", "max", "max", "max", "max", "max"]);
  });

  it("steps down max effort one-way to high on the 4th tool continuation when explicitly configured", () => {
    const observedEfforts: Array<unknown> = [];
    const base: StreamFn = (m, _context, options) => {
      const payload: Record<string, unknown> = {};
      options?.onPayload?.(payload, m);
      observedEfforts.push((payload.reasoning as Record<string, unknown> | undefined)?.effort);
      return {} as ReturnType<StreamFn>;
    };
    const stepDownCfg = config();
    stepDownCfg.agents = {
      defaults: {
        models: {
          [`ddww/${model.id}`]: {
            params: { toolLoopReasoningEffort: "high" },
          },
        },
      },
    };
    const agent = { streamFn: base };
    applyExtraParamsToAgent(agent, stepDownCfg, "ddww", model.id, undefined, "max", undefined, {
      timeoutMs: 900_000,
      now: () => 1_000,
    });

    const userContext = { messages: [{ role: "user" as const, content: "plan", timestamp: 1 }] };
    const toolContext = {
      messages: [
        { role: "user" as const, content: "plan", timestamp: 1 },
        {
          role: "toolResult" as const,
          toolCallId: "call_1",
          toolName: "exec",
          content: [{ type: "text" as const, text: "ok" }],
          isError: false,
          timestamp: 2,
        },
      ],
    };

    // Initial user prompt + first 3 tool continuations keep max.
    void agent.streamFn(model, userContext);
    void agent.streamFn(model, toolContext);
    void agent.streamFn(model, toolContext);
    void agent.streamFn(model, toolContext);
    // 4th tool continuation steps down to high and stays latched even if a user message follows.
    void agent.streamFn(model, toolContext);
    void agent.streamFn(model, toolContext);
    void agent.streamFn(model, userContext);

    expect(observedEfforts).toEqual(["max", "max", "max", "max", "high", "high", "high"]);
  });

  it("steps down max effort early when elapsed time reaches 40% of run timeout budget if explicitly configured", () => {
    const observedEfforts: Array<unknown> = [];
    const base: StreamFn = (m, _context, options) => {
      const payload: Record<string, unknown> = {};
      options?.onPayload?.(payload, m);
      observedEfforts.push((payload.reasoning as Record<string, unknown> | undefined)?.effort);
      return {} as ReturnType<StreamFn>;
    };
    const stepDownCfg = config();
    stepDownCfg.agents = {
      defaults: {
        models: {
          [`ddww/${model.id}`]: {
            params: { toolLoopReasoningEffort: "high" },
          },
        },
      },
    };
    let clockMs = 10_000;
    const agent = { streamFn: base };
    applyExtraParamsToAgent(agent, stepDownCfg, "ddww", model.id, undefined, "max", undefined, {
      timeoutMs: 900_000,
      now: () => clockMs,
    });

    const userContext = { messages: [{ role: "user" as const, content: "plan", timestamp: 1 }] };
    const toolContext = {
      messages: [
        { role: "user" as const, content: "plan", timestamp: 1 },
        {
          role: "toolResult" as const,
          toolCallId: "call_1",
          toolName: "exec",
          content: [{ type: "text" as const, text: "ok" }],
          isError: false,
          timestamp: 2,
        },
      ],
    };

    void agent.streamFn(model, userContext); // t=0s -> max
    clockMs += 180_000; // t=180s (20%)
    void agent.streamFn(model, toolContext); // toolStep 1 -> max
    clockMs += 180_000; // t=360s (40% of 900s!)
    void agent.streamFn(model, toolContext); // toolStep 2, elapsed budget hit -> high!
    clockMs += 20_000;
    void agent.streamFn(model, toolContext); // stays latched at high

    expect(observedEfforts).toEqual(["max", "max", "high", "high"]);
  });

  it("forwards prompt_cache_retention=24h for custom openai-responses models and resists undefined option clobber", async () => {
    const cfg = config();
    cfg.agents = {
      defaults: {
        models: {
          [`ddww/${model.id}`]: {
            params: { cacheRetention: "long" },
          },
        },
      },
    };

    const agent = { streamFn: streamSimpleOpenAIResponses as StreamFn };
    applyExtraParamsToAgent(agent, cfg, "ddww", model.id, undefined, "high");
    let payload: Record<string, unknown> | undefined;
    const stream = await agent.streamFn(
      model,
      { messages: [{ role: "user", content: "test", timestamp: 0 }] },
      {
        apiKey: "not-a-real-key",
        sessionId: "sess-cache-24h",
        // Own-property undefined must not clobber configured cacheRetention (#106069).
        cacheRetention: undefined,
        onPayload(value) {
          payload = value as Record<string, unknown>;
          throw new Error("STOP_BEFORE_NETWORK");
        },
      },
    );
    const result = await stream.result();
    expect(result.errorMessage).toBe("STOP_BEFORE_NETWORK");
    expect(payload?.prompt_cache_key).toBe("sess-cache-24h");
    expect(payload?.prompt_cache_retention).toBe("24h");

    // supportsLongCacheRetention: false suppresses prompt_cache_retention while keeping prompt_cache_key.
    const disabledCompatModel = {
      ...model,
      compat: { supportsLongCacheRetention: false },
    } as unknown as Model<"openai-responses">;
    let disabledPayload: Record<string, unknown> | undefined;
    const disabledStream = await agent.streamFn(
      disabledCompatModel,
      { messages: [{ role: "user", content: "test", timestamp: 0 }] },
      {
        apiKey: "not-a-real-key",
        sessionId: "sess-cache-no-24h",
        onPayload(value) {
          disabledPayload = value as Record<string, unknown>;
          throw new Error("STOP_BEFORE_NETWORK");
        },
      },
    );
    await disabledStream.result();
    expect(disabledPayload?.prompt_cache_key).toBe("sess-cache-no-24h");
    expect(disabledPayload?.prompt_cache_retention).toBeUndefined();

    // cacheRetention: "none" strips both prompt_cache_key and prompt_cache_retention.
    const noneCfg = config();
    noneCfg.agents = {
      defaults: {
        models: {
          [`ddww/${model.id}`]: {
            params: { cacheRetention: "none" },
          },
        },
      },
    };
    const noneAgent = { streamFn: streamSimpleOpenAIResponses as StreamFn };
    applyExtraParamsToAgent(noneAgent, noneCfg, "ddww", model.id, undefined, "high");
    let nonePayload: Record<string, unknown> | undefined;
    const noneStream = await noneAgent.streamFn(
      model,
      { messages: [{ role: "user", content: "test", timestamp: 0 }] },
      {
        apiKey: "not-a-real-key",
        sessionId: "sess-cache-none",
        onPayload(value) {
          nonePayload = value as Record<string, unknown>;
          throw new Error("STOP_BEFORE_NETWORK");
        },
      },
    );
    await noneStream.result();
    expect(nonePayload?.prompt_cache_key).toBeUndefined();
    expect(nonePayload?.prompt_cache_retention).toBeUndefined();
  });

  it("keeps high effort unchanged across tool continuations and respects explicit opt-out", () => {
    const toolContext = {
      messages: [
        { role: "user" as const, content: "go", timestamp: 1 },
        {
          role: "toolResult" as const,
          toolCallId: "call_1",
          toolName: "exec",
          content: [{ type: "text" as const, text: "ok" }],
          isError: false,
          timestamp: 2,
        },
      ],
    };

    // high level should never step down by default.
    const highEfforts: Array<unknown> = [];
    const highAgent = {
      streamFn: ((m, _context, options) => {
        const payload: Record<string, unknown> = {};
        options?.onPayload?.(payload, m);
        highEfforts.push((payload.reasoning as Record<string, unknown> | undefined)?.effort);
        return {} as ReturnType<StreamFn>;
      }) as StreamFn,
    };
    applyExtraParamsToAgent(highAgent, config(), "ddww", model.id, undefined, "high", undefined, {
      timeoutMs: 900_000,
      now: () => 999_999,
    });
    for (let i = 0; i < 6; i++) {
      void highAgent.streamFn(model, toolContext);
    }
    expect(highEfforts).toEqual(["high", "high", "high", "high", "high", "high"]);

    // Explicit opt-out via model params disables step-down for max.
    const optOutCfg = config();
    optOutCfg.agents = {
      defaults: {
        models: {
          [`ddww/${model.id}`]: {
            params: { toolLoopReasoningEffort: false },
          },
        },
      },
    };
    const optOutEfforts: Array<unknown> = [];
    const optOutAgent = {
      streamFn: ((m, _context, options) => {
        const payload: Record<string, unknown> = {};
        options?.onPayload?.(payload, m);
        optOutEfforts.push((payload.reasoning as Record<string, unknown> | undefined)?.effort);
        return {} as ReturnType<StreamFn>;
      }) as StreamFn,
    };
    applyExtraParamsToAgent(optOutAgent, optOutCfg, "ddww", model.id, undefined, "max", undefined, {
      timeoutMs: 900_000,
      now: () => 999_999,
    });
    for (let i = 0; i < 6; i++) {
      void optOutAgent.streamFn(model, toolContext);
    }
    expect(optOutEfforts).toEqual(["max", "max", "max", "max", "max", "max"]);
  });
});
