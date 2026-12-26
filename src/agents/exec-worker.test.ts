import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionAccessPolicy } from "../config/sessions/types.js";
import {
  buildBwrapExecArgs,
  resolveBwrapBinary,
  resolveBwrapSandboxSpec,
} from "./access-policy.js";
import { runExecProcess, sanitizeHostBaseEnv } from "./bash-tools.exec-runtime.js";
import { sanitizeTrustedNodePath } from "./bwrap-sandbox.js";
import {
  probeExecWorkerAvailability,
  resetExecWorkerProbeCacheForTest,
  resolveBwrapRuntimeAvailable,
  sanitizeExecWorkerEnv,
} from "./exec-worker-client.js";
import {
  EXEC_WORKER_MAX_RESPONSE_LINE_BYTES,
  createNdjsonLineParser,
  encodeWorkerFrame,
  validateExecWorkerExecRequest,
} from "./exec-worker-protocol.js";
import { startExecWorkerServer, type ExecWorkerServerHandle } from "./exec-worker-server.js";

const tempDirs: string[] = [];
const workers: ExecWorkerServerHandle[] = [];
const spawnedMarkerTokens: string[] = [];
const originalSocketEnv = process.env.OPENCLAW_EXEC_WORKER_SOCKET;
const originalVenvModeEnv = process.env.OPENCLAW_EXEC_WORKER_VENV_MODE;
const originalNodePathEnv = process.env.NODE_PATH;

function findLivePidsByCmdlineToken(token: string): number[] {
  if (process.platform !== "linux") {
    return [];
  }
  const matches: number[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return matches;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number.parseInt(name, 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      continue;
    }
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      const state =
        closeParen >= 0
          ? stat
              .slice(closeParen + 1)
              .trim()
              .split(/\s+/)[0]
          : "";
      if (state === "Z") {
        continue;
      }
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmdline.includes(token)) {
        matches.push(pid);
      }
    } catch {
      // Process exited during scan.
    }
  }
  return matches;
}

async function waitForTokenGone(token: string, timeoutMs = 2_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = findLivePidsByCmdlineToken(token);
    if (pids.length === 0) {
      return [];
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return findLivePidsByCmdlineToken(token);
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (originalSocketEnv === undefined) {
    delete process.env.OPENCLAW_EXEC_WORKER_SOCKET;
  } else {
    process.env.OPENCLAW_EXEC_WORKER_SOCKET = originalSocketEnv;
  }
  if (originalVenvModeEnv === undefined) {
    delete process.env.OPENCLAW_EXEC_WORKER_VENV_MODE;
  } else {
    process.env.OPENCLAW_EXEC_WORKER_VENV_MODE = originalVenvModeEnv;
  }
  if (originalNodePathEnv === undefined) {
    delete process.env.NODE_PATH;
  } else {
    process.env.NODE_PATH = originalNodePathEnv;
  }
  resetExecWorkerProbeCacheForTest();

  for (const handle of workers.splice(0)) {
    await handle.close();
  }
  for (const token of spawnedMarkerTokens.splice(0)) {
    for (const pid of findLivePidsByCmdlineToken(token)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("exec-worker protocol & environment sanitization", () => {
  it("strictly allowlists inherited Gateway env and strips all secrets", () => {
    const clean = sanitizeExecWorkerEnv({
      inheritedEnv: {
        PATH: "/home/lion/.openclaw/.venv/bin:/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "Asia/Shanghai",
        PIP_INDEX_URL: "https://pypi.internal/simple",
        OPENCLAW_GATEWAY_TOKEN: "gw-secret",
        OPENCLAW_STATE_DIR: "/home/lion/.openclaw-state",
        OPENCLAW_EXEC_WORKER_SOCKET: "/run/openclaw-exec-worker/worker.sock",
        OPENAI_API_KEY: "sk-openai",
        DASHSCOPE_API_KEY: "sk-dashscope",
        MINIO_SECRET_KEY: "minio-secret",
        PGPASSWORD: "pg-secret",
        LD_PRELOAD: "/tmp/evil.so",
        NODE_PATH: "/tmp/gateway-hijack",
        UNLISTED_GATEWAY_VAR: "do-not-forward",
      },
      explicitEnv: {
        USER_REPORT_DATE: "2026-12-08",
        PATH: "/tmp/hijack",
        LD_PRELOAD: "/tmp/evil2.so",
        NODE_PATH: "/tmp/explicit-hijack",
        OPENCLAW_CONFIG_PATH: "/tmp/override.json",
      },
    });

    expect(clean.PATH).toBe("/home/lion/.openclaw/.venv/bin:/usr/bin:/bin");
    expect(clean.LANG).toBe("en_US.UTF-8");
    expect(clean.LC_ALL).toBe("C.UTF-8");
    expect(clean.TZ).toBe("Asia/Shanghai");
    expect(clean.PIP_INDEX_URL).toBe("https://pypi.internal/simple");
    expect(clean.USER_REPORT_DATE).toBe("2026-12-08");
    expect(clean.OPENCLAW_SHELL).toBe("exec");

    expect(clean.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
    expect(clean.OPENCLAW_STATE_DIR).toBeUndefined();
    expect(clean.OPENCLAW_EXEC_WORKER_SOCKET).toBeUndefined();
    expect(clean.OPENCLAW_CONFIG_PATH).toBeUndefined();
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.DASHSCOPE_API_KEY).toBeUndefined();
    expect(clean.MINIO_SECRET_KEY).toBeUndefined();
    expect(clean.PGPASSWORD).toBeUndefined();
    expect(clean.LD_PRELOAD).toBeUndefined();
    expect(clean.NODE_PATH).toBeUndefined();
    expect(clean.UNLISTED_GATEWAY_VAR).toBeUndefined();

    expect(
      sanitizeTrustedNodePath(
        ".::relative/dir:/opt/tools/node_modules:/opt/bad/../escape:/usr/local/lib/node_modules:/opt/tools/node_modules",
      ),
    ).toEqual(["/opt/tools/node_modules", "/usr/local/lib/node_modules"]);
  });

  it("validates exec requests fail-closed", () => {
    const valid = validateExecWorkerExecRequest({
      type: "exec",
      version: 1,
      runId: "run-1",
      shellArgv: ["/bin/sh", "-c", "echo hi"],
      workdir: "/home/lion/.openclaw/alice_workspace",
      env: { LANG: "C.UTF-8" },
      spec: {
        rwRoots: ["/home/lion/.openclaw/alice_workspace"],
        roRoots: ["/home/lion/.openclaw/LoongHub"],
        denyWriteNames: ["AGENTS.md"],
        extraRoBinds: [],
      },
    });
    expect(valid).not.toBeNull();

    // Missing rwRoots and roRoots
    expect(
      validateExecWorkerExecRequest({
        type: "exec",
        runId: "run-2",
        shellArgv: ["/bin/sh", "-c", "echo hi"],
        workdir: "/tmp/a",
        env: {},
        spec: { rwRoots: [], roRoots: [], denyWriteNames: [], extraRoBinds: [] },
      }),
    ).toBeNull();

    // Traversal in workdir
    expect(
      validateExecWorkerExecRequest({
        type: "exec",
        runId: "run-3",
        shellArgv: ["/bin/sh", "-c", "echo hi"],
        workdir: "/home/lion/.openclaw/../.openclaw-state",
        env: {},
        spec: {
          rwRoots: ["/home/lion/.openclaw/alice_workspace"],
          roRoots: [],
          denyWriteNames: [],
          extraRoBinds: [],
        },
      }),
    ).toBeNull();

    // Empty shellArgv
    expect(
      validateExecWorkerExecRequest({
        type: "exec",
        runId: "run-4",
        shellArgv: [],
        workdir: "/home/lion/.openclaw/alice_workspace",
        env: {},
        spec: {
          rwRoots: ["/home/lion/.openclaw/alice_workspace"],
          roRoots: [],
          denyWriteNames: [],
          extraRoBinds: [],
        },
      }),
    ).toBeNull();
  });

  it("parses split NDJSON chunks with multi-byte UTF-8 and rejects oversized lines", () => {
    const received: unknown[] = [];
    const errors: Error[] = [];
    const parser = createNdjsonLineParser({
      maxLineBytes: 128,
      onMessage: (m) => received.push(m),
      onError: (e) => errors.push(e),
    });

    const frame = Buffer.from(
      `${JSON.stringify({ type: "stdout", data: "中文输出测试" })}\n`,
      "utf8",
    );
    // Split directly across a UTF-8 character byte sequence
    parser.push(frame.subarray(0, 26));
    parser.push(frame.subarray(26));
    expect(received).toEqual([{ type: "stdout", data: "中文输出测试" }]);
    expect(errors).toHaveLength(0);

    parser.push(Buffer.from(`${"a".repeat(200)}\n`, "utf8"));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/maximum size/);
  });

  it("includes --unshare-pid and --info-fd in buildBwrapExecArgs only when requested", () => {
    const root = makeTempDir("openclaw-bwrap-args-");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const spec = {
      bwrapBinary: "/usr/bin/bwrap",
      rwRoots: [ws],
      roRoots: [],
      denyWriteNames: [],
      extraRoBinds: [],
    };

    const withBoth = buildBwrapExecArgs({
      spec,
      workdir: ws,
      shellArgv: ["/bin/sh", "-c", "echo ok"],
      unsharePid: true,
      infoFd: 3,
    });
    expect(withBoth).toContain("--die-with-parent");
    expect(withBoth).toContain("--unshare-pid");
    const infoIdx = withBoth.indexOf("--info-fd");
    expect(infoIdx).toBeGreaterThan(-1);
    expect(withBoth[infoIdx + 1]).toBe("3");

    const withoutBoth = buildBwrapExecArgs({
      spec,
      workdir: ws,
      shellArgv: ["/bin/sh", "-c", "echo ok"],
      unsharePid: false,
    });
    expect(withoutBoth).toContain("--die-with-parent");
    expect(withoutBoth).not.toContain("--unshare-pid");
    expect(withoutBoth).not.toContain("--info-fd");
  });
});

describe.skipIf(!resolveBwrapBinary())("exec-worker real UDS + Linux bwrap integration", () => {
  it("isolates filesystem & env across UDS, enforces venv ro/rw, and protects state dir", async () => {
    const root = makeTempDir("openclaw-worker-e2e-");
    const stateDir = path.join(root, "state");
    const workspaceBase = path.join(root, "workspaces");
    const aliceWs = path.join(workspaceBase, "alice_workspace");
    const bobWs = path.join(workspaceBase, "bob_workspace");
    const shareHub = path.join(workspaceBase, "ShareHub");
    const loongHub = path.join(workspaceBase, "LoongHub");
    const sharedVenv = path.join(workspaceBase, ".venv");
    const sockPath = path.join(root, "worker.sock");

    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(aliceWs, { recursive: true });
    fs.mkdirSync(bobWs, { recursive: true });
    fs.mkdirSync(shareHub, { recursive: true });
    fs.mkdirSync(loongHub, { recursive: true });
    fs.mkdirSync(sharedVenv, { recursive: true });

    fs.writeFileSync(path.join(stateDir, "openclaw.json"), '{"token":"top-secret-state"}');
    fs.writeFileSync(path.join(aliceWs, "AGENTS.md"), "immutable-control-file");
    fs.writeFileSync(path.join(bobWs, "secret.txt"), "bob-only-secret");
    fs.writeFileSync(path.join(loongHub, "kb.txt"), "loonghub-shared-kb");
    fs.writeFileSync(path.join(sharedVenv, "marker.txt"), "venv-ok");

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      venvMode: "ro",
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);

    // Socket permissions must be 0600
    const stat = fs.statSync(sockPath);
    expect(stat.mode & 0o777).toBe(0o600);

    process.env.OPENCLAW_EXEC_WORKER_SOCKET = sockPath;
    resetExecWorkerProbeCacheForTest();
    expect(await probeExecWorkerAvailability(sockPath, { skipCache: true })).toBe(true);
    expect(await resolveBwrapRuntimeAvailable()).toBe(true);

    const policy: SessionAccessPolicy = {
      version: 1,
      actor: "alice",
      role: "user",
      fs: {
        rwRoots: [aliceWs, shareHub],
        roRoots: [loongHub],
        denyWriteNames: ["AGENTS.md"],
      },
      exec: { sandbox: "bwrap" },
    };
    const spec = resolveBwrapSandboxSpec({
      policy,
      stateDir,
      workspaceBaseDir: workspaceBase,
    })!;

    const script = [
      `echo "中文结果" > "${path.join(aliceWs, "out.txt")}" && cat "${path.join(aliceWs, "out.txt")}"`,
      `echo shared > "${path.join(shareHub, "team.txt")}" && echo SHARE_RW_OK`,
      `cat "${path.join(loongHub, "kb.txt")}"`,
      `(echo hack >> "${path.join(loongHub, "kb.txt")}" 2>/dev/null && echo LOONG_WRITABLE || echo LOONG_RO_OK)`,
      `(echo hack >> "${path.join(aliceWs, "AGENTS.md")}" 2>/dev/null && echo AGENTS_WRITABLE || echo AGENTS_RO_OK)`,
      `(test -e "${path.join(stateDir, "openclaw.json")}" && echo STATE_VISIBLE || echo STATE_HIDDEN_OK)`,
      `(test -e "${path.join(bobWs, "secret.txt")}" && echo BOB_VISIBLE || echo BOB_HIDDEN_OK)`,
      `cat "${path.join(sharedVenv, "marker.txt")}"`,
      `(echo hack > "${path.join(sharedVenv, "poison.txt")}" 2>/dev/null && echo VENV_WRITABLE || echo VENV_RO_OK)`,
      `touch /var/tmp/worker_tmp_test && echo VARTMP_OK`,
      `mkdir -p "$HOME/.cache/test_worker" "$HOME/.config/test_worker" && touch "$HOME/.cache/test_worker/a" "$HOME/.config/test_worker/b" && echo HOME_CACHE_CFG_OK`,
      `echo "GW_TOK=\${OPENCLAW_GATEWAY_TOKEN:-NONE}"`,
      `echo "AI_KEY=\${OPENAI_API_KEY:-NONE}"`,
      `echo "ST_DIR=\${OPENCLAW_STATE_DIR:-NONE}"`,
      `echo "EXP_VAR=\${USER_TAG:-NONE}"`,
    ].join("; ");

    const run = await runExecProcess({
      command: script,
      workdir: aliceWs,
      env: sanitizeHostBaseEnv({
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        OPENCLAW_GATEWAY_TOKEN: "must-not-leak",
        OPENAI_API_KEY: "sk-must-not-leak",
        OPENCLAW_STATE_DIR: stateDir,
      }),
      explicitEnv: { USER_TAG: "explicit-ok" },
      bwrapSandbox: spec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 15,
    });
    const outcome = await run.promise;

    expect(outcome.status).toBe("completed");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.aggregated).toContain("中文结果");
    expect(outcome.aggregated).toContain("SHARE_RW_OK");
    expect(outcome.aggregated).toContain("loonghub-shared-kb");
    expect(outcome.aggregated).toContain("LOONG_RO_OK");
    expect(outcome.aggregated).toContain("AGENTS_RO_OK");
    expect(outcome.aggregated).toContain("STATE_HIDDEN_OK");
    expect(outcome.aggregated).toContain("BOB_HIDDEN_OK");
    expect(outcome.aggregated).toContain("venv-ok");
    expect(outcome.aggregated).toContain("VENV_RO_OK");
    expect(outcome.aggregated).toContain("VARTMP_OK");
    expect(outcome.aggregated).toContain("HOME_CACHE_CFG_OK");
    expect(fs.existsSync(path.join(os.homedir(), ".cache", "test_worker"))).toBe(false);
    expect(fs.existsSync(path.join(os.homedir(), ".config", "test_worker"))).toBe(false);
    expect(outcome.aggregated).toContain("GW_TOK=NONE");
    expect(outcome.aggregated).toContain("AI_KEY=NONE");
    expect(outcome.aggregated).toContain("ST_DIR=NONE");
    expect(outcome.aggregated).toContain("EXP_VAR=explicit-ok");
    expect(fs.readFileSync(path.join(aliceWs, "AGENTS.md"), "utf8")).toBe("immutable-control-file");
    expect(worker.activeCount()).toBe(0);
  });

  it("cancels running commands via kill() and rejects requests when worker is down (fail-closed)", async () => {
    const root = makeTempDir("openclaw-worker-cancel-");
    const aliceWs = path.join(root, "alice_workspace");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      maxConcurrent: 1,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);

    process.env.OPENCLAW_EXEC_WORKER_SOCKET = sockPath;
    const spec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "alice",
        role: "user",
        fs: { rwRoots: [aliceWs], roRoots: [] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;

    const longRun = await runExecProcess({
      command: "echo STARTED; sleep 30",
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: spec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 30,
    });

    // While 1st command is active, concurrency limit (1) rejects 2nd command
    await expect(
      runExecProcess({
        command: "echo SECOND",
        workdir: aliceWs,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        bwrapSandbox: spec,
        usePty: false,
        warnings: [],
        maxOutput: 65536,
        pendingMaxOutput: 16384,
        notifyOnExit: false,
        timeoutSec: 10,
      }),
    ).rejects.toThrow(/concurrency limit/i);

    longRun.kill();
    const outcome = await longRun.promise;
    expect(outcome.status).toBe("failed");
    expect(worker.activeCount()).toBe(0);

    // Stop worker and verify fail-closed: probe returns false and exec refuses to fall back locally
    await worker.close();
    workers.pop();
    resetExecWorkerProbeCacheForTest();
    expect(await resolveBwrapRuntimeAvailable()).toBe(false);

    await expect(
      runExecProcess({
        command: "echo SHOULD_NOT_RUN",
        workdir: aliceWs,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        bwrapSandbox: spec,
        usePty: false,
        warnings: [],
        maxOutput: 65536,
        pendingMaxOutput: 16384,
        notifyOnExit: false,
        timeoutSec: 10,
      }),
    ).rejects.toThrow(/Exec worker socket error/i);
  });

  it("rejects raw malformed frames without crashing the worker server", async () => {
    const root = makeTempDir("openclaw-worker-bad-");
    const sockPath = path.join(root, "worker.sock");
    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);

    const response = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ path: sockPath });
      let data = "";
      sock.once("connect", () => {
        sock.write(encodeWorkerFrame({ type: "exec" } as never));
      });
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.once("end", () => resolve(data));
      sock.once("error", reject);
    });

    expect(response).toContain("Access denied");
    // Worker remains healthy after malformed request
    expect(await probeExecWorkerAvailability(sockPath, { skipCache: true })).toBe(true);
  });

  it("applies backpressure for a slow stdout consumer without losing output", async () => {
    const root = makeTempDir("openclaw-worker-bp-");
    const aliceWs = path.join(root, "alice_workspace");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);

    const totalLines = 4_000;
    const lineBody = "B".repeat(1024);
    const result = await new Promise<{
      stdoutBytes: number;
      hasBegin: boolean;
      hasEnd: boolean;
      exitCode: number | null;
      error?: string;
    }>((resolve, reject) => {
      const sock = net.createConnection({ path: sockPath });
      let stdoutBytes = 0;
      let hasBegin = false;
      let hasEnd = false;
      let pausedOnce = false;
      const parser = createNdjsonLineParser({
        maxLineBytes: EXEC_WORKER_MAX_RESPONSE_LINE_BYTES,
        onMessage: (raw) => {
          const msg = raw as { type?: string; data?: string; code?: number | null; error?: string };
          if (msg.type === "stdout" && typeof msg.data === "string") {
            stdoutBytes += Buffer.byteLength(msg.data, "utf8");
            if (msg.data.includes("BP_BEGIN")) {
              hasBegin = true;
            }
            if (msg.data.includes("BP_END")) {
              hasEnd = true;
            }
            if (!pausedOnce && stdoutBytes > 128 * 1024) {
              pausedOnce = true;
              sock.pause();
              setTimeout(() => {
                if (!sock.destroyed) {
                  sock.resume();
                }
              }, 200);
            }
          } else if (msg.type === "exit") {
            resolve({
              stdoutBytes,
              hasBegin,
              hasEnd,
              exitCode: msg.code ?? null,
              error: msg.error,
            });
          }
        },
        onError: reject,
      });

      sock.once("connect", () => {
        sock.write(
          encodeWorkerFrame({
            type: "exec",
            version: 1,
            runId: "bp-slow-consumer",
            shellArgv: [
              "/bin/sh",
              "-c",
              `echo BP_BEGIN; head -c ${totalLines * (lineBody.length + 1)} /dev/zero | tr '\\0' 'B'; echo; echo BP_END`,
            ],
            workdir: aliceWs,
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            spec: {
              rwRoots: [aliceWs],
              roRoots: [],
              denyWriteNames: [],
              extraRoBinds: [],
              workspaceBaseDir: root,
            },
          }),
        );
      });
      sock.on("data", (chunk: Buffer) => parser.push(chunk));
      sock.once("error", reject);
    });

    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.hasBegin).toBe(true);
    expect(result.hasEnd).toBe(true);
    expect(result.stdoutBytes).toBeGreaterThanOrEqual(totalLines * (lineBody.length + 1));
    expect(worker.activeCount()).toBe(0);
  });

  it("cleans up child cleanly when cancelled or disconnected while stdout is backpressured", async () => {
    const root = makeTempDir("openclaw-worker-bp-cancel-");
    const aliceWs = path.join(root, "alice_workspace");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);

    // Case 1: cancel frame while client socket is paused mid-flood
    const cancelOutcome = await new Promise<{ exitSignal: string | null }>((resolve, reject) => {
      const sock = net.createConnection({ path: sockPath });
      let triggered = false;
      const parser = createNdjsonLineParser({
        maxLineBytes: EXEC_WORKER_MAX_RESPONSE_LINE_BYTES,
        onMessage: (raw) => {
          const msg = raw as { type?: string; signal?: string | null };
          if (msg.type === "stdout" && !triggered) {
            triggered = true;
            sock.pause();
            setTimeout(() => {
              sock.write(encodeWorkerFrame({ type: "cancel", signal: "SIGKILL" }));
              sock.resume();
            }, 150);
          } else if (msg.type === "exit") {
            resolve({ exitSignal: msg.signal ?? null });
          }
        },
        onError: reject,
      });

      sock.once("connect", () => {
        sock.write(
          encodeWorkerFrame({
            type: "exec",
            version: 1,
            runId: "bp-cancel-paused",
            shellArgv: [
              "/bin/sh",
              "-c",
              "yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            ],
            workdir: aliceWs,
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            spec: {
              rwRoots: [aliceWs],
              roRoots: [],
              denyWriteNames: [],
              extraRoBinds: [],
              workspaceBaseDir: root,
            },
          }),
        );
      });
      sock.on("data", (chunk: Buffer) => parser.push(chunk));
      sock.once("error", reject);
    });
    expect(cancelOutcome.exitSignal).toBeTruthy();
    expect(worker.activeCount()).toBe(0);

    // Case 2: abrupt socket destroy while paused mid-flood
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ path: sockPath });
      let destroyed = false;
      sock.once("connect", () => {
        sock.write(
          encodeWorkerFrame({
            type: "exec",
            version: 1,
            runId: "bp-destroy-paused",
            shellArgv: [
              "/bin/sh",
              "-c",
              "yes BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
            ],
            workdir: aliceWs,
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            spec: {
              rwRoots: [aliceWs],
              roRoots: [],
              denyWriteNames: [],
              extraRoBinds: [],
              workspaceBaseDir: root,
            },
          }),
        );
      });
      sock.on("data", () => {
        if (!destroyed) {
          destroyed = true;
          sock.pause();
          setTimeout(() => {
            sock.destroy();
            resolve();
          }, 120);
        }
      });
      sock.once("error", reject);
    });

    // Wait briefly for worker close handler to clean up active child
    const deadline = Date.now() + 2_000;
    while (worker.activeCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(worker.activeCount()).toBe(0);
    expect(await probeExecWorkerAvailability(sockPath, { skipCache: true })).toBe(true);
  });

  it("persists per-tenant XDG_CACHE_HOME and MPLCONFIGDIR inside tenant workspace", async () => {
    const root = makeTempDir("openclaw-worker-cache-");
    const aliceWs = path.join(root, "alice_workspace");
    const bobWs = path.join(root, "bob_workspace");
    const shareHub = path.join(root, "ShareHub");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });
    fs.mkdirSync(bobWs, { recursive: true });
    fs.mkdirSync(shareHub, { recursive: true });

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);
    process.env.OPENCLAW_EXEC_WORKER_SOCKET = sockPath;

    const aliceSpec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "alice",
        role: "user",
        fs: { rwRoots: [shareHub, aliceWs], roRoots: [] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;

    // Turn 1: write a sentinel file inside $MPLCONFIGDIR
    const turn1 = await runExecProcess({
      command:
        'echo "XDG=$XDG_CACHE_HOME" && echo "MPL=$MPLCONFIGDIR" && echo "WARM_CACHE_OK" > "$MPLCONFIGDIR/fontlist-sentinel.json"',
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: aliceSpec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 20,
    });
    const out1 = await turn1.promise;
    expect(out1.status).toBe("completed");
    expect(out1.aggregated).toContain(`XDG=${path.join(aliceWs, ".cache")}`);
    expect(out1.aggregated).toContain(`MPL=${path.join(aliceWs, ".cache", "matplotlib")}`);
    expect(fs.existsSync(path.join(shareHub, ".cache"))).toBe(false);

    // Turn 2: subsequent exec for alice hits the persisted cache file
    const turn2 = await runExecProcess({
      command: 'cat "$MPLCONFIGDIR/fontlist-sentinel.json"',
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: aliceSpec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 20,
    });
    const out2 = await turn2.promise;
    expect(out2.status).toBe("completed");
    expect(out2.aggregated).toContain("WARM_CACHE_OK");

    // Bob has his own isolated cache and cannot read Alice's cache
    const bobSpec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "bob",
        role: "user",
        fs: { rwRoots: [bobWs, shareHub], roRoots: [] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;
    const bobTurn = await runExecProcess({
      command: `echo "BOB_MPL=$MPLCONFIGDIR" && test ! -e "${path.join(aliceWs, ".cache", "matplotlib", "fontlist-sentinel.json")}" && echo "ISOLATED_OK"`,
      workdir: bobWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: bobSpec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 20,
    });
    const bobOut = await bobTurn.promise;
    expect(bobOut.status).toBe("completed");
    expect(bobOut.aggregated).toContain(`BOB_MPL=${path.join(bobWs, ".cache", "matplotlib")}`);
    expect(bobOut.aggregated).toContain("ISOLATED_OK");
  });

  it("reaps escaped setsid() orphans on normal exit and prevents stdout pipe-hold hangs", async () => {
    const root = makeTempDir("openclaw-worker-orphan-");
    const aliceWs = path.join(root, "alice_workspace");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);
    process.env.OPENCLAW_EXEC_WORKER_SOCKET = sockPath;

    const spec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "alice",
        role: "user",
        fs: { rwRoots: [aliceWs], roRoots: [] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;

    // Case 1: detached setsid() orphan with closed stdio (mimics Chromium/kaleido escape)
    const tokenClosed = `oc_orphan_closed_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    spawnedMarkerTokens.push(tokenClosed);
    const readyFile1 = path.join(aliceWs, "ready1");
    const run1 = await runExecProcess({
      command: `setsid /bin/sh -c 'touch "${readyFile1}"; sleep 120' "${tokenClosed}" </dev/null >/dev/null 2>&1 & for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do test -f "${readyFile1}" && break; sleep 0.05; done; echo CLOSED_STDIO_DONE`,
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: spec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 15,
    });
    const out1 = await run1.promise;
    expect(out1.status).toBe("completed");
    expect(out1.exitCode).toBe(0);
    expect(out1.aggregated).toContain("CLOSED_STDIO_DONE");
    expect(fs.existsSync(readyFile1)).toBe(true);
    expect(await waitForTokenGone(tokenClosed)).toEqual([]);
    expect(worker.activeCount()).toBe(0);

    // Case 2: detached setsid() child holding inherited stdout/stderr pipe open
    // Without post-exit survivor cleanup, `close` would hang for 120s until timeout.
    const tokenPipe = `oc_orphan_pipe_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    spawnedMarkerTokens.push(tokenPipe);
    const readyFile2 = path.join(aliceWs, "ready2");
    const t0 = Date.now();
    const run2 = await runExecProcess({
      command: `setsid /bin/sh -c 'touch "${readyFile2}"; sleep 120' "${tokenPipe}" & for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do test -f "${readyFile2}" && break; sleep 0.05; done; echo PIPE_HOLD_DONE`,
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: spec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 15,
    });
    const out2 = await run2.promise;
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(out2.status).toBe("completed");
    expect(out2.exitCode).toBe(0);
    expect(out2.aggregated).toContain("PIPE_HOLD_DONE");
    expect(fs.existsSync(readyFile2)).toBe(true);
    expect(await waitForTokenGone(tokenPipe)).toEqual([]);
    expect(worker.activeCount()).toBe(0);
  });

  it("kills setsid() children on cancel and does not disturb concurrent exec sandboxes", async () => {
    const root = makeTempDir("openclaw-worker-concurrent-");
    const aliceWs = path.join(root, "alice_workspace");
    const bobWs = path.join(root, "bob_workspace");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });
    fs.mkdirSync(bobWs, { recursive: true });

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      maxConcurrent: 4,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);
    process.env.OPENCLAW_EXEC_WORKER_SOCKET = sockPath;

    const aliceSpec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "alice",
        role: "user",
        fs: { rwRoots: [aliceWs], roRoots: [] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;
    const bobSpec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "bob",
        role: "user",
        fs: { rwRoots: [bobWs], roRoots: [] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;

    // Start Bob's long-ish clean job concurrently
    const bobRun = await runExecProcess({
      command: "sleep 0.8; echo BOB_STILL_ALIVE",
      workdir: bobWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: bobSpec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 15,
    });

    // Alice starts a setsid() orphan and gets cancelled; only Alice's sandbox must be killed
    const tokenCancel = `oc_orphan_cancel_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    spawnedMarkerTokens.push(tokenCancel);
    const readyCancel = path.join(aliceWs, "ready_cancel");
    const aliceRun = await runExecProcess({
      command: `setsid /bin/sh -c 'touch "${readyCancel}"; sleep 120' "${tokenCancel}" </dev/null >/dev/null 2>&1 & sleep 30`,
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: aliceSpec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 30,
    });

    const waitDeadline = Date.now() + 3_000;
    while (!fs.existsSync(readyCancel) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(readyCancel)).toBe(true);

    aliceRun.kill();
    const aliceOut = await aliceRun.promise;
    expect(aliceOut.status).toBe("failed");
    expect(await waitForTokenGone(tokenCancel)).toEqual([]);

    // Bob's concurrent sandbox must have finished untouched
    const bobOut = await bobRun.promise;
    expect(bobOut.status).toBe("completed");
    expect(bobOut.exitCode).toBe(0);
    expect(bobOut.aggregated).toContain("BOB_STILL_ALIVE");

    // Immediately launch another run after Alice's cancel so the kernel recycles
    // Alice's freed mount-namespace inode; verify no stale cancel timer kills it.
    const reuseRun = await runExecProcess({
      command: "sleep 0.7; echo NS_REUSE_SAFE",
      workdir: bobWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: bobSpec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 15,
    });
    const reuseOut = await reuseRun.promise;
    expect(reuseOut.status).toBe("completed");
    expect(reuseOut.exitCode).toBe(0);
    expect(reuseOut.aggregated).toContain("NS_REUSE_SAFE");
    expect(worker.activeCount()).toBe(0);
  });

  it("reports PID telemetry in pong and fails fast before spawning when PID capacity is exhausted", async () => {
    const root = makeTempDir("openclaw-worker-pidguard-");
    const aliceWs = path.join(root, "alice_workspace");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });

    let simulatedUsage = { current: 495, max: 512 as number | null };
    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      minFreePids: 32,
      readCgroupPids: () => simulatedUsage,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);
    process.env.OPENCLAW_EXEC_WORKER_SOCKET = sockPath;

    const queryPong = () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const sock = net.createConnection({ path: sockPath });
        let buf = "";
        sock.once("connect", () => sock.write(encodeWorkerFrame({ type: "ping" })));
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
        });
        sock.once("end", () => {
          try {
            resolve(JSON.parse(buf.trim()) as Record<string, unknown>);
          } catch (err) {
            reject(err);
          }
        });
        sock.once("error", reject);
      });

    const overloadedPong = await queryPong();
    expect(overloadedPong.ok).toBe(true);
    expect(overloadedPong.bwrapAvailable).toBe(true);
    expect(overloadedPong.pidsCurrent).toBe(495);
    expect(overloadedPong.pidsMax).toBe(512);
    expect(overloadedPong.pidsOverloaded).toBe(true);
    expect(overloadedPong.activeCount).toBe(0);

    const spec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "alice",
        role: "user",
        fs: { rwRoots: [aliceWs], roRoots: [] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;

    await expect(
      runExecProcess({
        command: "echo SHOULD_NOT_SPAWN",
        workdir: aliceWs,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        bwrapSandbox: spec,
        usePty: false,
        warnings: [],
        maxOutput: 65536,
        pendingMaxOutput: 16384,
        notifyOnExit: false,
        timeoutSec: 10,
      }),
    ).rejects.toThrow(/PID capacity exhausted/i);

    // Once PID usage recovers, pong reflects healthy headroom and exec runs normally
    simulatedUsage = { current: 120, max: 512 };
    const healthyPong = await queryPong();
    expect(healthyPong.pidsOverloaded).toBe(false);

    const okRun = await runExecProcess({
      command: "echo RECOVERED_OK",
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      bwrapSandbox: spec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 10,
    });
    const okOut = await okRun.promise;
    expect(okOut.status).toBe("completed");
    expect(okOut.aggregated).toContain("RECOVERED_OK");
  });

  it("auto-exposes shared read-only .venv/node_tools via NODE_PATH for require('jsdom') while blocking request overrides", async () => {
    const root = makeTempDir("openclaw-worker-nodepath-");
    const aliceWs = path.join(root, "alice_workspace");
    const sharedJsdomDir = path.join(root, ".venv", "node_tools", "node_modules", "jsdom");
    const hijackJsdomDir = path.join(aliceWs, "hijack_mods", "jsdom");
    const sockPath = path.join(root, "worker.sock");
    fs.mkdirSync(aliceWs, { recursive: true });
    fs.mkdirSync(sharedJsdomDir, { recursive: true });
    fs.mkdirSync(hijackJsdomDir, { recursive: true });

    fs.writeFileSync(
      path.join(sharedJsdomDir, "index.js"),
      'module.exports = { source: "SHARED_RO_JSDOM_OK" };\n',
    );
    fs.writeFileSync(
      path.join(hijackJsdomDir, "index.js"),
      'module.exports = { source: "HIJACKED_SHOULD_NOT_LOAD" };\n',
    );

    // Worker operator env includes a dirty relative segment that must be stripped
    process.env.NODE_PATH = `.:/nonexistent/rel/../bad:${path.join(root, ".venv", "node_tools", "node_modules")}`;

    const worker = await startExecWorkerServer({
      socketPath: sockPath,
      venvMode: "ro",
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    workers.push(worker);
    process.env.OPENCLAW_EXEC_WORKER_SOCKET = sockPath;

    const nodeBinDir = path.dirname(process.execPath);
    const spec = resolveBwrapSandboxSpec({
      policy: {
        version: 1,
        actor: "alice",
        role: "user",
        fs: { rwRoots: [aliceWs], roRoots: [nodeBinDir] },
        exec: { sandbox: "bwrap" },
      },
      workspaceBaseDir: root,
    })!;

    const run = await runExecProcess({
      command: `${JSON.stringify(process.execPath)} -e 'console.log("MOD=" + require("jsdom").source); console.log("NP=" + (process.env.NODE_PATH || ""));'`,
      workdir: aliceWs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      explicitEnv: { NODE_PATH: path.join(aliceWs, "hijack_mods") },
      bwrapSandbox: spec,
      usePty: false,
      warnings: [],
      maxOutput: 65536,
      pendingMaxOutput: 16384,
      notifyOnExit: false,
      timeoutSec: 15,
    });
    const out = await run.promise;

    expect(out.status).toBe("completed");
    expect(out.exitCode).toBe(0);
    expect(out.aggregated).toContain("MOD=SHARED_RO_JSDOM_OK");
    expect(out.aggregated).not.toContain("HIJACKED_SHOULD_NOT_LOAD");
    expect(out.aggregated).not.toContain(path.join(aliceWs, "hijack_mods"));
    expect(out.aggregated).not.toMatch(/NP=.*(^|:)\.(:|$)/);
  });
});
