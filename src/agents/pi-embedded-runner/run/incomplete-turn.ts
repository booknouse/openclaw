import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../../../auto-reply/tokens.js";
import { isLikelyMutatingToolName } from "../../tool-mutation.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

type IncompleteToolUseAttempt = Pick<
  EmbeddedRunAttemptResult,
  | "assistantTexts"
  | "clientToolCall"
  | "yieldDetected"
  | "didSendDeterministicApprovalPrompt"
  | "didSendViaMessagingTool"
  | "lastToolError"
  | "lastAssistant"
  | "toolMetas"
  | "successfulCronAdds"
>;

/**
 * A tool-use stop reason means the model issued a tool call and expected to
 * continue after tool results. If the turn ended before a post-tool assistant
 * message arrived, the turn is incomplete regardless of whether pre-tool text
 * exists — that text is preliminary analysis, not the final answer. (#76477)
 */
export function isIncompleteTerminalToolUseTurn(params: {
  lastAssistant?: { stopReason?: string } | null;
}): boolean {
  return params.lastAssistant?.stopReason === "toolUse";
}

function hasOnlySilentAssistantReply(assistantTexts?: readonly string[]): boolean {
  const nonEmptyTexts = (assistantTexts ?? []).filter((text) => text.trim().length > 0);
  return (
    nonEmptyTexts.length > 0 &&
    nonEmptyTexts.every((text) => isSilentReplyText(text, SILENT_REPLY_TOKEN))
  );
}

/**
 * Returns a user-facing error notice when an attempt finishes on a dangling
 * `toolUse` turn without producing a post-tool assistant response, including
 * when pre-tool text was already emitted. (#76477)
 */
export function resolveIncompleteToolUseTurnNotice(params: {
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteToolUseAttempt;
}): string | null {
  if (
    !isIncompleteTerminalToolUseTurn({ lastAssistant: params.attempt.lastAssistant }) ||
    params.aborted ||
    params.timedOut ||
    params.attempt.clientToolCall ||
    params.attempt.yieldDetected ||
    params.attempt.didSendDeterministicApprovalPrompt ||
    params.attempt.didSendViaMessagingTool ||
    params.attempt.lastToolError
  ) {
    return null;
  }

  if (hasOnlySilentAssistantReply(params.attempt.assistantTexts)) {
    return null;
  }

  const hadPotentialSideEffects =
    params.attempt.toolMetas.some((tool) => isLikelyMutatingToolName(tool.toolName)) ||
    (params.attempt.successfulCronAdds ?? 0) > 0;

  return hadPotentialSideEffects
    ? "⚠️ Agent couldn't generate a response. Note: some tool actions may have already been executed — please verify before retrying."
    : "⚠️ Agent couldn't generate a response. Please try again.";
}
