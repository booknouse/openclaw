import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { SessionAccessPolicy } from "../config/sessions/types.js";
import {
  assertAccessPolicyPath,
  assertBwrapWorkdirAllowed,
  normalizeSessionAccessPolicy,
  resolveBwrapBinary,
  resolveBwrapSandboxSpec,
  resolveStoredSessionAccessPolicy,
  wrapToolWithAccessPolicyGuard,
} from "./access-policy.js";
import { runExecProcess, sanitizeHostBaseEnv } from "./bash-tools.exec-runtime.js";
import type { AnyAgentTool } from "./tools/common.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("access-policy normalization & path enforcement", () => {
  it("normalizes valid admin/user policies and rejects traversal or invalid roles", () => {
    expect(
      normalizeSessionAccessPolicy({
        version: 1,
        actor: "luoshuyang",
        role: "user",
        fs: {
          rwRoots: ["/home/lion/.openclaw/luoshuyang_workspace", "/home/lion/.openclaw/ShareHub"],
          roRoots: ["/home/lion/.openclaw/LoongHub"],
          denyWriteNames: ["AGENTS.md", "TOOLS.md", "HEARTBEAT.md"],
        },
        exec: { sandbox: "bwrap" },
      }),
    ).toEqual({
      version: 1,
      actor: "luoshuyang",
      role: "user",
      fs: {
        rwRoots: ["/home/lion/.openclaw/luoshuyang_workspace", "/home/lion/.openclaw/ShareHub"],
        roRoots: ["/home/lion/.openclaw/LoongHub"],
        denyWriteNames: ["AGENTS.md", "TOOLS.md", "HEARTBEAT.md"],
      },
      exec: { sandbox: "bwrap" },
    });

    expect(
      normalizeSessionAccessPolicy({
        role: "user",
        fs: { rwRoots: ["relative/path"] },
      }),
    ).toBeUndefined();
    expect(
      normalizeSessionAccessPolicy({
        role: "user",
        fs: { rwRoots: ["/home/lion/../etc"] },
      }),
    ).toBeUndefined();
    expect(normalizeSessionAccessPolicy({ role: "superadmin" })).toBeUndefined();
  });

  it("enforces multi-root read/write boundaries, symlink escapes, and control-file protection", () => {
    const root = makeTempDir("openclaw-access-policy-");
    const aliceWs = path.join(root, "alice_workspace");
    const bobWs = path.join(root, "bob_workspace");
    const shareHub = path.join(root, "ShareHub");
    const loongHub = path.join(root, "LoongHub");
    fs.mkdirSync(aliceWs, { recursive: true });
    fs.mkdirSync(bobWs, { recursive: true });
    fs.mkdirSync(shareHub, { recursive: true });
    fs.mkdirSync(loongHub, { recursive: true });
    fs.writeFileSync(path.join(root, "openclaw.json"), '{"token":"secret"}');
    fs.writeFileSync(path.join(aliceWs, "AGENTS.md"), "# rules");
    fs.writeFileSync(path.join(bobWs, "secret.txt"), "bob-only");
    fs.writeFileSync(path.join(loongHub, "guide.md"), "shared-ro");
    fs.symlinkSync(path.join(bobWs, "secret.txt"), path.join(aliceWs, "escape.txt"));
    fs.symlinkSync(path.join(root, "openclaw.json"), path.join(aliceWs, "cfg-link.json"));

    const userPolicy: SessionAccessPolicy = {
      version: 1,
      actor: "alice",
      role: "user",
      fs: {
        rwRoots: [aliceWs, shareHub],
        roRoots: [loongHub],
        denyWriteNames: ["AGENTS.md", "TOOLS.md", "HEARTBEAT.md"],
      },
      exec: { sandbox: "bwrap" },
    };

    // Allowed reads & writes
    expect(
      assertAccessPolicyPath({
        filePath: "notes.txt",
        cwd: aliceWs,
        mode: "write",
        policy: userPolicy,
      }),
    ).toBe(path.join(fs.realpathSync(aliceWs), "notes.txt"));
    expect(
      assertAccessPolicyPath({
        filePath: path.join(shareHub, "report.md"),
        cwd: aliceWs,
        mode: "write",
        policy: userPolicy,
      }),
    ).toBe(path.join(fs.realpathSync(shareHub), "report.md"));
    expect(
      assertAccessPolicyPath({
        filePath: path.join(loongHub, "guide.md"),
        cwd: aliceWs,
        mode: "read",
        policy: userPolicy,
      }),
    ).toBe(path.join(fs.realpathSync(loongHub), "guide.md"));

    // Denied: write to LoongHub, read/write bobWs, read openclaw.json, symlink escapes, edit AGENTS.md
    expect(() =>
      assertAccessPolicyPath({
        filePath: path.join(loongHub, "guide.md"),
        cwd: aliceWs,
        mode: "write",
        policy: userPolicy,
      }),
    ).toThrow(/Access denied/);
    expect(() =>
      assertAccessPolicyPath({
        filePath: path.join(bobWs, "secret.txt"),
        cwd: aliceWs,
        mode: "read",
        policy: userPolicy,
      }),
    ).toThrow(/Access denied/);
    expect(() =>
      assertAccessPolicyPath({
        filePath: path.join(root, "openclaw.json"),
        cwd: aliceWs,
        mode: "read",
        policy: userPolicy,
      }),
    ).toThrow(/Access denied/);
    expect(() =>
      assertAccessPolicyPath({
        filePath: path.join(aliceWs, "escape.txt"),
        cwd: aliceWs,
        mode: "read",
        policy: userPolicy,
      }),
    ).toThrow(/Access denied/);
    expect(() =>
      assertAccessPolicyPath({
        filePath: path.join(aliceWs, "cfg-link.json"),
        cwd: aliceWs,
        mode: "read",
        policy: userPolicy,
      }),
    ).toThrow(/Access denied/);
    expect(() =>
      assertAccessPolicyPath({
        filePath: path.join(aliceWs, "AGENTS.md"),
        cwd: aliceWs,
        mode: "write",
        policy: userPolicy,
      }),
    ).toThrow(/read-only/);

    // Admin keeps host read/write access (and direct host exec) while control files stay protected
    const adminPolicy: SessionAccessPolicy = {
      version: 1,
      actor: "admin",
      role: "admin",
      fs: { denyWriteNames: ["AGENTS.md", "TOOLS.md", "HEARTBEAT.md"] },
      exec: { sandbox: "none" },
    };
    expect(
      assertAccessPolicyPath({
        filePath: path.join(bobWs, "secret.txt"),
        cwd: aliceWs,
        mode: "read",
        policy: adminPolicy,
      }),
    ).toBe(path.join(fs.realpathSync(bobWs), "secret.txt"));
    expect(() =>
      assertAccessPolicyPath({
        filePath: path.join(aliceWs, "AGENTS.md"),
        cwd: aliceWs,
        mode: "write",
        policy: adminPolicy,
      }),
    ).toThrow(/read-only/);
    expect(resolveBwrapSandboxSpec({ policy: adminPolicy })).toBeUndefined();
  });

  it("blocks disallowed apply_patch targets via wrapped tool", async () => {
    const root = makeTempDir("openclaw-patch-policy-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    let executed = false;
    const dummyTool = {
      name: "apply_patch",
      description: "patch",
      parameters: {},
      execute: async () => {
        executed = true;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as AnyAgentTool;

    const guarded = wrapToolWithAccessPolicyGuard({
      tool: dummyTool,
      cwd: ws,
      mode: "apply_patch",
      policy: {
        version: 1,
        role: "user",
        fs: { rwRoots: [ws], denyWriteNames: ["AGENTS.md"] },
      },
    });

    await expect(
      guarded.execute("c1", {
        input: "*** Begin Patch\n*** Update File: AGENTS.md\n@@\n-a\n+b\n*** End Patch",
      }),
    ).rejects.toThrow(/read-only/);
    expect(executed).toBe(false);
  });

  it("inherits parent accessPolicy for spawned subagent sessions", () => {
    const storeDir = makeTempDir("openclaw-store-policy-");
    const storeFile = path.join(storeDir, "sessions.json");
    const parentKey = "agent:alice:tenant:alice:web:c1:role:user";
    const childKey = "agent:alice:subagent:child-1";
    const parentPolicy: SessionAccessPolicy = {
      version: 1,
      actor: "alice",
      role: "user",
      fs: { rwRoots: ["/tmp/alice_ws"] },
      exec: { sandbox: "bwrap" },
    };
    fs.writeFileSync(
      storeFile,
      JSON.stringify({
        [parentKey]: { sessionId: "s-parent", updatedAt: 1, accessPolicy: parentPolicy },
        [childKey]: { sessionId: "s-child", updatedAt: 2, spawnedBy: parentKey },
      }),
    );

    const cfg = { session: { store: storeFile } } as unknown as OpenClawConfig;
    expect(resolveStoredSessionAccessPolicy(childKey, cfg)).toEqual(parentPolicy);
  });

  it("strips internal plugin tokens from host exec base env", () => {
    const sanitized = sanitizeHostBaseEnv({
      PATH: "/usr/bin",
      HOME: "/home/lion",
      OPENCLAW_GATEWAY_TOKEN: "secret-gw",
      LOONGX_INTERNAL_TOKEN: "secret-internal",
      REMOTE_PLUGIN_TOKEN: "secret-plugin",
      NORMAL_VAR: "keep-me",
    });
    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.NORMAL_VAR).toBe("keep-me");
    expect(sanitized.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
    expect(sanitized.LOONGX_INTERNAL_TOKEN).toBeUndefined();
    expect(sanitized.REMOTE_PLUGIN_TOKEN).toBeUndefined();
  });

  it.skipIf(!resolveBwrapBinary())(
    "enforces real Linux bwrap mount isolation, read-only control overlays, and isolated /tmp",
    async () => {
      const stateDir = makeTempDir("openclaw-bwrap-state-");
      const aliceWs = path.join(stateDir, "alice_workspace");
      const bobWs = path.join(stateDir, "bob_workspace");
      const loongHub = path.join(stateDir, "LoongHub");
      const fakeSshTmp = makeTempDir("loongx-ssh-leak-");
      fs.mkdirSync(aliceWs, { recursive: true });
      fs.mkdirSync(bobWs, { recursive: true });
      fs.mkdirSync(loongHub, { recursive: true });
      fs.writeFileSync(path.join(stateDir, "openclaw.json"), '{"token":"top-secret"}');
      fs.writeFileSync(path.join(aliceWs, "AGENTS.md"), "immutable-rules");
      fs.writeFileSync(path.join(bobWs, ".minio_env"), "MINIO_SECRET_KEY=bob-secret");
      fs.writeFileSync(path.join(loongHub, "manual.txt"), "loonghub-ro-data");
      fs.writeFileSync(path.join(fakeSshTmp, "control"), "ssh-mux-socket");

      const policy: SessionAccessPolicy = {
        version: 1,
        actor: "alice",
        role: "user",
        fs: {
          rwRoots: [aliceWs],
          roRoots: [loongHub],
          denyWriteNames: ["AGENTS.md"],
        },
        exec: { sandbox: "bwrap" },
      };
      const spec = resolveBwrapSandboxSpec({ policy, stateDir })!;
      expect(spec).toBeDefined();

      // Reject disallowed workdir before spawning
      expect(() => assertBwrapWorkdirAllowed(bobWs, spec)).toThrow(/Access denied/);

      const script = [
        `echo ok > "${path.join(aliceWs, "output.txt")}" && echo WRITE_OWN_OK`,
        `cat "${path.join(loongHub, "manual.txt")}"`,
        `(echo hack >> "${path.join(loongHub, "manual.txt")}" 2>/dev/null && echo LOONGHUB_WRITABLE || echo LOONGHUB_RO_OK)`,
        `(echo hack >> "${path.join(aliceWs, "AGENTS.md")}" 2>/dev/null && echo AGENTS_WRITABLE || echo AGENTS_RO_OK)`,
        `(test -e "${path.join(stateDir, "openclaw.json")}" && echo CONFIG_VISIBLE || echo CONFIG_HIDDEN_OK)`,
        `(test -e "${path.join(bobWs, ".minio_env")}" && echo BOB_VISIBLE || echo BOB_HIDDEN_OK)`,
        `(test -e "${path.join(fakeSshTmp, "control")}" && echo SSH_TMP_VISIBLE || echo SSH_TMP_HIDDEN_OK)`,
      ].join("; ");

      const run = await runExecProcess({
        command: script,
        workdir: aliceWs,
        env: sanitizeHostBaseEnv({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: aliceWs }),
        bwrapSandbox: spec,
        usePty: false,
        warnings: [],
        maxOutput: 65536,
        pendingMaxOutput: 16384,
        notifyOnExit: false,
        timeoutSec: 15,
      });
      const outcome = await run.promise;

      expect(outcome.exitCode).toBe(0);
      expect(outcome.aggregated).toContain("WRITE_OWN_OK");
      expect(outcome.aggregated).toContain("loonghub-ro-data");
      expect(outcome.aggregated).toContain("LOONGHUB_RO_OK");
      expect(outcome.aggregated).toContain("AGENTS_RO_OK");
      expect(outcome.aggregated).toContain("CONFIG_HIDDEN_OK");
      expect(outcome.aggregated).toContain("BOB_HIDDEN_OK");
      expect(outcome.aggregated).toContain("SSH_TMP_HIDDEN_OK");
      expect(fs.readFileSync(path.join(aliceWs, "AGENTS.md"), "utf8")).toBe("immutable-rules");
      expect(fs.readFileSync(path.join(aliceWs, "output.txt"), "utf8").trim()).toBe("ok");
    },
  );
});
