import type { Command } from "commander";
import {
  DEFAULT_EXEC_WORKER_SOCKET_PATH,
  EXEC_WORKER_DEFAULT_MAX_CONCURRENT,
  resolveExecWorkerSocketPath,
  resolveExecWorkerVenvMode,
  type ExecWorkerVenvMode,
} from "../agents/exec-worker-protocol.js";
import { startExecWorkerServer } from "../agents/exec-worker-server.js";

function parsePositiveIntOption(raw: string | undefined, fallback: number, name: string): number {
  if (!raw?.trim()) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return parsed;
}

function parseVenvModeOption(raw: string | undefined): ExecWorkerVenvMode {
  if (!raw?.trim()) {
    return resolveExecWorkerVenvMode();
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized !== "rw" && normalized !== "ro") {
    throw new Error(`Invalid --venv-mode '${raw}' (expected 'rw' or 'ro')`);
  }
  return normalized;
}

export async function runExecWorkerDaemon(opts: {
  socket?: string;
  maxConcurrent?: string;
  venvMode?: string;
}): Promise<void> {
  process.title = "openclaw-exec-worker";
  const socketPath =
    opts.socket?.trim() || resolveExecWorkerSocketPath() || DEFAULT_EXEC_WORKER_SOCKET_PATH;
  const maxConcurrent = parsePositiveIntOption(
    opts.maxConcurrent,
    EXEC_WORKER_DEFAULT_MAX_CONCURRENT,
    "--max-concurrent",
  );
  const venvMode = parseVenvModeOption(opts.venvMode);

  const handle = await startExecWorkerServer({
    socketPath,
    maxConcurrent,
    venvMode,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stderr.write(`[exec-worker] received ${signal}, shutting down...\n`);
    await handle.close();
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await new Promise<void>(() => {
    // Keep daemon alive until SIGINT/SIGTERM.
  });
}

function printExecWorkerHelp(): void {
  const defaultSocket = resolveExecWorkerSocketPath() ?? DEFAULT_EXEC_WORKER_SOCKET_PATH;
  process.stdout.write(
    [
      "Usage: openclaw exec-worker [options]",
      "",
      "Run the credential-free bwrap exec worker daemon over a Unix domain socket",
      "",
      "Options:",
      `  --socket <path>       Unix domain socket path to bind (default: "${defaultSocket}")`,
      `  --max-concurrent <n>  Maximum concurrent sandboxed exec processes (default: "${EXEC_WORKER_DEFAULT_MAX_CONCURRENT}")`,
      "  --venv-mode <mode>    Shared .venv bind mode inside bwrap (rw|ro)",
      "  -h, --help            Display help for command",
      "",
    ].join("\n"),
  );
}

/**
 * Zero-config fast-path runner invoked directly from src/entry.ts.
 * Avoids loading openclaw.json, .env, plugins, or the full Gateway CLI inside
 * the credential-free exec-worker container.
 */
export async function runExecWorkerFromArgv(argv: string[]): Promise<void> {
  const cmdIndex = argv.indexOf("exec-worker");
  const args = cmdIndex >= 0 ? argv.slice(cmdIndex + 1) : argv.slice(2);
  let socket: string | undefined;
  let maxConcurrent: string | undefined;
  let venvMode: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      printExecWorkerHelp();
      return;
    }
    if (token === "--socket") {
      socket = args[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--socket=")) {
      socket = token.slice("--socket=".length);
      continue;
    }
    if (token === "--max-concurrent") {
      maxConcurrent = args[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--max-concurrent=")) {
      maxConcurrent = token.slice("--max-concurrent=".length);
      continue;
    }
    if (token === "--venv-mode") {
      venvMode = args[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--venv-mode=")) {
      venvMode = token.slice("--venv-mode=".length);
      continue;
    }
    throw new Error(`Unknown exec-worker option: ${token}`);
  }

  await runExecWorkerDaemon({ socket, maxConcurrent, venvMode });
}

export function registerExecWorkerCli(program: Command) {
  program
    .command("exec-worker")
    .description("Run the credential-free bwrap exec worker daemon over a Unix domain socket")
    .option(
      "--socket <path>",
      "Unix domain socket path to bind",
      resolveExecWorkerSocketPath() ?? DEFAULT_EXEC_WORKER_SOCKET_PATH,
    )
    .option(
      "--max-concurrent <n>",
      "Maximum concurrent sandboxed exec processes",
      String(EXEC_WORKER_DEFAULT_MAX_CONCURRENT),
    )
    .option("--venv-mode <mode>", "Shared .venv bind mode inside bwrap (rw|ro)")
    .action(async (opts: { socket?: string; maxConcurrent?: string; venvMode?: string }) => {
      await runExecWorkerDaemon(opts);
    });
}
