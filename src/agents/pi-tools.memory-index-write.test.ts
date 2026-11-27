import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempWorkspace } from "../test-helpers/workspace.js";
import { createOpenClawCodingTools } from "./pi-tools.js";
import { buildSandboxFsMounts, resolveSandboxFsPathWithMounts } from "./sandbox/fs-paths.js";
import { createSandboxFsBridgeFromResolver } from "./test-helpers/host-sandbox-fs-bridge.js";
import { expectReadWriteEditTools, getTextContent } from "./test-helpers/pi-tools-fs-helpers.js";
import { createPiToolsSandboxContext } from "./test-helpers/pi-tools-sandbox-context.js";

describe("workspace memory index writes", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await makeTempWorkspace("openclaw-memory-index-write-");
  });

  afterEach(async () => {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  });

  function session(id: string) {
    return expectReadWriteEditTools(
      createOpenClawCodingTools({ workspaceDir, sessionKey: `agent:main:${id}` }),
    );
  }

  function contents(name = "MEMORY.md") {
    return fs.readFile(path.join(workspaceDir, name), "utf8");
  }

  it.each(["MEMORY.md", "memory.md"])(
    "enforces the Unicode character limit on %s",
    async (name) => {
      const { readTool, writeTool, editTool } = session("writer");
      const full = "界".repeat(1499) + "🔬";
      await writeTool.execute("create", { path: name, content: full });
      expect(await contents(name)).toBe(full);
      await readTool.execute("read", { path: name });
      await expect(
        writeTool.execute("overlong", { path: name, content: full + "字" }),
      ).rejects.toThrow();
      expect(await contents(name)).toBe(full);
      await expect(
        editTool.execute("overlong-edit", { path: name, oldText: "🔬", newText: "🔬字" }),
      ).rejects.toThrow();
      expect(await contents(name)).toBe(full);
    },
  );

  it("refuses a blind overwrite of an existing index", async () => {
    await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), "confirmed constraints");
    const { writeTool } = session("writer");
    await expect(
      writeTool.execute("blind", { path: "MEMORY.md", content: "new index" }),
    ).rejects.toThrow();
    expect(await contents()).toBe("confirmed constraints");
  });

  it("allows one concurrent replacement from a shared baseline, then permits retry after reread", async () => {
    const name = "MEMORY.md";
    const first = session("first");
    const second = session("second");
    await fs.writeFile(path.join(workspaceDir, name), "old index");
    await Promise.all([
      first.readTool.execute("read-a", { path: name }),
      second.readTool.execute("read-b", { path: name }),
    ]);
    const results = await Promise.allSettled([
      first.writeTool.execute("replace-a", { path: name, content: "index A" }),
      second.writeTool.execute("replace-b", { path: name, content: "index B" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = results[0].status === "fulfilled" ? "index A" : "index B";
    const loser = results[0].status === "fulfilled" ? second : first;
    expect(await contents()).toBe(winner);
    expect(getTextContent(await loser.readTool.execute("reread", { path: name }))).toContain(
      winner,
    );
    await loser.writeTool.execute("retry", { path: name, content: winner + " merged" });
    expect(await contents()).toBe(winner + " merged");
  });

  it("keeps unrelated updates when an exact edit is still applicable", async () => {
    const name = "MEMORY.md";
    await fs.writeFile(path.join(workspaceDir, name), "analysis: original\nlimits: 4 V\n");
    const first = session("first");
    const second = session("second");
    await Promise.all([
      first.readTool.execute("read-a", { path: name }),
      second.readTool.execute("read-b", { path: name }),
    ]);
    await first.editTool.execute("edit-a", { path: name, oldText: "4 V", newText: "4.8 V" });
    await second.editTool.execute("edit-b", {
      path: name,
      oldText: "original",
      newText: "verified",
    });
    expect(await contents()).toBe("analysis: verified\nlimits: 4.8 V\n");
  });

  it("archives the original bytes before compacting an oversized legacy index", async () => {
    const name = "MEMORY.md";
    const original = Buffer.from("旧的已确认记录\r\n".repeat(4500));
    await fs.writeFile(path.join(workspaceDir, name), original);
    const { readTool, writeTool } = session("migration");
    await readTool.execute("read", { path: name });
    const result = await writeTool.execute("compact", { path: name, content: "项目记录见归档" });
    expect(await contents()).toBe("项目记录见归档");
    const hash = createHash("sha256").update(original).digest("hex");
    const archivePath = `memory/archive/MEMORY-${hash}.md`;
    expect(
      result.content.some((block) => block.type === "text" && block.text.includes(archivePath)),
    ).toBe(true);
    const archived = await fs.readFile(path.join(workspaceDir, archivePath));
    expect(archived.equals(original)).toBe(true);
  });

  it("keeps the legacy index if archiving fails", async () => {
    const original = "历史".repeat(1000);
    await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), original);
    await fs.mkdir(path.join(workspaceDir, "memory"));
    await fs.writeFile(path.join(workspaceDir, "memory", "archive"), "existing file");
    const { readTool, writeTool } = session("migration");
    await readTool.execute("read", { path: "MEMORY.md" });
    await expect(
      writeTool.execute("compact", { path: "MEMORY.md", content: "short index" }),
    ).rejects.toThrow();
    expect(await contents()).toBe(original);
    expect(await contents("memory/archive")).toBe("existing file");
  });

  it("applies the same guard to normalized paths and Claude parameter aliases", async () => {
    const { readTool, writeTool, editTool } = session("aliases");
    await writeTool.execute("create", { file_path: "./MEMORY.md", content: "v1" });
    await readTool.execute("read", { file_path: path.join(workspaceDir, "MEMORY.md") });
    await writeTool.execute("update", {
      file_path: path.join(workspaceDir, "MEMORY.md"),
      content: "v2",
    });
    await expect(
      editTool.execute("overlong", {
        file_path: "./MEMORY.md",
        old_string: "v2",
        new_string: "X".repeat(1501),
      }),
    ).rejects.toThrow();
    expect(await contents()).toBe("v2");
  });

  it("protects the sandbox workspace index without granting writes to a read-only workspace", async () => {
    const sandbox = createPiToolsSandboxContext({ workspaceDir });
    const mounts = buildSandboxFsMounts(sandbox);
    sandbox.fsBridge = createSandboxFsBridgeFromResolver((filePath, cwd = workspaceDir) =>
      resolveSandboxFsPathWithMounts({
        filePath,
        cwd,
        mounts,
        defaultWorkspaceRoot: workspaceDir,
        defaultContainerRoot: sandbox.containerWorkdir,
      }),
    );
    const options = { workspaceDir, sandbox, config: { tools: { fs: { workspaceOnly: true } } } };
    const { readTool, writeTool, editTool } = expectReadWriteEditTools(
      createOpenClawCodingTools(options),
    );
    const name = "/workspace/MEMORY.md";
    const original = "核对".repeat(1000);
    await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), original);
    await readTool.execute("read", { path: name });
    await expect(
      writeTool.execute("large", { path: name, content: original + "x" }),
    ).rejects.toThrow();
    expect(await contents()).toBe(original);
    const result = await editTool.execute("compact", {
      path: name,
      oldText: original,
      newText: "索引",
    });
    expect(await contents()).toBe("索引");
    const hash = createHash("sha256").update(original).digest("hex");
    const archivePath = `memory/archive/MEMORY-${hash}.md`;
    expect(
      result.content.some((block) => block.type === "text" && block.text.includes(archivePath)),
    ).toBe(true);
    expect(await contents(archivePath)).toBe(original);
    const readOnly = createOpenClawCodingTools({
      ...options,
      sandbox: { ...sandbox, workspaceAccess: "ro" },
    });
    expect(readOnly.map((t) => t.name)).not.toContain("write");
    expect(readOnly.map((t) => t.name)).not.toContain("edit");
  });

  it("leaves regular notes and nested MEMORY.md files outside the index limit", async () => {
    await fs.mkdir(path.join(workspaceDir, "memory"));
    const { writeTool } = session("writer");
    const note = "日".repeat(2400);
    for (const name of ["memory/project.md", "memory/MEMORY.md", "report.md"]) {
      await writeTool.execute("write-note", { path: name, content: note });
      expect(await contents(name)).toBe(note);
    }
  });
});
