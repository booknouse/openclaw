import { setCliSessionId } from "../../agents/cli-session.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { isCliProvider } from "../../agents/model-selection.js";
import {
  derivePromptTokens,
  deriveSessionTotalTokens,
  hasNonzeroUsage,
} from "../../agents/usage.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  mergeSessionEntry,
  setSessionRuntimeModel,
  type SessionEntry,
  updateSessionStore,
} from "../../config/sessions.js";

type RunResult = Awaited<
  ReturnType<(typeof import("../../agents/pi-embedded.js"))["runEmbeddedPiAgent"]>
>;

export async function updateSessionStoreAfterAgentRun(params: {
  cfg: OpenClawConfig;
  contextTokensOverride?: number;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  sessionStore: Record<string, SessionEntry>;
  defaultProvider: string;
  defaultModel: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  result: RunResult;
}) {
  const {
    cfg,
    sessionId,
    sessionKey,
    storePath,
    sessionStore,
    defaultProvider,
    defaultModel,
    fallbackProvider,
    fallbackModel,
    result,
  } = params;

  const usage = result.meta.agentMeta?.usage;
  const lastCallUsage = result.meta.agentMeta?.lastCallUsage;
  const promptTokens = result.meta.agentMeta?.promptTokens;
  const rawCompactionTokensAfter = result.meta.agentMeta?.compactionTokensAfter;
  const compactionTokensAfter =
    typeof rawCompactionTokensAfter === "number" &&
    Number.isFinite(rawCompactionTokensAfter) &&
    rawCompactionTokensAfter > 0
      ? Math.floor(rawCompactionTokensAfter)
      : undefined;
  const compactionsThisRun = Math.max(0, result.meta.agentMeta?.compactionCount ?? 0);
  const modelUsed = result.meta.agentMeta?.model ?? fallbackModel ?? defaultModel;
  const providerUsed = result.meta.agentMeta?.provider ?? fallbackProvider ?? defaultProvider;
  const contextTokens =
    resolveContextTokensForModel({
      cfg,
      provider: providerUsed,
      model: modelUsed,
      contextTokensOverride: params.contextTokensOverride,
      fallbackContextTokens: DEFAULT_CONTEXT_TOKENS,
    }) ?? DEFAULT_CONTEXT_TOKENS;

  const entry = sessionStore[sessionKey] ?? {
    sessionId,
    updatedAt: Date.now(),
  };
  const next: SessionEntry = {
    ...entry,
    sessionId,
    updatedAt: Date.now(),
    contextTokens,
  };
  setSessionRuntimeModel(next, {
    provider: providerUsed,
    model: modelUsed,
  });
  if (isCliProvider(providerUsed, cfg)) {
    const cliSessionId = result.meta.agentMeta?.sessionId?.trim();
    if (cliSessionId) {
      setCliSessionId(next, providerUsed, cliSessionId);
    }
  }
  next.abortedLastRun = result.meta.aborted ?? false;
  if (result.meta.systemPromptReport) {
    next.systemPromptReport = result.meta.systemPromptReport;
  }
  const hasUsage = hasNonzeroUsage(usage);
  const lastCallPromptTokens = derivePromptTokens(lastCallUsage);
  const hasPromptTokens =
    typeof promptTokens === "number" && Number.isFinite(promptTokens) && promptTokens > 0;
  const hasFreshContextSnapshot = lastCallPromptTokens !== undefined || hasPromptTokens;
  if (hasUsage || hasFreshContextSnapshot || compactionTokensAfter !== undefined) {
    const totalTokens = hasFreshContextSnapshot
      ? deriveSessionTotalTokens({
          usage: lastCallPromptTokens !== undefined ? lastCallUsage : undefined,
          contextTokens,
          promptTokens,
        })
      : undefined;
    if (typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens > 0) {
      if (hasUsage) {
        next.inputTokens = usage.input ?? 0;
        next.outputTokens = usage.output ?? 0;
        const cacheUsage = lastCallPromptTokens !== undefined ? lastCallUsage : undefined;
        next.cacheRead = cacheUsage?.cacheRead ?? 0;
        next.cacheWrite = cacheUsage?.cacheWrite ?? 0;
      }
      next.totalTokens = totalTokens;
      next.totalTokensFresh = true;
    } else if (compactionTokensAfter !== undefined) {
      next.totalTokens = compactionTokensAfter;
      next.totalTokensFresh = true;
      next.inputTokens = undefined;
      next.outputTokens = undefined;
      next.cacheRead = undefined;
      next.cacheWrite = undefined;
    } else {
      if (hasUsage) {
        next.inputTokens = usage.input ?? 0;
        next.outputTokens = usage.output ?? 0;
        next.cacheRead = 0;
        next.cacheWrite = 0;
      }
      next.totalTokens = undefined;
      next.totalTokensFresh = false;
    }
  } else if (compactionsThisRun > 0) {
    next.totalTokensFresh = false;
    next.inputTokens = undefined;
    next.outputTokens = undefined;
    next.cacheRead = undefined;
    next.cacheWrite = undefined;
  }
  if (compactionsThisRun > 0) {
    next.compactionCount = (entry.compactionCount ?? 0) + compactionsThisRun;
  }
  const persisted = await updateSessionStore(storePath, (store) => {
    const merged = mergeSessionEntry(store[sessionKey], next);
    store[sessionKey] = merged;
    return merged;
  });
  sessionStore[sessionKey] = persisted;
}
