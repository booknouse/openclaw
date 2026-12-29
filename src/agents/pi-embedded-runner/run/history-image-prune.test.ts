import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ImageContent } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import { castAgentMessage } from "../../test-helpers/agent-message-fixtures.js";
import {
  PRESERVE_RECENT_COMPLETED_IMAGE_TURNS,
  PRUNED_HISTORY_IMAGE_MARKER,
  pruneProcessedHistoryImages,
} from "./history-image-prune.js";

describe("pruneProcessedHistoryImages", () => {
  const image: ImageContent = { type: "image", data: "abc", mimeType: "image/png" };

  function makeTextTurn(n: number): AgentMessage[] {
    return [
      castAgentMessage({ role: "user", content: `turn ${n}` }),
      castAgentMessage({ role: "assistant", content: `reply ${n}` }),
    ];
  }

  it("preserves image blocks within the most recent 3 completed turns to protect prompt cache", () => {
    const messages: AgentMessage[] = [
      castAgentMessage({
        role: "user",
        content: [{ type: "text", text: "See /tmp/photo.png" }, { ...image }],
      }),
      castAgentMessage({
        role: "assistant",
        content: "got it",
      }),
      ...makeTextTurn(2),
      ...makeTextTurn(3),
    ];

    expect(PRESERVE_RECENT_COMPLETED_IMAGE_TURNS).toBe(3);
    const didMutate = pruneProcessedHistoryImages(messages);

    expect(didMutate).toBe(false);
    const firstUser = messages[0] as Extract<AgentMessage, { role: "user" }>;
    expect(firstUser.content).toEqual([
      { type: "text", text: "See /tmp/photo.png" },
      { type: "image", data: "abc", mimeType: "image/png" },
    ]);
  });

  it("prunes image blocks from user messages older than the 3 most recent completed turns", () => {
    const messages: AgentMessage[] = [
      castAgentMessage({
        role: "user",
        content: [{ type: "text", text: "See /tmp/photo1.png" }, { ...image }],
      }),
      castAgentMessage({
        role: "assistant",
        content: "got 1",
      }),
      castAgentMessage({
        role: "user",
        content: [{ type: "text", text: "See /tmp/photo2.png" }, { ...image }],
      }),
      castAgentMessage({
        role: "assistant",
        content: "got 2",
      }),
      ...makeTextTurn(3),
      ...makeTextTurn(4),
    ];

    const didMutate = pruneProcessedHistoryImages(messages);

    expect(didMutate).toBe(true);
    const firstUser = messages[0] as Extract<AgentMessage, { role: "user" }>;
    const secondUser = messages[2] as Extract<AgentMessage, { role: "user" }>;
    expect(firstUser.content).toEqual([
      { type: "text", text: "See /tmp/photo1.png" },
      { type: "text", text: PRUNED_HISTORY_IMAGE_MARKER },
    ]);
    // Turn 2 is within the 3 most recent completed turns (2, 3, 4) and stays intact.
    expect(secondUser.content).toEqual([
      { type: "text", text: "See /tmp/photo2.png" },
      { type: "image", data: "abc", mimeType: "image/png" },
    ]);
  });

  it("does not prune latest user message when no assistant response exists yet", () => {
    const messages: AgentMessage[] = [
      castAgentMessage({
        role: "user",
        content: [{ type: "text", text: "See /tmp/photo.png" }, { ...image }],
      }),
    ];

    const didMutate = pruneProcessedHistoryImages(messages);

    expect(didMutate).toBe(false);
    const first = messages[0] as Extract<AgentMessage, { role: "user" }> | undefined;
    if (!first || !Array.isArray(first.content)) {
      throw new Error("expected array content");
    }
    expect(first.content).toHaveLength(2);
    expect(first.content[1]).toMatchObject({ type: "image", data: "abc" });
  });

  it("prunes image blocks from toolResult messages older than the 3 most recent completed turns", () => {
    const messages: AgentMessage[] = [
      castAgentMessage({
        role: "toolResult",
        toolName: "read",
        content: [{ type: "text", text: "screenshot bytes" }, { ...image }],
      }),
      castAgentMessage({
        role: "assistant",
        content: "ack",
      }),
      ...makeTextTurn(2),
      ...makeTextTurn(3),
      ...makeTextTurn(4),
    ];

    const didMutate = pruneProcessedHistoryImages(messages);

    expect(didMutate).toBe(true);
    const firstTool = messages[0] as Extract<AgentMessage, { role: "toolResult" }> | undefined;
    if (!firstTool || !Array.isArray(firstTool.content)) {
      throw new Error("expected toolResult array content");
    }
    expect(firstTool.content).toHaveLength(2);
    expect(firstTool.content[1]).toMatchObject({ type: "text", text: PRUNED_HISTORY_IMAGE_MARKER });
  });

  it("does not change messages when no assistant turn exists", () => {
    const messages: AgentMessage[] = [
      castAgentMessage({
        role: "user",
        content: "noop",
      }),
    ];

    const didMutate = pruneProcessedHistoryImages(messages);

    expect(didMutate).toBe(false);
    const firstUser = messages[0] as Extract<AgentMessage, { role: "user" }> | undefined;
    expect(firstUser?.content).toBe("noop");
  });
});
