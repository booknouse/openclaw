import type { SessionChatType, SessionOrigin } from "../../config/sessions/types.js";
import { isCronSessionKey, isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import type { TemplateContext } from "../templating.js";
import { buildInboundMetaSystemPrompt } from "./inbound-meta.js";

export type SessionStablePromptContext = {
  extraSystemPrompt?: string;
  ownerNumbers?: string[];
};

type CachedSessionStablePromptContext = SessionStablePromptContext & {
  sessionId?: string;
};

const MAX_SESSION_STABLE_PROMPT_CONTEXTS = 1024;
const sessionStablePromptContexts = new Map<string, CachedSessionStablePromptContext>();

function normalizeSessionKey(sessionKey?: string): string | undefined {
  const trimmed = sessionKey?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

function normalizeOwnerNumbers(ownerNumbers?: readonly string[]): string[] | undefined {
  if (!ownerNumbers || ownerNumbers.length === 0) {
    return undefined;
  }
  const normalized = ownerNumbers.map((entry) => entry.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

function isFullPromptSession(params: { sessionKey?: string; spawnedBy?: string }): boolean {
  if (params.spawnedBy?.trim()) {
    return false;
  }
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  return !isSubagentSessionKey(sessionKey) && !isCronSessionKey(sessionKey);
}

export function buildInboundMetaSystemPromptFromSessionOrigin(params: {
  origin?: SessionOrigin;
  chatType?: SessionChatType;
}): string | undefined {
  const origin = params.origin;
  if (!origin) {
    return undefined;
  }
  const provider = origin.provider?.trim() || undefined;
  const surface = origin.surface?.trim() || undefined;
  const chatType = origin.chatType ?? params.chatType;
  const originatingTo = origin.to?.trim() || undefined;
  const accountId = origin.accountId?.trim() || undefined;
  if (!provider && !surface && !chatType && !originatingTo && !accountId) {
    return undefined;
  }
  return buildInboundMetaSystemPrompt({
    OriginatingChannel: provider,
    OriginatingTo: originatingTo,
    AccountId: accountId,
    Provider: provider,
    Surface: surface,
    ChatType: chatType,
  } as TemplateContext);
}

export function rememberSessionStablePromptContext(params: {
  sessionKey?: string;
  sessionId?: string;
  extraSystemPrompt?: string;
  ownerNumbers?: readonly string[];
}): void {
  const key = normalizeSessionKey(params.sessionKey);
  if (!key || !isFullPromptSession({ sessionKey: params.sessionKey })) {
    return;
  }
  const extraSystemPrompt = params.extraSystemPrompt?.trim() ? params.extraSystemPrompt : undefined;
  const ownerNumbers = normalizeOwnerNumbers(params.ownerNumbers);
  if (!extraSystemPrompt && !ownerNumbers) {
    sessionStablePromptContexts.delete(key);
    return;
  }
  if (sessionStablePromptContexts.has(key)) {
    sessionStablePromptContexts.delete(key);
  } else if (sessionStablePromptContexts.size >= MAX_SESSION_STABLE_PROMPT_CONTEXTS) {
    const oldestKey = sessionStablePromptContexts.keys().next().value;
    if (typeof oldestKey === "string") {
      sessionStablePromptContexts.delete(oldestKey);
    }
  }
  sessionStablePromptContexts.set(key, {
    sessionId: params.sessionId?.trim() || undefined,
    extraSystemPrompt,
    ownerNumbers,
  });
}

export function resolveSessionStablePromptContext(params: {
  sessionKey?: string;
  sessionId?: string;
  origin?: SessionOrigin;
  chatType?: SessionChatType;
  spawnedBy?: string;
}): SessionStablePromptContext | undefined {
  if (!isFullPromptSession({ sessionKey: params.sessionKey, spawnedBy: params.spawnedBy })) {
    return undefined;
  }
  const key = normalizeSessionKey(params.sessionKey);
  const requestedSessionId = params.sessionId?.trim() || undefined;
  if (key) {
    const cached = sessionStablePromptContexts.get(key);
    if (
      cached &&
      (!requestedSessionId || !cached.sessionId || cached.sessionId === requestedSessionId)
    ) {
      sessionStablePromptContexts.delete(key);
      sessionStablePromptContexts.set(key, cached);
      return {
        extraSystemPrompt: cached.extraSystemPrompt,
        ownerNumbers: cached.ownerNumbers ? [...cached.ownerNumbers] : undefined,
      };
    }
  }
  const fallbackExtraSystemPrompt = buildInboundMetaSystemPromptFromSessionOrigin({
    origin: params.origin,
    chatType: params.chatType,
  });
  if (!fallbackExtraSystemPrompt) {
    return undefined;
  }
  return { extraSystemPrompt: fallbackExtraSystemPrompt };
}

export function resetSessionStablePromptContextForTest(): void {
  sessionStablePromptContexts.clear();
}
