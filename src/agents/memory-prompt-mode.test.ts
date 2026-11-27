import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resolveMemoryPromptMode } from "./memory-prompt-mode.js";

describe("resolveMemoryPromptMode", () => {
  const route = { provider: "relay", id: "chat", api: "openai-responses" } as const;
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        models: {
          "relay/chat": { alias: "assistant", memoryPromptMode: "turn-tail" },
          "relay/other": { memoryPromptMode: "inline" },
        },
      },
    },
  };

  it("enables turn-tail only for the configured Responses route", () => {
    expect(resolveMemoryPromptMode(config, route)).toBe("turn-tail");
    expect(resolveMemoryPromptMode(config, { ...route, id: "other" })).toBe("inline");
    expect(resolveMemoryPromptMode(config, { ...route, provider: "fallback" })).toBe("inline");
    expect(resolveMemoryPromptMode(config, { ...route, api: "openai-completions" })).toBe("inline");
  });

  it("keeps the inline default, including when the name appears only in provider params", () => {
    expect(resolveMemoryPromptMode(undefined, route)).toBe("inline");
    expect(
      resolveMemoryPromptMode(
        {
          agents: {
            defaults: { models: { "relay/chat": { params: { memoryPromptMode: "turn-tail" } } } },
          },
        },
        route,
      ),
    ).toBe("inline");
  });
});
