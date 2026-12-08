import net from "node:net";
import { isDangerousHostEnvVarName } from "../infra/host-env-security.js";
import { resolveBwrapBinary } from "./bwrap-sandbox.js";
import {
  ALLOWED_INHERITED_WORKER_ENV_KEYS,
  EXEC_WORKER_MAX_RESPONSE_LINE_BYTES,
  createNdjsonLineParser,
  encodeWorkerFrame,
  isSensitiveWorkerEnvKey,
  resolveExecWorkerSocketPath,
  type ExecWorkerServerMessage,
} from "./exec-worker-protocol.js";

export {
  createExecWorkerAdapter,
  type ExecWorkerAdapter,
} from "../process/supervisor/adapters/exec-worker.js";

const WORKER_PROBE_TIMEOUT_MS = 1500;
const WORKER_HEALTHY_CACHE_TTL_MS = 5000;
const WORKER_UNHEALTHY_CACHE_TTL_MS = 1000;

type ProbeCacheEntry = {
  socketPath: string;
  available: boolean;
  expiresAt: number;
};

let probeCache: ProbeCacheEntry | null = null;

export function resetExecWorkerProbeCacheForTest(): void {
  probeCache = null;
}

/**
 * Build a minimal, credential-free environment map for the remote exec worker.
 *
 * Inherited Gateway env vars are strictly allowlisted so Gateway tokens, model keys,
 * database passwords, and OPENCLAW_STATE_DIR never cross the UDS boundary.
 * Explicit caller-provided env overrides (already validated by validateHostEnv) are
 * merged on top, while still blocking dangerous or OpenClaw control vars.
 */
export function sanitizeExecWorkerEnv(params: {
  inheritedEnv?: Record<string, string>;
  explicitEnv?: Record<string, string>;
}): Record<string, string> {
  const out: Record<string, string> = {};

  if (params.inheritedEnv) {
    for (const [key, value] of Object.entries(params.inheritedEnv)) {
      if (typeof value !== "string") {
        continue;
      }
      const upper = key.toUpperCase();
      if (isDangerousHostEnvVarName(upper) || isSensitiveWorkerEnvKey(upper)) {
        continue;
      }
      if (ALLOWED_INHERITED_WORKER_ENV_KEYS.has(upper) || upper.startsWith("LC_")) {
        out[key] = value;
      }
    }
  }

  if (params.explicitEnv) {
    for (const [key, value] of Object.entries(params.explicitEnv)) {
      if (typeof value !== "string") {
        continue;
      }
      const upper = key.toUpperCase();
      if (
        upper === "PATH" ||
        isDangerousHostEnvVarName(upper) ||
        (upper.startsWith("OPENCLAW_") && upper !== "OPENCLAW_SHELL") ||
        upper.startsWith("CLAWDBOT_")
      ) {
        continue;
      }
      out[key] = value;
    }
  }

  out.OPENCLAW_SHELL = "exec";
  return out;
}

export async function probeExecWorkerAvailability(
  socketPath: string,
  opts?: { timeoutMs?: number; skipCache?: boolean },
): Promise<boolean> {
  const now = Date.now();
  if (
    !opts?.skipCache &&
    probeCache &&
    probeCache.socketPath === socketPath &&
    now < probeCache.expiresAt
  ) {
    return probeCache.available;
  }

  const timeoutMs = opts?.timeoutMs ?? WORKER_PROBE_TIMEOUT_MS;
  const available = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };

    const socket = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    const parser = createNdjsonLineParser({
      maxLineBytes: EXEC_WORKER_MAX_RESPONSE_LINE_BYTES,
      onMessage: (raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          finish(false);
          return;
        }
        const msg = raw as Partial<ExecWorkerServerMessage>;
        if (msg.type === "pong") {
          finish(msg.ok === true && msg.bwrapAvailable === true);
        }
      },
      onError: () => {
        finish(false);
      },
    });

    socket.once("connect", () => {
      socket.write(encodeWorkerFrame({ type: "ping" }));
    });
    socket.on("data", (chunk: Buffer) => {
      parser.push(chunk);
    });
    socket.once("error", () => {
      finish(false);
    });
    socket.once("close", () => {
      finish(false);
    });
  });

  probeCache = {
    socketPath,
    available,
    expiresAt:
      Date.now() + (available ? WORKER_HEALTHY_CACHE_TTL_MS : WORKER_UNHEALTHY_CACHE_TTL_MS),
  };
  return available;
}

/**
 * Determine whether bwrap sandbox execution is available for non-admin sessions.
 * When OPENCLAW_EXEC_WORKER_SOCKET is configured, availability reflects the remote
 * exec worker's health (never Gateway's local bwrap binary).
 */
export async function resolveBwrapRuntimeAvailable(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const workerSocket = resolveExecWorkerSocketPath(env);
  if (workerSocket) {
    return await probeExecWorkerAvailability(workerSocket);
  }
  return resolveBwrapBinary() !== null;
}
