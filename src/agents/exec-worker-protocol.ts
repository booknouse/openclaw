import path from "node:path";

export const DEFAULT_EXEC_WORKER_SOCKET_PATH = "/run/openclaw-exec-worker/worker.sock";
export const EXEC_WORKER_PROTOCOL_VERSION = 1;
export const EXEC_WORKER_MAX_REQUEST_LINE_BYTES = 2 * 1024 * 1024;
export const EXEC_WORKER_MAX_RESPONSE_LINE_BYTES = 4 * 1024 * 1024;
export const EXEC_WORKER_DEFAULT_MAX_CONCURRENT = 32;
export const EXEC_WORKER_STDOUT_CHUNK_BYTES = 16 * 1024;

export const ALLOWED_INHERITED_WORKER_ENV_KEYS = new Set([
  "PATH",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "TMPDIR",
  "TEMP",
  "TMP",
  "OPENCLAW_SHELL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "NODE_EXTRA_CA_CERTS",
  "PIP_INDEX_URL",
  "PIP_EXTRA_INDEX_URL",
  "PIP_TRUSTED_HOST",
  "PIP_NO_CACHE_DIR",
  "UV_INDEX_URL",
  "PYTHONUTF8",
  "PYTHONIOENCODING",
  "PYTHONUNBUFFERED",
  "PYTHONDONTWRITEBYTECODE",
  "MPLBACKEND",
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
]);

export const ALLOWED_WORKER_LOCAL_IDENTITY_ENV_KEYS = new Set(["HOME", "USER", "LOGNAME", "SHELL"]);

export function isSensitiveWorkerEnvKey(upperKey: string): boolean {
  if (upperKey === "OPENCLAW_SHELL") {
    return false;
  }
  if (upperKey.startsWith("OPENCLAW_") || upperKey.startsWith("CLAWDBOT_")) {
    return true;
  }
  return (
    upperKey.includes("TOKEN") ||
    upperKey.includes("SECRET") ||
    upperKey.includes("PASSWORD") ||
    upperKey.includes("PASSWD") ||
    upperKey.includes("API_KEY") ||
    upperKey.includes("APIKEY") ||
    upperKey.includes("CREDENTIAL") ||
    upperKey.includes("PRIVATE_KEY")
  );
}

export type ExecWorkerVenvMode = "rw" | "ro";

export type ExecWorkerSandboxSpec = {
  rwRoots: string[];
  roRoots: string[];
  denyWriteNames: string[];
  extraRoBinds: string[];
  workspaceBaseDir?: string;
  venvMode?: ExecWorkerVenvMode;
};

export type ExecWorkerPingRequest = {
  type: "ping";
};

export type ExecWorkerExecRequest = {
  type: "exec";
  version?: number;
  runId: string;
  shellArgv: string[];
  workdir: string;
  env: Record<string, string>;
  spec: ExecWorkerSandboxSpec;
  stdinMode?: "pipe-open" | "pipe-closed";
  input?: string;
  timeoutMs?: number;
};

export type ExecWorkerStdinRequest = {
  type: "stdin";
  data: string;
};

export type ExecWorkerStdinEndRequest = {
  type: "stdin_end";
};

export type ExecWorkerCancelRequest = {
  type: "cancel";
  signal?: NodeJS.Signals;
};

export type ExecWorkerClientMessage =
  | ExecWorkerPingRequest
  | ExecWorkerExecRequest
  | ExecWorkerStdinRequest
  | ExecWorkerStdinEndRequest
  | ExecWorkerCancelRequest;

export type ExecWorkerPongResponse = {
  type: "pong";
  ok: true;
  version: number;
  bwrapAvailable: boolean;
  pid: number;
  activeCount?: number;
  pidNamespaceIsolated?: boolean;
  pidsCurrent?: number;
  pidsMax?: number | null;
  pidsOverloaded?: boolean;
};

export type ExecWorkerStartedResponse = {
  type: "started";
  pid?: number;
};

export type ExecWorkerOutputResponse = {
  type: "stdout" | "stderr";
  data: string;
};

export type ExecWorkerExitResponse = {
  type: "exit";
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
};

export type ExecWorkerServerMessage =
  | ExecWorkerPongResponse
  | ExecWorkerStartedResponse
  | ExecWorkerOutputResponse
  | ExecWorkerExitResponse;

export function resolveExecWorkerSocketPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.OPENCLAW_EXEC_WORKER_SOCKET?.trim();
  if (!raw) {
    return null;
  }
  return path.resolve(raw);
}

export function resolveExecWorkerVenvMode(
  env: NodeJS.ProcessEnv = process.env,
): ExecWorkerVenvMode {
  const raw = env.OPENCLAW_EXEC_WORKER_VENV_MODE?.trim().toLowerCase();
  return raw === "ro" ? "ro" : "rw";
}

function hasControlChars(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function isSafeAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed) || hasControlChars(trimmed)) {
    return false;
  }
  const segments = trimmed.split(/[\\/]+/);
  return !segments.includes("..");
}

function normalizeAbsolutePathList(raw: unknown, maxItems = 64): string[] | null {
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return null;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (!isSafeAbsolutePath(item)) {
      return null;
    }
    const normalized = path.resolve(item.trim());
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function normalizeBasenameList(raw: unknown, maxItems = 64): string[] | null {
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return null;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return null;
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || hasControlChars(trimmed)) {
      return null;
    }
    if (!out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

export function validateExecWorkerSandboxSpec(raw: unknown): ExecWorkerSandboxSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const rwRoots = normalizeAbsolutePathList(obj.rwRoots);
  const roRoots = normalizeAbsolutePathList(obj.roRoots);
  const denyWriteNames = normalizeBasenameList(obj.denyWriteNames);
  const extraRoBinds = normalizeAbsolutePathList(obj.extraRoBinds);
  if (!rwRoots || !roRoots || !denyWriteNames || !extraRoBinds) {
    return null;
  }
  if (rwRoots.length === 0 && roRoots.length === 0) {
    return null;
  }

  let workspaceBaseDir: string | undefined;
  if (obj.workspaceBaseDir !== undefined) {
    if (!isSafeAbsolutePath(obj.workspaceBaseDir)) {
      return null;
    }
    workspaceBaseDir = path.resolve(obj.workspaceBaseDir.trim());
  }

  let venvMode: ExecWorkerVenvMode | undefined;
  if (obj.venvMode !== undefined) {
    if (obj.venvMode !== "rw" && obj.venvMode !== "ro") {
      return null;
    }
    venvMode = obj.venvMode;
  }

  return {
    rwRoots,
    roRoots,
    denyWriteNames,
    extraRoBinds,
    ...(workspaceBaseDir ? { workspaceBaseDir } : {}),
    ...(venvMode ? { venvMode } : {}),
  };
}

export function validateExecWorkerExecRequest(raw: unknown): ExecWorkerExecRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type !== "exec") {
    return null;
  }
  if (obj.version !== undefined && obj.version !== EXEC_WORKER_PROTOCOL_VERSION) {
    return null;
  }
  if (
    typeof obj.runId !== "string" ||
    !obj.runId.trim() ||
    obj.runId.length > 256 ||
    hasControlChars(obj.runId)
  ) {
    return null;
  }
  if (!Array.isArray(obj.shellArgv) || obj.shellArgv.length === 0 || obj.shellArgv.length > 64) {
    return null;
  }
  const shellArgv: string[] = [];
  for (const arg of obj.shellArgv) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      return null;
    }
    shellArgv.push(arg);
  }
  if (!shellArgv[0]?.trim()) {
    return null;
  }
  if (!isSafeAbsolutePath(obj.workdir)) {
    return null;
  }
  if (!obj.env || typeof obj.env !== "object" || Array.isArray(obj.env)) {
    return null;
  }
  const env: Record<string, string> = {};
  const entries = Object.entries(obj.env as Record<string, unknown>);
  if (entries.length > 256) {
    return null;
  }
  for (const [key, value] of entries) {
    if (!key || key.includes("=") || hasControlChars(key)) {
      return null;
    }
    if (typeof value !== "string" || value.includes("\0")) {
      return null;
    }
    env[key] = value;
  }

  const spec = validateExecWorkerSandboxSpec(obj.spec);
  if (!spec) {
    return null;
  }

  let stdinMode: "pipe-open" | "pipe-closed" = "pipe-closed";
  if (obj.stdinMode !== undefined) {
    if (obj.stdinMode !== "pipe-open" && obj.stdinMode !== "pipe-closed") {
      return null;
    }
    stdinMode = obj.stdinMode;
  }

  let input: string | undefined;
  if (obj.input !== undefined) {
    if (typeof obj.input !== "string") {
      return null;
    }
    input = obj.input;
  }

  let timeoutMs: number | undefined;
  if (obj.timeoutMs !== undefined) {
    if (
      typeof obj.timeoutMs !== "number" ||
      !Number.isFinite(obj.timeoutMs) ||
      obj.timeoutMs <= 0
    ) {
      return null;
    }
    timeoutMs = Math.floor(obj.timeoutMs);
  }

  return {
    type: "exec",
    version: EXEC_WORKER_PROTOCOL_VERSION,
    runId: obj.runId.trim(),
    shellArgv,
    workdir: path.resolve(obj.workdir.trim()),
    env,
    spec,
    stdinMode,
    ...(input !== undefined ? { input } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function encodeWorkerFrame(
  message: ExecWorkerClientMessage | ExecWorkerServerMessage,
): string {
  return `${JSON.stringify(message)}\n`;
}

export function createNdjsonLineParser(params: {
  maxLineBytes: number;
  onMessage: (raw: unknown) => void;
  onError: (err: Error) => void;
}): { push: (chunk: Buffer) => void; flush: () => void } {
  let buffered: Buffer = Buffer.alloc(0);
  let failed = false;

  const fail = (err: Error) => {
    if (failed) {
      return;
    }
    failed = true;
    buffered = Buffer.alloc(0);
    params.onError(err);
  };

  const parseLine = (lineBuf: Buffer) => {
    const trimmed = lineBuf.toString("utf8").trim();
    if (!trimmed) {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      params.onMessage(parsed);
    } catch (err) {
      fail(new Error(`Invalid exec-worker JSON frame: ${String(err)}`));
    }
  };

  return {
    push(chunk: Buffer) {
      if (failed || chunk.length === 0) {
        return;
      }
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      while (!failed) {
        const newlineIdx = buffered.indexOf(0x0a);
        if (newlineIdx === -1) {
          if (buffered.length > params.maxLineBytes) {
            fail(
              new Error(`Exec-worker frame exceeded maximum size (${params.maxLineBytes} bytes).`),
            );
          }
          return;
        }
        if (newlineIdx > params.maxLineBytes) {
          fail(
            new Error(`Exec-worker frame exceeded maximum size (${params.maxLineBytes} bytes).`),
          );
          return;
        }
        const lineBuf = buffered.subarray(0, newlineIdx);
        buffered = buffered.subarray(newlineIdx + 1);
        parseLine(lineBuf);
      }
    },
    flush() {
      if (failed || buffered.length === 0) {
        return;
      }
      if (buffered.length > params.maxLineBytes) {
        fail(new Error(`Exec-worker frame exceeded maximum size (${params.maxLineBytes} bytes).`));
        return;
      }
      const tail = buffered;
      buffered = Buffer.alloc(0);
      parseLine(tail);
    },
  };
}
