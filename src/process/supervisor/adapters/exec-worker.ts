import net from "node:net";
import {
  EXEC_WORKER_MAX_RESPONSE_LINE_BYTES,
  EXEC_WORKER_PROTOCOL_VERSION,
  createNdjsonLineParser,
  encodeWorkerFrame,
  type ExecWorkerSandboxSpec,
  type ExecWorkerServerMessage,
} from "../../../agents/exec-worker-protocol.js";
import type { ManagedRunStdin, SpawnProcessAdapter } from "../types.js";

const WORKER_CONNECT_TIMEOUT_MS = 5000;

export type ExecWorkerAdapter = SpawnProcessAdapter<NodeJS.Signals | null>;

export async function createExecWorkerAdapter(params: {
  socketPath: string;
  runId: string;
  shellArgv: string[];
  workdir: string;
  env: Record<string, string>;
  spec: ExecWorkerSandboxSpec;
  stdinMode?: "pipe-open" | "pipe-closed";
  input?: string;
  timeoutMs?: number;
  connectTimeoutMs?: number;
}): Promise<ExecWorkerAdapter> {
  const socket = net.createConnection({ path: params.socketPath });
  const stdoutListeners: Array<(chunk: string) => void> = [];
  const stderrListeners: Array<(chunk: string) => void> = [];
  const bufferedStdout: string[] = [];
  const bufferedStderr: string[] = [];

  let started = false;
  let exited = false;
  let workerPid: number | undefined;
  let stdinClosed = params.stdinMode !== "pipe-open";

  let resolveStarted!: () => void;
  let rejectStarted!: (err: Error) => void;
  const startedPromise = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });

  let resolveWait!: (result: { code: number | null; signal: NodeJS.Signals | null }) => void;
  let rejectWait!: (err: Error) => void;
  const waitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
    },
  );
  // Prevent unhandled rejections if start fails before supervisor calls wait().
  waitPromise.catch(() => {});

  const emitStdout = (chunk: string) => {
    if (stdoutListeners.length === 0) {
      bufferedStdout.push(chunk);
      return;
    }
    for (const listener of stdoutListeners) {
      listener(chunk);
    }
  };

  const emitStderr = (chunk: string) => {
    if (stderrListeners.length === 0) {
      bufferedStderr.push(chunk);
      return;
    }
    for (const listener of stderrListeners) {
      listener(chunk);
    }
  };

  const failAll = (err: Error) => {
    if (!started) {
      started = true;
      rejectStarted(err);
    }
    if (!exited) {
      exited = true;
      stdinClosed = true;
      rejectWait(err);
    }
    socket.destroy();
  };

  const finishExit = (code: number | null, signal: NodeJS.Signals | null, errorMsg?: string) => {
    if (errorMsg && !started) {
      failAll(new Error(errorMsg));
      return;
    }
    if (!started) {
      started = true;
      resolveStarted();
    }
    if (!exited) {
      exited = true;
      stdinClosed = true;
      if (errorMsg) {
        rejectWait(new Error(errorMsg));
      } else {
        resolveWait({ code, signal });
      }
    }
    socket.end();
  };

  const connectTimeoutMs = params.connectTimeoutMs ?? WORKER_CONNECT_TIMEOUT_MS;
  const connectTimer = setTimeout(() => {
    failAll(
      new Error(
        `Exec worker did not acknowledge startup within ${connectTimeoutMs}ms (${params.socketPath}).`,
      ),
    );
  }, connectTimeoutMs);
  connectTimer.unref?.();

  const clearConnectTimer = () => {
    clearTimeout(connectTimer);
  };

  const parser = createNdjsonLineParser({
    maxLineBytes: EXEC_WORKER_MAX_RESPONSE_LINE_BYTES,
    onMessage: (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        failAll(new Error("Exec worker returned malformed message."));
        return;
      }
      const msg = raw as Partial<ExecWorkerServerMessage>;
      switch (msg.type) {
        case "started": {
          clearConnectTimer();
          if (typeof msg.pid === "number" && Number.isFinite(msg.pid) && msg.pid > 0) {
            workerPid = msg.pid;
          }
          if (!started) {
            started = true;
            resolveStarted();
          }
          break;
        }
        case "stdout": {
          if (typeof msg.data === "string" && msg.data.length > 0) {
            emitStdout(msg.data);
          }
          break;
        }
        case "stderr": {
          if (typeof msg.data === "string" && msg.data.length > 0) {
            emitStderr(msg.data);
          }
          break;
        }
        case "exit": {
          clearConnectTimer();
          const code = typeof msg.code === "number" ? msg.code : null;
          const signal = typeof msg.signal === "string" ? msg.signal : null;
          const errorMsg =
            typeof msg.error === "string" && msg.error.trim() ? msg.error : undefined;
          finishExit(code, signal, errorMsg);
          break;
        }
        default:
          break;
      }
    },
    onError: (err) => {
      clearConnectTimer();
      failAll(err);
    },
  });

  socket.once("connect", () => {
    try {
      socket.write(
        encodeWorkerFrame({
          type: "exec",
          version: EXEC_WORKER_PROTOCOL_VERSION,
          runId: params.runId,
          shellArgv: params.shellArgv,
          workdir: params.workdir,
          env: params.env,
          spec: params.spec,
          stdinMode: params.stdinMode ?? "pipe-closed",
          ...(params.input !== undefined ? { input: params.input } : {}),
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        }),
      );
    } catch (err) {
      clearConnectTimer();
      failAll(new Error(`Failed to send request to exec worker: ${String(err)}`));
    }
  });

  socket.on("data", (chunk: Buffer) => {
    parser.push(chunk);
  });

  socket.once("error", (err) => {
    clearConnectTimer();
    failAll(new Error(`Exec worker socket error (${params.socketPath}): ${err.message}`));
  });

  socket.once("close", () => {
    clearConnectTimer();
    parser.flush();
    if (!exited) {
      failAll(
        new Error(`Exec worker connection closed before command completed (${params.socketPath}).`),
      );
    }
  });

  await startedPromise;

  const stdin: ManagedRunStdin | undefined =
    params.stdinMode === "pipe-open"
      ? {
          get destroyed() {
            return stdinClosed || socket.destroyed;
          },
          write: (data: string, cb?: (err?: Error | null) => void) => {
            if (stdinClosed || socket.destroyed || exited) {
              cb?.(new Error("Exec worker stdin is closed."));
              return;
            }
            try {
              socket.write(encodeWorkerFrame({ type: "stdin", data }), (err) => {
                cb?.(err ?? null);
              });
            } catch (err) {
              cb?.(err as Error);
            }
          },
          end: () => {
            if (stdinClosed || socket.destroyed || exited) {
              return;
            }
            stdinClosed = true;
            try {
              socket.write(encodeWorkerFrame({ type: "stdin_end" }));
            } catch {
              // ignore close errors
            }
          },
          destroy: () => {
            if (stdinClosed || socket.destroyed || exited) {
              return;
            }
            stdinClosed = true;
            try {
              socket.write(encodeWorkerFrame({ type: "stdin_end" }));
            } catch {
              // ignore destroy errors
            }
          },
        }
      : undefined;

  return {
    pid: workerPid,
    stdin,
    onStdout: (listener) => {
      stdoutListeners.push(listener);
      if (bufferedStdout.length > 0) {
        for (const chunk of bufferedStdout.splice(0)) {
          listener(chunk);
        }
      }
    },
    onStderr: (listener) => {
      stderrListeners.push(listener);
      if (bufferedStderr.length > 0) {
        for (const chunk of bufferedStderr.splice(0)) {
          listener(chunk);
        }
      }
    },
    wait: async () => await waitPromise,
    kill: (signal?: NodeJS.Signals) => {
      if (exited || socket.destroyed) {
        return;
      }
      try {
        socket.write(
          encodeWorkerFrame({
            type: "cancel",
            ...(signal ? { signal } : {}),
          }),
        );
      } catch {
        // ignore cancel write errors if already closing
      }
    },
    dispose: () => {
      clearConnectTimer();
      stdoutListeners.length = 0;
      stderrListeners.length = 0;
      bufferedStdout.length = 0;
      bufferedStderr.length = 0;
      if (!socket.destroyed) {
        socket.destroy();
      }
    },
  };
}
