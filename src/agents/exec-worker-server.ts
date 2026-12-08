import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isDangerousHostEnvVarName } from "../infra/host-env-security.js";
import { killProcessTree } from "../process/kill-tree.js";
import {
  applyBwrapSandboxCacheEnv,
  buildBwrapExecArgs,
  resolveBwrapBinary,
  type BwrapSandboxSpec,
} from "./bwrap-sandbox.js";
import {
  ALLOWED_INHERITED_WORKER_ENV_KEYS,
  ALLOWED_WORKER_LOCAL_IDENTITY_ENV_KEYS,
  DEFAULT_EXEC_WORKER_SOCKET_PATH,
  EXEC_WORKER_DEFAULT_MAX_CONCURRENT,
  EXEC_WORKER_MAX_REQUEST_LINE_BYTES,
  EXEC_WORKER_PROTOCOL_VERSION,
  EXEC_WORKER_STDOUT_CHUNK_BYTES,
  createNdjsonLineParser,
  encodeWorkerFrame,
  isSensitiveWorkerEnvKey,
  resolveExecWorkerVenvMode,
  validateExecWorkerExecRequest,
  type ExecWorkerClientMessage,
  type ExecWorkerVenvMode,
} from "./exec-worker-protocol.js";

const WORKER_TIMEOUT_GRACE_MS = 5_000;
const WORKER_CANCEL_GRACE_MS = 500;
const DEFAULT_MAX_SOCKET_BACKLOG_BYTES = 16 * 1024 * 1024;
const BACKLOG_ABORT_DESTROY_MS = 2_000;

export type ExecWorkerServerOptions = {
  socketPath?: string;
  socketMode?: number;
  maxConcurrent?: number;
  maxSocketBacklogBytes?: number;
  venvMode?: ExecWorkerVenvMode;
  bwrapBinary?: string;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
};

export type ExecWorkerServerHandle = {
  socketPath: string;
  close: () => Promise<void>;
  activeCount: () => number;
};

type ActiveChild = {
  runId: string;
  child: ChildProcessWithoutNullStreams;
  kill: (signal?: NodeJS.Signals) => void;
};

function defaultLogger() {
  return {
    info: (msg: string) => process.stderr.write(`[exec-worker] ${msg}\n`),
    warn: (msg: string) => process.stderr.write(`[exec-worker] WARN: ${msg}\n`),
    error: (msg: string) => process.stderr.write(`[exec-worker] ERROR: ${msg}\n`),
  };
}

function removeStaleSocketIfSafe(socketPath: string): void {
  try {
    const stat = fs.lstatSync(socketPath);
    if (!stat.isSocket()) {
      throw new Error(`Refusing to overwrite non-socket file at exec-worker path: ${socketPath}`);
    }
    fs.unlinkSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
    throw err;
  }
}

function buildWorkerChildEnv(
  workerBaseEnv: NodeJS.ProcessEnv,
  requestEnv: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(workerBaseEnv)) {
    if (typeof value !== "string") {
      continue;
    }
    const upper = key.toUpperCase();
    if (isDangerousHostEnvVarName(upper) || isSensitiveWorkerEnvKey(upper)) {
      continue;
    }
    if (
      ALLOWED_WORKER_LOCAL_IDENTITY_ENV_KEYS.has(upper) ||
      ALLOWED_INHERITED_WORKER_ENV_KEYS.has(upper) ||
      upper.startsWith("LC_")
    ) {
      merged[key] = value;
    }
  }

  for (const [key, value] of Object.entries(requestEnv)) {
    const upper = key.toUpperCase();
    if (isDangerousHostEnvVarName(upper)) {
      continue;
    }
    if (upper.startsWith("OPENCLAW_") && upper !== "OPENCLAW_SHELL") {
      continue;
    }
    if (upper.startsWith("CLAWDBOT_")) {
      continue;
    }
    merged[key] = value;
  }

  merged.OPENCLAW_SHELL = "exec";
  return merged;
}

function writeFrameSafe(socket: net.Socket, payload: string): boolean {
  if (socket.destroyed || !socket.writable) {
    return false;
  }
  try {
    return socket.write(payload);
  } catch {
    // Ignore write failures on disconnected sockets.
    return false;
  }
}

function emitDecodedOutput(socket: net.Socket, stream: "stdout" | "stderr", text: string): boolean {
  if (!text) {
    return true;
  }
  let ok = true;
  for (let offset = 0; offset < text.length; offset += EXEC_WORKER_STDOUT_CHUNK_BYTES) {
    const wrote = writeFrameSafe(
      socket,
      encodeWorkerFrame({
        type: stream,
        data: text.slice(offset, offset + EXEC_WORKER_STDOUT_CHUNK_BYTES),
      }),
    );
    if (!wrote) {
      ok = false;
    }
  }
  return ok;
}

export async function startExecWorkerServer(
  opts: ExecWorkerServerOptions = {},
): Promise<ExecWorkerServerHandle> {
  const logger = opts.logger ?? defaultLogger();
  const socketPath = path.resolve(opts.socketPath?.trim() || DEFAULT_EXEC_WORKER_SOCKET_PATH);
  const socketMode = opts.socketMode ?? 0o600;
  const maxConcurrent = Math.max(1, opts.maxConcurrent ?? EXEC_WORKER_DEFAULT_MAX_CONCURRENT);
  const maxSocketBacklogBytes = Math.max(
    EXEC_WORKER_STDOUT_CHUNK_BYTES * 2,
    opts.maxSocketBacklogBytes ?? DEFAULT_MAX_SOCKET_BACKLOG_BYTES,
  );
  const defaultVenvMode = opts.venvMode ?? resolveExecWorkerVenvMode();
  const bwrapBinary = opts.bwrapBinary?.trim() || resolveBwrapBinary();
  if (!bwrapBinary) {
    throw new Error(
      "Cannot start openclaw-exec-worker: 'bwrap' binary is not available on this host.",
    );
  }

  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  removeStaleSocketIfSafe(socketPath);

  const activeChildren = new Set<ActiveChild>();

  const handleConnection = (socket: net.Socket) => {
    let active: ActiveChild | null = null;
    let finished = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let backlogDestroyTimer: NodeJS.Timeout | null = null;
    let outputPaused = false;
    let drainListener: (() => void) | null = null;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const cleanupTimer = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (backlogDestroyTimer) {
        clearTimeout(backlogDestroyTimer);
        backlogDestroyTimer = null;
      }
    };

    const clearDrainListener = () => {
      if (drainListener) {
        socket.off("drain", drainListener);
        drainListener = null;
      }
      outputPaused = false;
    };

    const destroyChildStreams = (entry: ActiveChild | null) => {
      if (!entry) {
        return;
      }
      try {
        entry.child.stdout.destroy();
      } catch {
        // ignore stream destroy race
      }
      try {
        entry.child.stderr.destroy();
      } catch {
        // ignore stream destroy race
      }
    };

    const sendExitAndClose = (
      code: number | null,
      signal: NodeJS.Signals | null,
      error?: string,
      sendOpts?: { flushOutput?: boolean },
    ) => {
      if (finished) {
        return;
      }
      finished = true;
      cleanupTimer();
      clearDrainListener();
      if (sendOpts?.flushOutput !== false) {
        emitDecodedOutput(socket, "stdout", stdoutDecoder.end());
        emitDecodedOutput(socket, "stderr", stderrDecoder.end());
      }
      writeFrameSafe(
        socket,
        encodeWorkerFrame({
          type: "exit",
          code,
          signal,
          ...(error ? { error } : {}),
        }),
      );
      socket.end();
    };

    const killActive = (signal?: NodeJS.Signals) => {
      if (!active) {
        return;
      }
      active.kill(signal);
    };

    const parser = createNdjsonLineParser({
      maxLineBytes: EXEC_WORKER_MAX_REQUEST_LINE_BYTES,
      onMessage: (raw) => {
        if (finished) {
          return;
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          sendExitAndClose(null, null, "Exec worker rejected malformed request frame.");
          return;
        }
        const msg = raw as Partial<ExecWorkerClientMessage>;
        if (msg.type === "ping") {
          writeFrameSafe(
            socket,
            encodeWorkerFrame({
              type: "pong",
              ok: true,
              version: EXEC_WORKER_PROTOCOL_VERSION,
              bwrapAvailable: Boolean(bwrapBinary),
              pid: process.pid,
            }),
          );
          socket.end();
          finished = true;
          return;
        }

        if (msg.type === "stdin") {
          if (
            active?.child.stdin &&
            !active.child.stdin.destroyed &&
            typeof msg.data === "string"
          ) {
            try {
              active.child.stdin.write(msg.data);
            } catch {
              // ignore stdin write race
            }
          }
          return;
        }

        if (msg.type === "stdin_end") {
          if (active?.child.stdin && !active.child.stdin.destroyed) {
            try {
              active.child.stdin.end();
            } catch {
              // ignore stdin end race
            }
          }
          return;
        }

        if (msg.type === "cancel") {
          const sig = typeof msg.signal === "string" ? msg.signal : "SIGKILL";
          if (outputPaused && active) {
            clearDrainListener();
            destroyChildStreams(active);
          }
          killActive(sig);
          return;
        }

        if (msg.type !== "exec") {
          sendExitAndClose(null, null, `Unsupported exec-worker request type: ${String(msg.type)}`);
          return;
        }

        if (active) {
          sendExitAndClose(null, null, "Duplicate exec request on the same worker connection.");
          return;
        }

        if (activeChildren.size >= maxConcurrent) {
          sendExitAndClose(
            null,
            null,
            `Exec worker concurrency limit reached (${maxConcurrent} active executions).`,
          );
          return;
        }

        const req = validateExecWorkerExecRequest(raw);
        if (!req) {
          sendExitAndClose(
            null,
            null,
            "Access denied: invalid exec-worker request or sandbox policy.",
          );
          return;
        }

        const effectiveVenvMode: ExecWorkerVenvMode =
          defaultVenvMode === "ro" || req.spec.venvMode === "ro" ? "ro" : "rw";
        const bwrapSpec: BwrapSandboxSpec = {
          bwrapBinary,
          rwRoots: req.spec.rwRoots,
          roRoots: req.spec.roRoots,
          denyWriteNames: req.spec.denyWriteNames,
          extraRoBinds: req.spec.extraRoBinds,
          workspaceBaseDir: req.spec.workspaceBaseDir,
          venvMode: effectiveVenvMode,
        };

        let bwrapArgs: string[];
        try {
          bwrapArgs = buildBwrapExecArgs({
            spec: bwrapSpec,
            workdir: req.workdir,
            shellArgv: req.shellArgv,
          });
        } catch (err) {
          sendExitAndClose(null, null, err instanceof Error ? err.message : String(err));
          return;
        }

        const childEnv = applyBwrapSandboxCacheEnv(
          buildWorkerChildEnv(process.env, req.env),
          bwrapSpec,
        );
        let child: ChildProcessWithoutNullStreams;
        try {
          child = spawn(bwrapBinary, bwrapArgs, {
            cwd: req.workdir,
            env: childEnv,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
          });
        } catch (err) {
          sendExitAndClose(
            null,
            null,
            `Failed to spawn bwrap in exec worker: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }

        const activeEntry: ActiveChild = {
          runId: req.runId,
          child,
          kill: (signal?: NodeJS.Signals) => {
            const pid = child.pid;
            if (!pid) {
              try {
                child.kill(signal ?? "SIGKILL");
              } catch {
                // already exited
              }
              return;
            }
            if (!signal || signal === "SIGKILL") {
              killProcessTree(pid, { graceMs: WORKER_CANCEL_GRACE_MS });
              return;
            }
            try {
              process.kill(-pid, signal);
            } catch {
              try {
                child.kill(signal);
              } catch {
                // already exited
              }
            }
          },
        };
        active = activeEntry;
        activeChildren.add(activeEntry);

        writeFrameSafe(
          socket,
          encodeWorkerFrame({
            type: "started",
            ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
          }),
        );

        if (child.stdin) {
          child.stdin.on("error", () => {
            // Ignore EPIPE when child exits while stdin is being flushed.
          });
          if (req.input !== undefined) {
            child.stdin.write(req.input);
            child.stdin.end();
          } else if (req.stdinMode !== "pipe-open") {
            child.stdin.end();
          }
        }

        if (req.timeoutMs && req.timeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            killActive("SIGKILL");
          }, req.timeoutMs + WORKER_TIMEOUT_GRACE_MS);
          timeoutTimer.unref?.();
        }

        const pauseChildOutput = () => {
          if (outputPaused || finished) {
            return;
          }
          clearDrainListener();
          outputPaused = true;
          child.stdout.pause();
          child.stderr.pause();
          drainListener = () => {
            drainListener = null;
            outputPaused = false;
            if (!finished && active?.child === child) {
              child.stdout.resume();
              child.stderr.resume();
            }
          };
          socket.once("drain", drainListener);
        };

        const handleOutputChunk = (stream: "stdout" | "stderr", chunk: Buffer) => {
          if (finished) {
            return;
          }
          const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
          const ok = emitDecodedOutput(socket, stream, decoder.write(chunk));
          if (socket.writableLength > maxSocketBacklogBytes) {
            logger.warn(
              `runId=${req.runId} exceeded exec-worker socket backlog (${socket.writableLength} > ${maxSocketBacklogBytes} bytes); terminating child.`,
            );
            activeChildren.delete(activeEntry);
            active = null;
            destroyChildStreams(activeEntry);
            activeEntry.kill("SIGKILL");
            sendExitAndClose(
              null,
              "SIGKILL",
              `Exec worker output backlog limit exceeded (${maxSocketBacklogBytes} bytes).`,
              { flushOutput: false },
            );
            backlogDestroyTimer = setTimeout(() => {
              if (!socket.destroyed) {
                socket.destroy();
              }
            }, BACKLOG_ABORT_DESTROY_MS);
            backlogDestroyTimer.unref?.();
            return;
          }
          if (!ok) {
            pauseChildOutput();
          }
        };

        child.stdout.on("data", (chunk: Buffer) => {
          handleOutputChunk("stdout", chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          handleOutputChunk("stderr", chunk);
        });

        child.once("error", (err) => {
          activeChildren.delete(activeEntry);
          active = null;
          sendExitAndClose(null, null, `bwrap process error: ${err.message}`);
        });

        child.once("close", (code, signal) => {
          activeChildren.delete(activeEntry);
          active = null;
          sendExitAndClose(code, signal);
        });
      },
      onError: (err) => {
        killActive("SIGKILL");
        sendExitAndClose(null, null, err.message);
      },
    });

    socket.on("data", (chunk: Buffer) => {
      parser.push(chunk);
    });

    socket.once("close", () => {
      cleanupTimer();
      clearDrainListener();
      if (!finished && active) {
        // Gateway disconnected unexpectedly — release paused streams and kill orphaned bwrap tree.
        const dying = active;
        activeChildren.delete(dying);
        active = null;
        destroyChildStreams(dying);
        dying.kill("SIGKILL");
      }
      finished = true;
    });

    socket.once("error", () => {
      cleanupTimer();
      clearDrainListener();
      if (!finished && active) {
        const dying = active;
        activeChildren.delete(dying);
        active = null;
        destroyChildStreams(dying);
        dying.kill("SIGKILL");
      }
      finished = true;
    });
  };

  const server = net.createServer(handleConnection);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      try {
        fs.chmodSync(socketPath, socketMode);
      } catch (err) {
        server.close(() => {
          reject(err instanceof Error ? err : new Error(String(err)));
        });
        return;
      }
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });

  logger.info(
    `listening on ${socketPath} (mode=0${socketMode.toString(8)}, bwrap=${bwrapBinary}, venvMode=${defaultVenvMode}, maxConcurrent=${maxConcurrent})`,
  );

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    for (const entry of activeChildren) {
      entry.kill("SIGKILL");
    }
    activeChildren.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    try {
      removeStaleSocketIfSafe(socketPath);
    } catch (err) {
      logger.warn(`failed to remove socket ${socketPath}: ${String(err)}`);
    }
  };

  return {
    socketPath,
    close,
    activeCount: () => activeChildren.size,
  };
}
