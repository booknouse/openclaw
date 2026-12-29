import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import type { OpenClawConfig } from "../config/config.js";
import { createOpenClawCodingTools, resetOwnerToolSchemaVisibilityForTest } from "./pi-tools.js";

vi.mock("./channel-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./channel-tools.js")>();
  const stubTool = (name: string) => ({
    name,
    description: `${name} stub`,
    parameters: { type: "object", properties: {} },
    execute: vi.fn(),
  });
  return {
    ...actual,
    listChannelAgentTools: () => [stubTool("whatsapp_login")],
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  resetOwnerToolSchemaVisibilityForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("owner-only tool gating", () => {
  it("removes owner-only tools for unauthorized senders", () => {
    const tools = createOpenClawCodingTools({ senderIsOwner: false });
    const toolNames = tools.map((tool) => tool.name);
    expect(toolNames).not.toContain("whatsapp_login");
    expect(toolNames).not.toContain("cron");
    expect(toolNames).not.toContain("gateway");
    expect(toolNames).not.toContain("nodes");
  });

  it("keeps owner-only tools for authorized senders", () => {
    const tools = createOpenClawCodingTools({ senderIsOwner: true });
    const toolNames = tools.map((tool) => tool.name);
    expect(toolNames).toContain("whatsapp_login");
    expect(toolNames).toContain("cron");
    expect(toolNames).toContain("gateway");
    expect(toolNames).toContain("nodes");
  });

  it("keeps canvas available to unauthorized senders by current trust model", () => {
    const tools = createOpenClawCodingTools({ senderIsOwner: false });
    const toolNames = tools.map((tool) => tool.name);
    expect(toolNames).toContain("canvas");
  });

  it("defaults to removing owner-only tools when owner status is unknown", () => {
    const tools = createOpenClawCodingTools();
    const toolNames = tools.map((tool) => tool.name);
    expect(toolNames).not.toContain("whatsapp_login");
    expect(toolNames).not.toContain("cron");
    expect(toolNames).not.toContain("gateway");
    expect(toolNames).not.toContain("nodes");
    expect(toolNames).toContain("canvas");
  });

  it("preserves owner-only tool schemas on internal continuations of an owner session while blocking execution", async () => {
    const sessionKey = "agent:main:webchat:owner-cache-test";
    const turn1Tools = createOpenClawCodingTools({
      sessionKey,
      senderIsOwner: true,
    });
    const turn2Tools = createOpenClawCodingTools({
      sessionKey,
      senderIsOwner: false,
      isInternalContinuation: true,
    });
    const turn3Tools = createOpenClawCodingTools({
      sessionKey,
      senderIsOwner: true,
    });

    expect(turn2Tools.map((t) => t.name)).toEqual(turn1Tools.map((t) => t.name));
    expect(turn3Tools.map((t) => t.name)).toEqual(turn1Tools.map((t) => t.name));

    for (const restrictedName of ["cron", "gateway", "nodes", "whatsapp_login"]) {
      const tool = turn2Tools.find((t) => t.name === restrictedName);
      expect(tool).toBeDefined();
      await expect(
        tool!.execute("call-1", {}, undefined as never, undefined as never),
      ).rejects.toThrow("Tool restricted to owner senders.");
    }

    // A session that never had an owner sender still hides owner-only schemas even on internal continuations.
    const nonOwnerContinuation = createOpenClawCodingTools({
      sessionKey: "agent:main:webchat:never-owner",
      senderIsOwner: false,
      isInternalContinuation: true,
    });
    const nonOwnerNames = nonOwnerContinuation.map((t) => t.name);
    expect(nonOwnerNames).not.toContain("cron");
    expect(nonOwnerNames).not.toContain("gateway");
    expect(nonOwnerNames).not.toContain("nodes");
    expect(nonOwnerNames).not.toContain("whatsapp_login");
  });

  it("omits gateway and nodes consistently for accessPolicy role=user sessions while preserving cron schema across continuations", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-owner-policy-"));
    tempDirs.push(tmpDir);
    const storePath = path.join(tmpDir, "sessions.json");
    const sessionKey = "agent:main:tenant:alice:web:conv-1";
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [sessionKey]: {
          sessionId: "sess-user-1",
          updatedAt: 1,
          accessPolicy: {
            version: 1,
            actor: "alice",
            role: "user",
            fs: { rwRoots: [tmpDir] },
          },
        },
      }),
    );
    const cfg = { session: { store: storePath } } as unknown as OpenClawConfig;

    const userTurnTools = createOpenClawCodingTools({
      config: cfg,
      sessionKey,
      senderIsOwner: true,
    });
    const announceTools = createOpenClawCodingTools({
      config: cfg,
      sessionKey,
      senderIsOwner: false,
      isInternalContinuation: true,
    });

    const userNames = userTurnTools.map((t) => t.name);
    expect(userNames).not.toContain("gateway");
    expect(userNames).not.toContain("nodes");
    expect(userNames).toContain("cron");
    expect(announceTools.map((t) => t.name)).toEqual(userNames);

    const announceCron = announceTools.find((t) => t.name === "cron");
    await expect(
      announceCron!.execute("call-cron", {}, undefined as never, undefined as never),
    ).rejects.toThrow("Tool restricted to owner senders.");
  });
});
