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

  it("rejects unsupported efforts before requesting a response", () => {
    const cfg = config();
    cfg.models!.providers!.ddww.models[0].compat!.supportedReasoningEfforts = ["low", "high"];
    const agent = { streamFn: streamSimpleOpenAIResponses as StreamFn };
    applyExtraParamsToAgent(agent, cfg, "ddww", model.id, undefined, "max");
    expect(() => agent.streamFn(model, { messages: [] })).toThrow(
      'Reasoning effort "max" is not supported',
    );
  });
});
