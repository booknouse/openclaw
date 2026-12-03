import { setCliSessionId } from "../../agents/cli-session.js";
import {
  derivePromptTokens,
  deriveSessionTotalTokens,
  hasNonzeroUsage,
  type NormalizedUsage,
} from "../../agents/usage.js";
import {
  type SessionSystemPromptReport,
  type SessionEntry,
  updateSessionStoreEntry,
} from "../../config/sessions.js";
import { logVerbose } from "../../globals.js";

function applyCliSessionIdToSessionPatch(
  params: {
    providerUsed?: string;
    cliSessionId?: string;
  },
  entry: SessionEntry,
  patch: Partial<SessionEntry>,
): Partial<SessionEntry> {
  const cliProvider = params.providerUsed ?? entry.modelProvider;
  if (params.cliSessionId && cliProvider) {
    const nextEntry = { ...entry, ...patch };
    setCliSessionId(nextEntry, cliProvider, params.cliSessionId);
    return {
      ...patch,
      cliSessionIds: nextEntry.cliSessionIds,
      claudeCliSessionId: nextEntry.claudeCliSessionId,
    };
  }
  return patch;
}

export async function persistSessionUsageUpdate(params: {
  storePath?: string;
  sessionKey?: string;
  usage?: NormalizedUsage;
  /**
   * Usage from the last individual API call (not accumulated). When provided,
   * this is used for `totalTokens` instead of the accumulated `usage` so that
   * context-window utilization reflects the actual current context size rather
   * than the sum of input tokens across all API calls in the run.
   */
  lastCallUsage?: NormalizedUsage;
  modelUsed?: string;
  providerUsed?: string;
  contextTokensUsed?: number;
  promptTokens?: number;
  compactionTokensAfter?: number;
  systemPromptReport?: SessionSystemPromptReport;
  cliSessionId?: string;
  logLabel?: string;
}): Promise<void> {
  const { storePath, sessionKey } = params;
  if (!storePath || !sessionKey) {
    return;
  }

  const label = params.logLabel ? `${params.logLabel} ` : "";
  const hasUsage = hasNonzeroUsage(params.usage);
  const lastCallPromptTokens = derivePromptTokens(params.lastCallUsage);
  const hasPromptTokens =
    typeof params.promptTokens === "number" &&
    Number.isFinite(params.promptTokens) &&
    params.promptTokens > 0;
  const compactionTokensAfter =
    typeof params.compactionTokensAfter === "number" &&
    Number.isFinite(params.compactionTokensAfter) &&
    params.compactionTokensAfter > 0
      ? Math.floor(params.compactionTokensAfter)
      : undefined;
  const hasFreshContextSnapshot = lastCallPromptTokens !== undefined || hasPromptTokens;

  if (hasUsage || hasFreshContextSnapshot || compactionTokensAfter !== undefined) {
    try {
      await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async (entry) => {
          const resolvedContextTokens = params.contextTokensUsed ?? entry.contextTokens;
          // Use last-call usage for totalTokens when available. The accumulated
          // `usage.input` sums input tokens from every API call in the run
          // (tool-use loops, compaction retries), overstating actual context.
          // `lastCallUsage` reflects only the final API call — the true context.
          const totalTokens = hasFreshContextSnapshot
            ? deriveSessionTotalTokens({
                usage: lastCallPromptTokens !== undefined ? params.lastCallUsage : undefined,
                contextTokens: resolvedContextTokens,
                promptTokens: params.promptTokens,
              })
            : undefined;
          const patch: Partial<SessionEntry> = {
            modelProvider: params.providerUsed ?? entry.modelProvider,
            model: params.modelUsed ?? entry.model,
            contextTokens: resolvedContextTokens,
            systemPromptReport: params.systemPromptReport ?? entry.systemPromptReport,
            updatedAt: Date.now(),
          };
          if (typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens > 0) {
            if (hasUsage) {
              patch.inputTokens = params.usage?.input ?? 0;
              patch.outputTokens = params.usage?.output ?? 0;
              // Cache counters should reflect the latest context snapshot when
              // available, not accumulated per-call totals across a whole run.
              const cacheUsage =
                lastCallPromptTokens !== undefined ? params.lastCallUsage : undefined;
              patch.cacheRead = cacheUsage?.cacheRead ?? 0;
              patch.cacheWrite = cacheUsage?.cacheWrite ?? 0;
            }
            patch.totalTokens = totalTokens;
            patch.totalTokensFresh = true;
          } else if (compactionTokensAfter !== undefined) {
            patch.totalTokens = compactionTokensAfter;
            patch.totalTokensFresh = true;
            patch.inputTokens = undefined;
            patch.outputTokens = undefined;
            patch.cacheRead = undefined;
            patch.cacheWrite = undefined;
          } else {
            if (hasUsage) {
              patch.inputTokens = params.usage?.input ?? 0;
              patch.outputTokens = params.usage?.output ?? 0;
              patch.cacheRead = 0;
              patch.cacheWrite = 0;
            }
            // Missing a last-call snapshot (and promptTokens/compaction fallback)
            // means context utilization is stale/unknown.
            patch.totalTokens = undefined;
            patch.totalTokensFresh = false;
          }
          return applyCliSessionIdToSessionPatch(params, entry, patch);
        },
      });
    } catch (err) {
      logVerbose(`failed to persist ${label}usage update: ${String(err)}`);
    }
    return;
  }

  if (params.modelUsed || params.contextTokensUsed) {
    try {
      await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async (entry) => {
          const patch: Partial<SessionEntry> = {
            modelProvider: params.providerUsed ?? entry.modelProvider,
            model: params.modelUsed ?? entry.model,
            contextTokens: params.contextTokensUsed ?? entry.contextTokens,
            systemPromptReport: params.systemPromptReport ?? entry.systemPromptReport,
            updatedAt: Date.now(),
          };
          return applyCliSessionIdToSessionPatch(params, entry, patch);
        },
      });
    } catch (err) {
      logVerbose(`failed to persist ${label}model/context update: ${String(err)}`);
    }
  }
}
