import { setImmediate } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  getModel,
  type AssistantMessageEvent,
} from "@mariozechner/pi-ai";
import {
  AuthStorage,
  createAgentSession,
  SessionManager,
  SettingsManager,
} from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { expect, it, vi } from "vitest";
import { deferAgentRunErrors } from "../infra/agent-events.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { subscribeEmbeddedPiSession } from "./pi-embedded-subscribe.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

function response(event: AssistantMessageEvent) {
  const stream = createAssistantMessageEventStream();
  stream.push(event);
  return stream;
}

it("keeps a retried Pi prompt open until the tool and follow-up response finish", async () => {
  await withTempDir("openclaw-pi-retry-", async (dir) => {
    const execute = vi.fn(async () => {
      // Leave the tool running across the retry's intermediate message_end.
      await setImmediate();
      return { content: [{ type: "text" as const, text: "receipt" }], details: {} };
    });
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      model: getModel("openai", "gpt-4o"),
      authStorage: AuthStorage.inMemory({ openai: { type: "api_key", key: "test-only" } }),
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: true, baseDelayMs: 1, maxRetries: 1 },
        compaction: { enabled: false },
      }),
      sessionManager: SessionManager.inMemory(dir),
      tools: [],
      customTools: [
        {
          name: "probe",
          label: "Probe",
          description: "Return a receipt",
          parameters: Type.Object({}),
          execute,
        },
      ],
    });
    const final = makeAssistantMessageFixture({
      stopReason: "stop",
      errorMessage: undefined,
      content: [{ type: "text", text: "done" }],
    });
    const stream = vi
      .fn<typeof session.agent.streamFn>()
      .mockReturnValueOnce(
        response({
          type: "error",
          reason: "error",
          error: makeAssistantMessageFixture({ errorMessage: "overloaded" }),
        }),
      )
      .mockReturnValueOnce(
        response({
          type: "done",
          reason: "toolUse",
          message: makeAssistantMessageFixture({
            stopReason: "toolUse",
            errorMessage: undefined,
            content: [{ type: "toolCall", id: "probe-1", name: "probe", arguments: {} }],
          }),
        }),
      )
      .mockReturnValueOnce(response({ type: "done", reason: "stop", message: final }));
    session.agent.streamFn = stream;
    const runId = "pi-retry-tool";
    const sessionKey = "agent:main:retry-tool";
    const lifecycle = deferAgentRunErrors(runId, sessionKey, new AbortController().signal);
    const subscription = subscribeEmbeddedPiSession({ session, runId, sessionKey });
    try {
      await session.prompt("Run the probe and summarize the receipt.");
      expect(session.isStreaming).toBe(false);
      expect(lifecycle.ended).toBe(true);
      expect(lifecycle.pendingError).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(stream).toHaveBeenCalledTimes(3);
      expect(session.messages.slice(-2)).toMatchObject([
        { role: "toolResult", toolCallId: "probe-1", content: [{ text: "receipt" }] },
        { role: "assistant", stopReason: "stop", content: [{ text: "done" }] },
      ]);
    } finally {
      subscription.unsubscribe();
      lifecycle.finish();
      await session.agent.waitForIdle();
      session.dispose();
    }
  });
});
