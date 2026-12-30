import { beforeEach, describe, expect, it } from "vitest";
import type { TemplateContext } from "../templating.js";
import { buildInboundMetaSystemPrompt } from "./inbound-meta.js";
import {
  buildInboundMetaSystemPromptFromSessionOrigin,
  rememberSessionStablePromptContext,
  resetSessionStablePromptContextForTest,
  resolveSessionStablePromptContext,
} from "./session-prompt-context.js";

describe("session-prompt-context", () => {
  beforeEach(() => {
    resetSessionStablePromptContextForTest();
  });

  it("reconstructs byte-identical inbound metadata for direct webchat sessions", () => {
    const chatSendPrompt = buildInboundMetaSystemPrompt({
      Provider: "webchat",
      Surface: "webchat",
      OriginatingChannel: "webchat",
      ChatType: "direct",
    } as TemplateContext);

    const reconstructed = buildInboundMetaSystemPromptFromSessionOrigin({
      origin: {
        label: "CortexAnalytics",
        provider: "webchat",
        surface: "webchat",
        chatType: "direct",
      },
      chatType: "direct",
    });

    expect(reconstructed).toBe(chatSendPrompt);
  });

  it("reconstructs byte-identical inbound metadata for routed channel sessions", () => {
    const inboundPrompt = buildInboundMetaSystemPrompt({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:5494292670",
      AccountId: "work",
      ChatType: "direct",
    } as TemplateContext);

    const reconstructed = buildInboundMetaSystemPromptFromSessionOrigin({
      origin: {
        provider: "telegram",
        surface: "telegram",
        to: "telegram:5494292670",
        accountId: "work",
        chatType: "direct",
      },
    });

    expect(reconstructed).toBe(inboundPrompt);
  });

  it("returns in-process remembered extraSystemPrompt and ownerNumbers when sessionId matches", () => {
    rememberSessionStablePromptContext({
      sessionKey: "agent:admin:webchat:session-1",
      sessionId: "sid-1",
      extraSystemPrompt: "## Inbound Context (trusted metadata)\nstable-group-context",
      ownerNumbers: ["+15550001"],
    });

    const resolved = resolveSessionStablePromptContext({
      sessionKey: "AGENT:ADMIN:WEBCHAT:SESSION-1",
      sessionId: "sid-1",
      origin: { provider: "webchat", surface: "webchat", chatType: "direct" },
    });

    expect(resolved).toEqual({
      extraSystemPrompt: "## Inbound Context (trusted metadata)\nstable-group-context",
      ownerNumbers: ["+15550001"],
    });
  });

  it("does not reuse cached prompt context after sessionId rotation and falls back to origin", () => {
    rememberSessionStablePromptContext({
      sessionKey: "agent:admin:webchat:session-1",
      sessionId: "sid-old",
      extraSystemPrompt: "old-group-extra-prompt",
      ownerNumbers: ["+15550001"],
    });

    const resolved = resolveSessionStablePromptContext({
      sessionKey: "agent:admin:webchat:session-1",
      sessionId: "sid-new",
      origin: { provider: "webchat", surface: "webchat", chatType: "direct" },
    });

    expect(resolved?.ownerNumbers).toBeUndefined();
    expect(resolved?.extraSystemPrompt).toContain('"schema": "openclaw.inbound_meta.v1"');
    expect(resolved?.extraSystemPrompt).not.toContain("old-group-extra-prompt");
  });

  it("skips minimal-mode subagent, cron, and spawned sessions", () => {
    const origin = { provider: "webchat", surface: "webchat", chatType: "direct" as const };
    expect(
      resolveSessionStablePromptContext({
        sessionKey: "agent:main:subagent:child-1",
        sessionId: "sid-child",
        origin,
      }),
    ).toBeUndefined();
    expect(
      resolveSessionStablePromptContext({
        sessionKey: "agent:main:cron:job-1",
        sessionId: "sid-cron",
        origin,
      }),
    ).toBeUndefined();
    expect(
      resolveSessionStablePromptContext({
        sessionKey: "agent:main:webchat:child",
        sessionId: "sid-spawned",
        origin,
        spawnedBy: "agent:main:webchat:parent",
      }),
    ).toBeUndefined();
  });
});
