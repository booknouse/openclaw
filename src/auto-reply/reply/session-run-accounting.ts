import {
  derivePromptTokens,
  deriveSessionTotalTokens,
  type NormalizedUsage,
} from "../../agents/usage.js";
import { incrementCompactionCount } from "./session-updates.js";
import { persistSessionUsageUpdate } from "./session-usage.js";

type PersistRunSessionUsageParams = Parameters<typeof persistSessionUsageUpdate>[0];

type IncrementRunCompactionCountParams = Omit<
  Parameters<typeof incrementCompactionCount>[0],
  "tokensAfter"
> & {
  lastCallUsage?: NormalizedUsage;
  compactionTokensAfter?: number;
  contextTokensUsed?: number;
};

export async function persistRunSessionUsage(params: PersistRunSessionUsageParams): Promise<void> {
  await persistSessionUsageUpdate(params);
}

export async function incrementRunCompactionCount(
  params: IncrementRunCompactionCountParams,
): Promise<number | undefined> {
  const hasLastCallPrompt = derivePromptTokens(params.lastCallUsage) !== undefined;
  const tokensAfterCompaction = hasLastCallPrompt
    ? deriveSessionTotalTokens({
        usage: params.lastCallUsage,
        contextTokens: params.contextTokensUsed,
      })
    : typeof params.compactionTokensAfter === "number" &&
        Number.isFinite(params.compactionTokensAfter) &&
        params.compactionTokensAfter > 0
      ? Math.floor(params.compactionTokensAfter)
      : undefined;
  return incrementCompactionCount({
    sessionEntry: params.sessionEntry,
    sessionStore: params.sessionStore,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    tokensAfter: tokensAfterCompaction,
  });
}
