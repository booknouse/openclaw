import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { loadSessionStore } from "../../config/sessions.js";
import { updateSessionStoreAfterAgentRun } from "./session-store.js";

function acpMeta() {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "runtime-1",
    mode: "persistent" as const,
    state: "idle" as const,
    lastActivityAt: Date.now(),
  };
}

describe("updateSessionStoreAfterAgentRun", () => {
  it("preserves ACP metadata when caller has a stale session snapshot", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:codex:acp:${randomUUID()}`;
    const sessionId = randomUUID();

    const existing: SessionEntry = {
      sessionId,
      updatedAt: Date.now(),
      acp: acpMeta(),
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: existing }, null, 2), "utf8");

    const staleInMemory: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
      },
    };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore: staleInMemory,
      defaultProvider: "openai",
      defaultModel: "gpt-5.3-codex",
      result: {
        payloads: [],
        meta: {
          aborted: false,
          agentMeta: {
            provider: "openai",
            model: "gpt-5.3-codex",
          },
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, { skipCache: true })[sessionKey];
    expect(persisted?.acp).toBeDefined();
    expect(staleInMemory[sessionKey]?.acp).toBeDefined();
  });

  it("persists latest systemPromptReport for downstream warning dedupe", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:codex:report:${randomUUID()}`;
    const sessionId = randomUUID();

    const sessionStore: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
      },
    };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const report = {
      source: "run" as const,
      generatedAt: Date.now(),
      bootstrapTruncation: {
        warningMode: "once" as const,
        warningSignaturesSeen: ["sig-a", "sig-b"],
      },
      systemPrompt: {
        chars: 1,
        projectContextChars: 1,
        nonProjectContextChars: 0,
      },
      injectedWorkspaceFiles: [],
      skills: { promptChars: 0, entries: [] },
      tools: { listChars: 0, schemaChars: 0, entries: [] },
    };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      defaultProvider: "openai",
      defaultModel: "gpt-5.3-codex",
      result: {
        payloads: [],
        meta: {
          agentMeta: {
            provider: "openai",
            model: "gpt-5.3-codex",
          },
          systemPromptReport: report,
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, { skipCache: true })[sessionKey];
    expect(persisted?.systemPromptReport?.bootstrapTruncation?.warningSignaturesSeen).toEqual([
      "sig-a",
      "sig-b",
    ]);
    expect(sessionStore[sessionKey]?.systemPromptReport?.bootstrapTruncation?.warningMode).toBe(
      "once",
    );
  });

  it("never derives totalTokens from accumulated usage when single-call prompt snapshot is missing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:codex:accumulated:${randomUUID()}`;
    const sessionId = randomUUID();
    const sessionStore: Record<string, SessionEntry> = {
      [sessionKey]: { sessionId, updatedAt: Date.now() },
    };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      defaultProvider: "ddww",
      defaultModel: "loongx-max",
      contextTokensOverride: 270_000,
      result: {
        payloads: [],
        meta: {
          aborted: true,
          agentMeta: {
            provider: "ddww",
            model: "loongx-max",
            usage: { input: 123_734, output: 4_951, cacheRead: 1_442_334, total: 1_571_019 },
          },
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, { skipCache: true })[sessionKey];
    expect(persisted?.totalTokens).toBeUndefined();
    expect(persisted?.totalTokensFresh).toBe(false);
    expect(persisted?.inputTokens).toBe(123_734);
    expect(persisted?.outputTokens).toBe(4_951);
    expect(persisted?.cacheRead).toBe(0);
  });

  it("uses lastCallUsage instead of accumulated usage for totalTokens and cache counters", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:codex:lastcall:${randomUUID()}`;
    const sessionId = randomUUID();
    const sessionStore: Record<string, SessionEntry> = {
      [sessionKey]: { sessionId, updatedAt: Date.now() },
    };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      defaultProvider: "ddww",
      defaultModel: "loongx-max",
      contextTokensOverride: 270_000,
      result: {
        payloads: [],
        meta: {
          aborted: true,
          agentMeta: {
            provider: "ddww",
            model: "loongx-max",
            usage: { input: 123_734, output: 4_951, cacheRead: 1_442_334, total: 1_571_019 },
            lastCallUsage: { input: 1_283, output: 66, cacheRead: 132_224, total: 133_573 },
          },
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, { skipCache: true })[sessionKey];
    expect(persisted?.totalTokens).toBe(133_507);
    expect(persisted?.totalTokensFresh).toBe(true);
    expect(persisted?.cacheRead).toBe(132_224);
  });

  it("persists compactionTokensAfter when end-of-turn compaction has no subsequent model call", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:codex:compacted:${randomUUID()}`;
    const sessionId = randomUUID();
    const sessionStore: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
        totalTokens: 277_734,
        totalTokensFresh: true,
        inputTokens: 230,
        cacheRead: 277_504,
      },
    };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      defaultProvider: "ddww",
      defaultModel: "loongx-llm",
      contextTokensOverride: 270_000,
      result: {
        payloads: [],
        meta: {
          aborted: false,
          agentMeta: {
            provider: "ddww",
            model: "loongx-llm",
            usage: { input: 230, output: 235, cacheRead: 277_504, total: 277_969 },
            compactionCount: 1,
            compactionTokensAfter: 29_591,
          },
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, { skipCache: true })[sessionKey];
    expect(persisted?.totalTokens).toBe(29_591);
    expect(persisted?.totalTokensFresh).toBe(true);
    expect(persisted?.compactionCount).toBe(1);
    expect(persisted?.inputTokens).toBeUndefined();
    expect(persisted?.cacheRead).toBeUndefined();
  });
});
