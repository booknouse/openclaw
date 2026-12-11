import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearInternalHooks,
  registerInternalHook,
  type AgentBootstrapHookContext,
} from "../hooks/internal-hooks.js";
import { makeTempWorkspace } from "../test-helpers/workspace.js";
import { buildBootstrapInjectionStats } from "./bootstrap-budget.js";
import { clearAllBootstrapSnapshots } from "./bootstrap-cache.js";
import { resolveBootstrapContextForRun, resolveBootstrapFilesForRun } from "./bootstrap-files.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

function registerExtraBootstrapFileHook() {
  registerInternalHook("agent:bootstrap", (event) => {
    const context = event.context as AgentBootstrapHookContext;
    context.bootstrapFiles = [
      ...context.bootstrapFiles,
      {
        name: "EXTRA.md",
        path: path.join(context.workspaceDir, "EXTRA.md"),
        content: "extra",
        missing: false,
      } as unknown as WorkspaceBootstrapFile,
    ];
  });
}

function registerMalformedBootstrapFileHook() {
  registerInternalHook("agent:bootstrap", (event) => {
    const context = event.context as AgentBootstrapHookContext;
    context.bootstrapFiles = [
      ...context.bootstrapFiles,
      {
        name: "EXTRA.md",
        filePath: path.join(context.workspaceDir, "BROKEN.md"),
        content: "broken",
        missing: false,
      } as unknown as WorkspaceBootstrapFile,
      {
        name: "EXTRA.md",
        path: 123,
        content: "broken",
        missing: false,
      } as unknown as WorkspaceBootstrapFile,
      {
        name: "EXTRA.md",
        path: "   ",
        content: "broken",
        missing: false,
      } as unknown as WorkspaceBootstrapFile,
    ];
  });
}

describe("resolveBootstrapFilesForRun", () => {
  beforeEach(() => clearInternalHooks());
  afterEach(() => clearInternalHooks());

  it("applies bootstrap hook overrides", async () => {
    registerExtraBootstrapFileHook();

    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-");
    const files = await resolveBootstrapFilesForRun({ workspaceDir });

    expect(files.some((file) => file.path === path.join(workspaceDir, "EXTRA.md"))).toBe(true);
  });

  it("drops malformed hook files with missing/invalid paths", async () => {
    registerMalformedBootstrapFileHook();

    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-");
    const warnings: string[] = [];
    const files = await resolveBootstrapFilesForRun({
      workspaceDir,
      warn: (message) => warnings.push(message),
    });

    expect(
      files.every((file) => typeof file.path === "string" && file.path.trim().length > 0),
    ).toBe(true);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain('missing or invalid "path" field');
  });
});

describe("resolveBootstrapContextForRun", () => {
  beforeEach(() => clearInternalHooks());
  afterEach(() => {
    clearAllBootstrapSnapshots();
    clearInternalHooks();
  });

  it("refreshes a compacted memory index in both open sessions while keeping static snapshots", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-memory-");
    const memoryPath = path.join(workspaceDir, "MEMORY.md");
    const agentsPath = path.join(workspaceDir, "AGENTS.md");
    const longMemory = "Archived detail. ".repeat(500).trimEnd();
    const index = "Project notes: memory/project.md";
    const sessionKeys = ["chat-a", "chat-b"];
    const config = { agents: { defaults: { bootstrapMaxChars: 2000 } } };
    async function run(sessionKey: string) {
      const { bootstrapFiles, contextFiles } = await resolveBootstrapContextForRun({
        workspaceDir,
        config,
        sessionKey,
      });
      const stats = buildBootstrapInjectionStats({ bootstrapFiles, injectedFiles: contextFiles });
      return {
        stats: stats.find((file) => file.path === memoryPath),
        memory: contextFiles.find((file) => file.path === memoryPath)?.content,
        agents: contextFiles.find((file) => file.path === agentsPath)?.content,
      };
    }

    await fs.writeFile(agentsPath, "initial instructions");
    await fs.writeFile(memoryPath, longMemory);
    for (const sessionKey of sessionKeys) {
      const first = await run(sessionKey);
      expect(first.stats).toMatchObject({ rawChars: longMemory.length, truncated: true });
    }

    await fs.writeFile(agentsPath, "updated instructions");
    await fs.writeFile(path.join(workspaceDir, "memory.tmp"), index);
    await fs.rename(path.join(workspaceDir, "memory.tmp"), memoryPath);
    for (const sessionKey of sessionKeys) {
      const next = await run(sessionKey);
      expect(next.memory).toBe(index);
      expect(next.stats).toMatchObject({
        rawChars: index.length,
        injectedChars: index.length,
        truncated: false,
      });
      expect(next.agents).toBe("initial instructions");
    }
  });

  it("picks up creation and deletion of a lowercase memory file in an open session", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-memory-");
    const memoryPath = path.join(workspaceDir, "memory.md");
    async function memoryForTurn() {
      const { contextFiles } = await resolveBootstrapContextForRun({
        workspaceDir,
        sessionKey: "lowercase-memory",
      });
      return contextFiles
        .filter((file) => path.basename(file.path).toLowerCase() === "memory.md")
        .map((file) => file.content);
    }

    expect(await memoryForTurn()).toEqual([]);
    await fs.writeFile(memoryPath, "project index");
    expect(await memoryForTurn()).toEqual(["project index"]);
    await fs.unlink(memoryPath);
    expect(await memoryForTurn()).toEqual([]);
  });

  it.each(["agent:main:subagent:child", "agent:main:cron:daily"])(
    "keeps refreshed memory out of restricted session %s",
    async (sessionKey) => {
      const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-memory-");
      for (const content of ["first notes", "new index"]) {
        await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), content);
        const { bootstrapFiles, contextFiles } = await resolveBootstrapContextForRun({
          workspaceDir,
          sessionKey,
        });
        expect(bootstrapFiles.some((file) => file.name === "MEMORY.md")).toBe(false);
        expect(contextFiles.some((file) => path.basename(file.path) === "MEMORY.md")).toBe(false);
      }
    },
  );

  it("returns context files for hook-adjusted bootstrap files", async () => {
    registerExtraBootstrapFileHook();

    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-");
    const result = await resolveBootstrapContextForRun({ workspaceDir });
    const extra = result.contextFiles.find(
      (file) => file.path === path.join(workspaceDir, "EXTRA.md"),
    );

    expect(extra?.content).toBe("extra");
  });

  it("uses heartbeat-only bootstrap files in lightweight heartbeat mode", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-");
    await fs.writeFile(path.join(workspaceDir, "HEARTBEAT.md"), "check inbox", "utf8");
    await fs.writeFile(path.join(workspaceDir, "SOUL.md"), "persona", "utf8");

    const files = await resolveBootstrapFilesForRun({
      workspaceDir,
      contextMode: "lightweight",
      runKind: "heartbeat",
    });

    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => file.name === "HEARTBEAT.md")).toBe(true);
  });

  it("keeps bootstrap context empty in lightweight cron mode", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-");
    await fs.writeFile(path.join(workspaceDir, "HEARTBEAT.md"), "check inbox", "utf8");

    const files = await resolveBootstrapFilesForRun({
      workspaceDir,
      contextMode: "lightweight",
      runKind: "cron",
    });

    expect(files).toEqual([]);
  });

  it("loads a tail-bounded recent daily memory excerpt even without MEMORY.md and pins it per session", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-daily-");
    const today = new Date().toISOString().slice(0, 10);
    const memoryDir = path.join(workspaceDir, "memory");
    const dailyPath = path.join(memoryDir, `${today}.md`);
    await fs.mkdir(memoryDir, { recursive: true });
    const oldEntry = `OLD_ENTRY_${"x".repeat(4500)}\n`;
    const latestEntry = "LATEST_CONFIRMED_BOUNDARY_VP_VN_GE_0";
    await fs.writeFile(dailyPath, `${oldEntry}${latestEntry}`, "utf8");

    const config = {
      agents: {
        defaults: {
          userTimezone: "UTC",
          bootstrapMaxChars: 4000,
          bootstrapTotalMaxChars: 16000,
        },
      },
    };
    const first = await resolveBootstrapContextForRun({
      workspaceDir,
      config,
      sessionKey: "session-daily-1",
    });
    const dailyInjected = first.contextFiles.find((file) => file.path === dailyPath);
    expect(dailyInjected?.content).toContain(latestEntry);
    expect(dailyInjected?.content).toContain("earlier entries omitted");
    expect(dailyInjected?.content.length ?? 0).toBeLessThanOrEqual(4000);

    // Mid-session flush appends must stay pinned in the active session snapshot (KV cache safe).
    await fs.appendFile(dailyPath, "\nMID_SESSION_APPEND_NEW_FACT", "utf8");
    const sameSession = await resolveBootstrapContextForRun({
      workspaceDir,
      config,
      sessionKey: "session-daily-1",
    });
    const sameDaily = sameSession.contextFiles.find((file) => file.path === dailyPath);
    expect(sameDaily?.content).not.toContain("MID_SESSION_APPEND_NEW_FACT");

    // A new session picks up the latest appended content.
    const nextSession = await resolveBootstrapContextForRun({
      workspaceDir,
      config,
      sessionKey: "session-daily-2",
    });
    const nextDaily = nextSession.contextFiles.find((file) => file.path === dailyPath);
    expect(nextDaily?.content).toContain("MID_SESSION_APPEND_NEW_FACT");

    // Restricted subagent/cron sessions do not receive daily memory.
    const subagent = await resolveBootstrapContextForRun({
      workspaceDir,
      config,
      sessionKey: "agent:main:subagent:worker",
    });
    expect(subagent.contextFiles.some((file) => file.path === dailyPath)).toBe(false);
  });
});
