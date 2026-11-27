import type { Api, Model } from "@mariozechner/pi-ai";
import type { OpenClawConfig } from "../config/config.js";

/** Use the selected route on each attempt, including after a model fallback. */
export function resolveMemoryPromptMode(
  config: OpenClawConfig | undefined,
  model: Pick<Model<Api>, "provider" | "id" | "api">,
): "inline" | "turn-tail" {
  const entry = config?.agents?.defaults?.models?.[`${model.provider}/${model.id}`];
  return model.api === "openai-responses" && entry?.memoryPromptMode === "turn-tail"
    ? "turn-tail"
    : "inline";
}
