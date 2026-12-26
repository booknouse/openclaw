import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isDangerousHostEnvVarName } from "../infra/host-env-security.js";
import { killProcessTree } from "../process/kill-tree.js";
import {
  applyBwrapSandboxCacheEnv,
  buildBwrapExecArgs,
  resolveBwrapBinary,
  resolveBwrapPidNamespaceSupport,
  sanitizeTrustedNodePath,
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
const DEFAULT_MIN_FREE_PIDS = 32;
const BWRAP_INFO_FD = 3;
const BWRAP_INFO_MAX_BYTES = 16 * 1024;
const MAX_SURVIVOR_SWEEP_PASSES = 3;

export type CgroupPidsUsage = {
  current: number;
  max: number | null;
};

export type ExecWorkerServerOptions = {
  socketPath?: string;
  socketMode?: number;
  maxConcurrent?: number;
  maxSocketBacklogBytes?: number;
  minFreePids?: number;
  readCgroupPids?: () => CgroupPidsUsage | null;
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

type SandboxTracking = {
  bwrapPid?: number;
  childPid?: number;
  mntNs?: string;
  userNs?: string;
};

type ActiveChild = {
  runId: string;
  child: ChildProcess;
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  infoStream: Readable | null;
  sandbox: SandboxTracking;
  kill: (signal?: NodeJS.Signals) => void;
  sweepSurvivors: () => number;
  clearTimers: () => void;
};

function readSelfNamespaceLink(nsName: "mnt" | "user"): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    return fs.readlinkSync(`/proc/self/ns/${nsName}`);
  } catch {
    return undefined;
  }
}

function readProcessNamespaceLink(pid: number, nsName: "mnt" | "user"): string | undefined {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    return fs.readlinkSync(`/proc/${pid}/ns/${nsName}`);
  } catch {
    return undefined;
  }
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readCgroupPidsFromDir(cgDir: string): CgroupPidsUsage | null {
  try {
    const currentRaw = fs.readFileSync(path.join(cgDir, "pids.current"), "utf8");
    const maxRaw = fs.readFileSync(path.join(cgDir, "pids.max"), "utf8").trim();
    const current = parseNonNegativeInt(currentRaw);
    if (current === null) {
      return null;
    }
    if (maxRaw === "max") {
      return { current, max: null };
    }
    const max = parseNonNegativeInt(maxRaw);
    if (max === null) {
      return null;
    }
    return { current, max };
  } catch {
    return null;
  }
}

export function readWorkerCgroupPidsUsage(): CgroupPidsUsage | null {
  if (process.platform !== "linux") {
    return null;
  }
  try {
    const cgroupText = fs.readFileSync("/proc/self/cgroup", "utf8");
    for (const line of cgroupText.split("\n")) {
      if (line.startsWith("0::")) {
        const rel = line.slice(3).trim();
        if (rel && rel !== "/") {
          const nested = readCgroupPidsFromDir(
            path.join("/sys/fs/cgroup", rel.replace(/^\/+/, "")),
          );
          if (nested) {
            return nested;
          }
        }
        break;
      }
    }
  } catch {
    // Fall through to root cgroup path (private cgroup namespace inside containers).
  }
  return readCgroupPidsFromDir("/sys/fs/cgroup");
}

function resolveEffectiveMinFreePids(maxPids: number, configuredMinFreePids: number): number {
  if (configuredMinFreePids <= 0) {
    return 0;
  }
  return Math.min(configuredMinFreePids, Math.max(4, Math.floor(maxPids * 0.1)));
}

function isPidCapacityOverloaded(
  usage: CgroupPidsUsage | null,
  configuredMinFreePids: number,
): {
  overloaded: boolean;
  effectiveMinFree: number;
} {
  if (!usage || usage.max === null || usage.max <= 0 || configuredMinFreePids <= 0) {
    return { overloaded: false, effectiveMinFree: 0 };
  }
  const effectiveMinFree = resolveEffectiveMinFreePids(usage.max, configuredMinFreePids);
  return {
    overloaded: usage.max - usage.current < effectiveMinFree,
    effectiveMinFree,
  };
}

type ProcStatRelation = {
  pid: number;
  state: string;
  ppid: number;
  pgrp: number;
  sid: number;
};

function parseProcStatRelation(pid: number, statContent: string): ProcStatRelation | null {
  const closeParenIdx = statContent.lastIndexOf(")");
  if (closeParenIdx === -1) {
    return null;
  }
  const fields = statContent
    .slice(closeParenIdx + 1)
    .trim()
    .split(/\s+/);
  if (fields.length < 4) {
    return null;
  }
  const state = fields[0] ?? "";
  const ppid = Number.parseInt(fields[1] ?? "", 10);
  const pgrp = Number.parseInt(fields[2] ?? "", 10);
  const sid = Number.parseInt(fields[3] ?? "", 10);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !Number.isInteger(sid)) {
    return null;
  }
  return { pid, state, ppid, pgrp, sid };
}

/**
 * Find all live processes belonging to a specific sandbox execution:
 *  - matching the sandbox's unique mount namespace (`--info-fd` `mnt-namespace`),
 *  - matching the sandbox's unique user namespace (if captured),
 *  - sharing the bwrap process group or session ID, or
 *  - descending from `bwrapPid` / `childPid` via `/proc/<pid>/stat` parent links.
 *
 * This catches escaped grandchildren (e.g. Chromium/kaleido calling `setsid()` or
 * outliving the main shell) even inside containers where masked `/proc` prevents
 * `bwrap --unshare-pid`.
 */
function findSandboxProcessPids(params: {
  sandbox: SandboxTracking;
  workerOwnMntNs?: string;
  workerOwnUserNs?: string;
  includeRootPid?: boolean;
  siblingSandboxes?: readonly SandboxTracking[];
}): number[] {
  if (process.platform !== "linux") {
    return [];
  }
  const { sandbox, workerOwnMntNs, workerOwnUserNs, includeRootPid, siblingSandboxes } = params;
  const bwrapPid = sandbox.bwrapPid;
  const childPid = sandbox.childPid;

  const excludedMntNs = new Set<string>();
  const excludedUserNs = new Set<string>();
  const siblingRoots = new Set<number>();
  if (siblingSandboxes) {
    for (const sib of siblingSandboxes) {
      if (sib.mntNs) {
        excludedMntNs.add(sib.mntNs);
      }
      if (sib.userNs) {
        excludedUserNs.add(sib.userNs);
      }
      if (sib.bwrapPid && sib.bwrapPid > 1) {
        siblingRoots.add(sib.bwrapPid);
      }
      if (sib.childPid && sib.childPid > 1) {
        siblingRoots.add(sib.childPid);
      }
    }
  }

  const targetMntNs =
    sandbox.mntNs && sandbox.mntNs !== workerOwnMntNs && !excludedMntNs.has(sandbox.mntNs)
      ? sandbox.mntNs
      : undefined;
  const targetUserNs =
    sandbox.userNs && sandbox.userNs !== workerOwnUserNs && !excludedUserNs.has(sandbox.userNs)
      ? sandbox.userNs
      : undefined;

  if (!targetMntNs && !targetUserNs && !bwrapPid && !childPid) {
    return [];
  }

  let procEntries: string[];
  try {
    procEntries = fs.readdirSync("/proc");
  } catch {
    return [];
  }

  const matched = new Set<number>();
  const relations = new Map<number, ProcStatRelation>();
  const childrenByPpid = new Map<number, number[]>();

  for (const name of procEntries) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number.parseInt(name, 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      continue;
    }

    let rel: ProcStatRelation | null = null;
    try {
      const statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      rel = parseProcStatRelation(pid, statText);
    } catch {
      continue;
    }
    if (!rel || rel.state === "Z") {
      continue;
    }
    relations.set(pid, rel);
    const siblings = childrenByPpid.get(rel.ppid);
    if (siblings) {
      siblings.push(pid);
    } else {
      childrenByPpid.set(rel.ppid, [pid]);
    }
  }

  // Exclude all processes belonging to other active concurrent sandboxes
  // (defends against rapid kernel mount/user namespace inode reuse).
  const excludedPids = new Set<number>([1, process.pid]);
  if (siblingRoots.size > 0) {
    const sibQueue: number[] = [];
    for (const [pid, rel] of relations) {
      if (siblingRoots.has(pid) || siblingRoots.has(rel.pgrp) || siblingRoots.has(rel.sid)) {
        if (!excludedPids.has(pid)) {
          excludedPids.add(pid);
          sibQueue.push(pid);
        }
      }
    }
    while (sibQueue.length > 0) {
      const parent = sibQueue.shift()!;
      const kids = childrenByPpid.get(parent);
      if (!kids) {
        continue;
      }
      for (const kid of kids) {
        if (!excludedPids.has(kid)) {
          excludedPids.add(kid);
          sibQueue.push(kid);
        }
      }
    }
  }

  for (const [pid, rel] of relations) {
    if (excludedPids.has(pid)) {
      continue;
    }

    if (bwrapPid && (rel.pgrp === bwrapPid || rel.sid === bwrapPid)) {
      if (includeRootPid || pid !== bwrapPid) {
        matched.add(pid);
      }
      continue;
    }

    if (targetMntNs) {
      const mntNs = readProcessNamespaceLink(pid, "mnt");
      if (mntNs === targetMntNs) {
        matched.add(pid);
        continue;
      }
    }

    if (targetUserNs) {
      const userNs = readProcessNamespaceLink(pid, "user");
      if (userNs === targetUserNs) {
        matched.add(pid);
      }
    }
  }

  // BFS from bwrapPid / childPid to include any live descendants regardless of PGID/SID.
  const queue: number[] = [];
  if (bwrapPid && relations.has(bwrapPid) && !excludedPids.has(bwrapPid)) {
    queue.push(bwrapPid);
    if (includeRootPid) {
      matched.add(bwrapPid);
    }
  }
  if (childPid && relations.has(childPid) && !excludedPids.has(childPid)) {
    queue.push(childPid);
    matched.add(childPid);
  }
  const visited = new Set<number>(queue);
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const kids = childrenByPpid.get(parent);
    if (!kids) {
      continue;
    }
    for (const kid of kids) {
      if (!visited.has(kid) && !excludedPids.has(kid)) {
        visited.add(kid);
        matched.add(kid);
        queue.push(kid);
      }
    }
  }

  if (!includeRootPid && bwrapPid) {
    matched.delete(bwrapPid);
  }
  for (const excluded of excludedPids) {
    matched.delete(excluded);
  }
  return [...matched];
}

function signalSandboxProcesses(
  params: {
    sandbox: SandboxTracking;
    workerOwnMntNs?: string;
    workerOwnUserNs?: string;
    includeRootPid?: boolean;
    siblingSandboxes?: readonly SandboxTracking[];
  },
  signal: NodeJS.Signals,
): number {
  const pids = findSandboxProcessPids(params);
  let signaled = 0;
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
      signaled += 1;
    } catch {
      // Process already exited between scan and kill.
    }
  }
  return signaled;
}

function sweepSandboxSurvivors(params: {
  sandbox: SandboxTracking;
  workerOwnMntNs?: string;
  workerOwnUserNs?: string;
  siblingSandboxes?: readonly SandboxTracking[];
}): number {
  let totalKilled = 0;
  const bwrapPid = params.sandbox.bwrapPid;
  if (bwrapPid && bwrapPid > 1 && bwrapPid !== process.pid) {
    try {
      process.kill(-bwrapPid, "SIGKILL");
    } catch {
      // Process group already empty.
    }
  }
  for (let pass = 0; pass < MAX_SURVIVOR_SWEEP_PASSES; pass += 1) {
    const killed = signalSandboxProcesses(
      {
        ...params,
        includeRootPid: false,
      },
      "SIGKILL",
    );
    totalKilled += killed;
    if (killed === 0) {
      break;
    }
  }
  return totalKilled;
}

function parseBwrapInfoJson(
  raw: string,
  sandbox: SandboxTracking,
  workerOwnMntNs?: string,
  workerOwnUserNs?: string,
): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      "child-pid"?: unknown;
      "mnt-namespace"?: unknown;
    };
    let updated = false;
    if (
      typeof parsed["child-pid"] === "number" &&
      Number.isInteger(parsed["child-pid"]) &&
      parsed["child-pid"] > 1
    ) {
      sandbox.childPid = parsed["child-pid"];
      updated = true;
      if (!sandbox.userNs) {
        const childUserNs = readProcessNamespaceLink(parsed["child-pid"], "user");
        if (childUserNs && childUserNs !== workerOwnUserNs) {
          sandbox.userNs = childUserNs;
        }
      }
    }
    if (
      typeof parsed["mnt-namespace"] === "number" &&
      Number.isInteger(parsed["mnt-namespace"]) &&
      parsed["mnt-namespace"] > 0
    ) {
      const mntNs = `mnt:[${parsed["mnt-namespace"]}]`;
      if (mntNs !== workerOwnMntNs) {
        sandbox.mntNs = mntNs;
        updated = true;
      }
    }
    return updated;
  } catch {
    return false;
  }
}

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

  // Allow operator-configured NODE_PATH from the worker container environment (never from
  // requestEnv, which stays blocked by isDangerousHostEnvVarName above) so shared read-only
  // sandbox tools (e.g. jsdom) resolve cleanly via require().
  const trustedNodePath = sanitizeTrustedNodePath(workerBaseEnv.NODE_PATH);
  if (trustedNodePath.length > 0) {
    merged.NODE_PATH = trustedNodePath.join(path.delimiter);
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
  const minFreePids = Math.max(0, Math.floor(opts.minFreePids ?? DEFAULT_MIN_FREE_PIDS));
  const readCgroupPids = opts.readCgroupPids ?? readWorkerCgroupPidsUsage;
  const defaultVenvMode = opts.venvMode ?? resolveExecWorkerVenvMode();
  const bwrapBinary = opts.bwrapBinary?.trim() || resolveBwrapBinary();
  if (!bwrapBinary) {
    throw new Error(
      "Cannot start openclaw-exec-worker: 'bwrap' binary is not available on this host.",
    );
  }
  const pidNamespaceIsolated = resolveBwrapPidNamespaceSupport(bwrapBinary);
  const workerOwnMntNs = readSelfNamespaceLink("mnt");
  const workerOwnUserNs = readSelfNamespaceLink("user");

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
        entry.stdout?.destroy();
      } catch {
        // ignore stream destroy race
      }
      try {
        entry.stderr?.destroy();
      } catch {
        // ignore stream destroy race
      }
      try {
        entry.infoStream?.destroy();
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
          const pidsUsage = readCgroupPids();
          const { overloaded: pidsOverloaded } = isPidCapacityOverloaded(pidsUsage, minFreePids);
          writeFrameSafe(
            socket,
            encodeWorkerFrame({
              type: "pong",
              ok: true,
              version: EXEC_WORKER_PROTOCOL_VERSION,
              bwrapAvailable: Boolean(bwrapBinary),
              pid: process.pid,
              activeCount: activeChildren.size,
              pidNamespaceIsolated,
              ...(pidsUsage
                ? {
                    pidsCurrent: pidsUsage.current,
                    pidsMax: pidsUsage.max,
                    pidsOverloaded,
                  }
                : {}),
            }),
          );
          socket.end();
          finished = true;
          return;
        }

        if (msg.type === "stdin") {
          if (active?.stdin && !active.stdin.destroyed && typeof msg.data === "string") {
            try {
              active.stdin.write(msg.data);
            } catch {
              // ignore stdin write race
            }
          }
          return;
        }

        if (msg.type === "stdin_end") {
          if (active?.stdin && !active.stdin.destroyed) {
            try {
              active.stdin.end();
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

        const pidsUsage = readCgroupPids();
        const pidCapacity = isPidCapacityOverloaded(pidsUsage, minFreePids);
        if (pidCapacity.overloaded && pidsUsage && pidsUsage.max !== null) {
          logger.warn(
            `runId=${typeof msg.runId === "string" ? msg.runId : "unknown"} rejected: exec-worker PID capacity exhausted (${pidsUsage.current}/${pidsUsage.max}, minFree=${pidCapacity.effectiveMinFree}).`,
          );
          sendExitAndClose(
            null,
            null,
            `Exec worker PID capacity exhausted (${pidsUsage.current}/${pidsUsage.max}; fewer than ${pidCapacity.effectiveMinFree} free slots).`,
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

        const useInfoFd = process.platform === "linux";
        let bwrapArgs: string[];
        try {
          bwrapArgs = buildBwrapExecArgs({
            spec: bwrapSpec,
            workdir: req.workdir,
            shellArgv: req.shellArgv,
            unsharePid: pidNamespaceIsolated,
            ...(useInfoFd ? { infoFd: BWRAP_INFO_FD } : {}),
          });
        } catch (err) {
          sendExitAndClose(null, null, err instanceof Error ? err.message : String(err));
          return;
        }

        const childEnv = applyBwrapSandboxCacheEnv(
          buildWorkerChildEnv(process.env, req.env),
          bwrapSpec,
        );
        let child: ChildProcess;
        try {
          child = spawn(bwrapBinary, bwrapArgs, {
            cwd: req.workdir,
            env: childEnv,
            stdio: useInfoFd ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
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

        const childStdin = child.stdin;
        const childStdout = child.stdout;
        const childStderr = child.stderr;
        const infoStream = useInfoFd ? (child.stdio[BWRAP_INFO_FD] as Readable | null) : null;
        const sandbox: SandboxTracking =
          typeof child.pid === "number" ? { bwrapPid: child.pid } : {};
        const hardKillTimers = new Set<NodeJS.Timeout>();
        let childExited = false;
        let finalized = false;

        const clearHardKillTimers = () => {
          for (const timer of hardKillTimers) {
            clearTimeout(timer);
          }
          hardKillTimers.clear();
        };

        const getSiblingSandboxes = (): SandboxTracking[] => {
          const siblings: SandboxTracking[] = [];
          for (const entry of activeChildren) {
            if (entry.sandbox !== sandbox) {
              siblings.push(entry.sandbox);
            }
          }
          return siblings;
        };

        const runSurvivorSweep = (): number => {
          if (finalized) {
            return 0;
          }
          return sweepSandboxSurvivors({
            sandbox,
            workerOwnMntNs,
            workerOwnUserNs,
            siblingSandboxes: getSiblingSandboxes(),
          });
        };

        const finalizeSandboxTracking = () => {
          clearHardKillTimers();
          finalized = true;
          sandbox.bwrapPid = undefined;
          sandbox.childPid = undefined;
          sandbox.mntNs = undefined;
          sandbox.userNs = undefined;
        };

        if (infoStream) {
          let infoBuffer = "";
          let infoParsed = false;
          infoStream.on("error", () => {
            // Ignore EPIPE/EBADF when child exits before writing info-fd.
          });
          const tryParseInfo = () => {
            if (infoParsed || finalized || !infoBuffer) {
              return;
            }
            if (parseBwrapInfoJson(infoBuffer, sandbox, workerOwnMntNs, workerOwnUserNs)) {
              infoParsed = true;
              if (childExited) {
                runSurvivorSweep();
              }
            }
          };
          infoStream.on("data", (chunk: Buffer) => {
            if (infoParsed || finalized || infoBuffer.length >= BWRAP_INFO_MAX_BYTES) {
              return;
            }
            infoBuffer += chunk.toString("utf8");
            if (infoBuffer.length > BWRAP_INFO_MAX_BYTES) {
              infoBuffer = infoBuffer.slice(0, BWRAP_INFO_MAX_BYTES);
            }
            tryParseInfo();
          });
          infoStream.once("end", () => {
            tryParseInfo();
          });
        }

        const activeEntry: ActiveChild = {
          runId: req.runId,
          child,
          stdin: childStdin,
          stdout: childStdout,
          stderr: childStderr,
          infoStream,
          sandbox,
          sweepSurvivors: runSurvivorSweep,
          clearTimers: clearHardKillTimers,
          kill: (signal?: NodeJS.Signals) => {
            if (finalized) {
              return;
            }
            const pid = child.pid;
            if (!pid) {
              try {
                child.kill(signal ?? "SIGKILL");
              } catch {
                // already exited
              }
              runSurvivorSweep();
              return;
            }
            if (!signal || signal === "SIGKILL") {
              killProcessTree(pid, { graceMs: WORKER_CANCEL_GRACE_MS });
              signalSandboxProcesses(
                {
                  sandbox,
                  workerOwnMntNs,
                  workerOwnUserNs,
                  includeRootPid: false,
                  siblingSandboxes: getSiblingSandboxes(),
                },
                "SIGTERM",
              );
              if (!childExited) {
                const hardKillTimer = setTimeout(() => {
                  hardKillTimers.delete(hardKillTimer);
                  if (!childExited && !finalized) {
                    runSurvivorSweep();
                  }
                }, WORKER_CANCEL_GRACE_MS);
                hardKillTimer.unref?.();
                hardKillTimers.add(hardKillTimer);
              }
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
            signalSandboxProcesses(
              {
                sandbox,
                workerOwnMntNs,
                workerOwnUserNs,
                includeRootPid: false,
                siblingSandboxes: getSiblingSandboxes(),
              },
              signal,
            );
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

        if (childStdin) {
          childStdin.on("error", () => {
            // Ignore EPIPE when child exits while stdin is being flushed.
          });
          if (req.input !== undefined) {
            childStdin.write(req.input);
            childStdin.end();
          } else if (req.stdinMode !== "pipe-open") {
            childStdin.end();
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
          childStdout?.pause();
          childStderr?.pause();
          drainListener = () => {
            drainListener = null;
            outputPaused = false;
            if (!finished && active?.child === child) {
              childStdout?.resume();
              childStderr?.resume();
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

        childStdout?.on("data", (chunk: Buffer) => {
          handleOutputChunk("stdout", chunk);
        });
        childStderr?.on("data", (chunk: Buffer) => {
          handleOutputChunk("stderr", chunk);
        });

        child.once("error", (err) => {
          childExited = true;
          clearHardKillTimers();
          activeChildren.delete(activeEntry);
          active = null;
          destroyChildStreams(activeEntry);
          runSurvivorSweep();
          finalizeSandboxTracking();
          sendExitAndClose(null, null, `bwrap process error: ${err.message}`);
        });

        child.once("exit", () => {
          childExited = true;
          clearHardKillTimers();
          // Immediately terminate any escaped sandbox descendants (e.g. setsid/Chromium
          // children) once bwrap exits; this also releases any inherited stdout/stderr pipe
          // fds so `close` fires promptly instead of hanging until timeout.
          const swept = runSurvivorSweep();
          if (swept > 0) {
            logger.warn(
              `runId=${req.runId} terminated ${swept} escaped sandbox process(es) after bwrap exit.`,
            );
          }
        });

        child.once("close", (code, signal) => {
          childExited = true;
          clearHardKillTimers();
          activeChildren.delete(activeEntry);
          active = null;
          infoStream?.destroy();
          runSurvivorSweep();
          finalizeSandboxTracking();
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
    `listening on ${socketPath} (mode=0${socketMode.toString(8)}, bwrap=${bwrapBinary}, pidNamespaceIsolated=${pidNamespaceIsolated}, venvMode=${defaultVenvMode}, maxConcurrent=${maxConcurrent}, minFreePids=${minFreePids})`,
  );

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    for (const entry of activeChildren) {
      entry.clearTimers();
      entry.kill("SIGKILL");
      entry.clearTimers();
      entry.sweepSurvivors();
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
