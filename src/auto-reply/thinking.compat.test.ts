import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { ModelCompatSchema } from "../config/zod-schema.core.js";
import { listThinkingLevels, normalizeThinkLevel, supportsXHighThinking } from "./thinking.js";

const cfg = {
  models: {
    providers: {
      ddww: {
        api: "openai-responses",
        baseUrl: "http://127.0.0.1:1/v1",
        models: [
          {
            id: "gpt-6.1-terra",
            name: "Terra",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 1000,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            compat: {
              supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
            },
          },
        ],
      },
    },
  },
} as OpenClawConfig;

describe("configured reasoning capabilities", () => {
  it("keeps max distinct and normalizes none to off", () => {
    expect(normalizeThinkLevel("max")).toBe("max");
    expect(normalizeThinkLevel("maximum")).toBe("max");
    expect(normalizeThinkLevel("none")).toBe("off");
  });
  it("advertises exactly the custom endpoint's accepted efforts", () => {
    expect(listThinkingLevels("ddww", "gpt-6.1-terra", cfg)).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(supportsXHighThinking("ddww", "gpt-6.1-terra", cfg)).toBe(true);
    expect(listThinkingLevels("ddww", "unconfigured-model", cfg)).not.toContain("max");
  });
  it("honors explicit reasoning=false", () => {
    const disabled = structuredClone(cfg);
    disabled.models!.providers!.ddww.models[0].reasoning = false;
    expect(listThinkingLevels("ddww", "gpt-6.1-terra", disabled)).toEqual(["off"]);
  });
  it("keeps legacy endpoints opt-in even when reasoning is disabled", () => {
    const legacy = structuredClone(cfg);
    const model = legacy.models!.providers!.ddww.models[0];
    model.reasoning = false;
    delete model.compat;
    expect(listThinkingLevels("ddww", "gpt-6.1-terra", legacy)).toContain("high");
    expect(listThinkingLevels("ddww", "gpt-6.1-terra", legacy)).not.toContain("max");
  });
  it("validates the new configuration field", () => {
    expect(
      ModelCompatSchema.safeParse({ supportedReasoningEfforts: ["none", "xhigh", "max"] }).success,
    ).toBe(true);
    expect(ModelCompatSchema.safeParse({ supportedReasoningEfforts: ["unknown"] }).success).toBe(
      false,
    );
  });
});
