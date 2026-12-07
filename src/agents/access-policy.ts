import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenClawConfig } from "../config/config.js";
import { loadSessionStore, resolveStorePath } from "../config/sessions.js";
import type { SessionAccessPolicy } from "../config/sessions/types.js";
import { resolveSessionAgentId } from "./agent-scope.js";
import type { AnyAgentTool } from "./tools/common.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./tools/sessions-helpers.js";

export type BwrapSandboxSpec = {
  bwrapBinary: string;
  rwRoots: string[];
  roRoots: string[];
  denyWriteNames: string[];
  extraRoBinds: string[];
  stateDir?: string;
};

const DEFAULT_DENY_WRITE_NAMES = ["AGENTS.md", "TOOLS.md", "HEARTBEAT.md"];
const ALWAYS_DENY_SENSITIVE_NAMES = new Set(["openclaw.json"]);
const SYSTEM_TOP_LEVEL_ENTRIES = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"];

let cachedBwrapPath: string | null | undefined = undefined;

export function resolveBwrapBinary(): string | null {
  if (cachedBwrapPath !== undefined) {
    return cachedBwrapPath;
  }
  if (process.platform !== "linux") {
    cachedBwrapPath = null;
    return null;
  }
  const candidates = ["/usr/bin/bwrap", "/bin/bwrap", "bwrap"];
  for (const candidate of candidates) {
    if (candidate.startsWith("/") && !fs.existsSync(candidate)) {
      continue;
    }
    const probe = spawnSync(candidate, ["--version"], {
      stdio: "ignore",
      timeout: 2000,
    });
    if (probe.status === 0) {
      cachedBwrapPath = candidate;
      return candidate;
    }
  }
  cachedBwrapPath = null;
  return null;
}

export function resetBwrapBinaryCacheForTest(): void {
  cachedBwrapPath = undefined;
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

function normalizePathArray(raw: unknown, maxItems = 32): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return undefined;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (!isSafeAbsolutePath(item)) {
      return undefined;
    }
    const normalized = path.resolve(item.trim());
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function normalizeNameArray(raw: unknown, maxItems = 32): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return undefined;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return undefined;
    }
    const name = item.trim();
    if (!name || name.includes("/") || name.includes("\\") || hasControlChars(name)) {
      return undefined;
    }
    if (!out.includes(name)) {
      out.push(name);
    }
  }
  return out;
}

export function normalizeSessionAccessPolicy(raw: unknown): SessionAccessPolicy | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const role = obj.role;
  if (role !== "admin" && role !== "user") {
    return undefined;
  }
  if (obj.version !== undefined && obj.version !== 1) {
    return undefined;
  }
  let actor: string | undefined;
  if (obj.actor !== undefined) {
    if (typeof obj.actor !== "string" || !obj.actor.trim() || hasControlChars(obj.actor)) {
      return undefined;
    }
    actor = obj.actor.trim();
  }

  let fsPolicy: SessionAccessPolicy["fs"];
  if (obj.fs !== undefined) {
    if (!obj.fs || typeof obj.fs !== "object" || Array.isArray(obj.fs)) {
      return undefined;
    }
    const fsObj = obj.fs as Record<string, unknown>;
    const rwRoots = fsObj.rwRoots !== undefined ? normalizePathArray(fsObj.rwRoots) : undefined;
    const roRoots = fsObj.roRoots !== undefined ? normalizePathArray(fsObj.roRoots) : undefined;
    const denyWriteNames =
      fsObj.denyWriteNames !== undefined ? normalizeNameArray(fsObj.denyWriteNames) : undefined;
    if (
      (fsObj.rwRoots !== undefined && !rwRoots) ||
      (fsObj.roRoots !== undefined && !roRoots) ||
      (fsObj.denyWriteNames !== undefined && !denyWriteNames)
    ) {
      return undefined;
    }
    fsPolicy = {
      ...(rwRoots ? { rwRoots } : {}),
      ...(roRoots ? { roRoots } : {}),
      ...(denyWriteNames ? { denyWriteNames } : {}),
    };
  }

  let execPolicy: SessionAccessPolicy["exec"];
  if (obj.exec !== undefined) {
    if (!obj.exec || typeof obj.exec !== "object" || Array.isArray(obj.exec)) {
      return undefined;
    }
    const execObj = obj.exec as Record<string, unknown>;
    if (
      execObj.sandbox !== undefined &&
      execObj.sandbox !== "none" &&
      execObj.sandbox !== "bwrap"
    ) {
      return undefined;
    }
    const extraRoBinds =
      execObj.extraRoBinds !== undefined ? normalizePathArray(execObj.extraRoBinds) : undefined;
    if (execObj.extraRoBinds !== undefined && !extraRoBinds) {
      return undefined;
    }
    execPolicy = {
      ...(execObj.sandbox ? { sandbox: execObj.sandbox } : {}),
      ...(extraRoBinds ? { extraRoBinds } : {}),
    };
  }

  return {
    version: 1,
    ...(actor ? { actor } : {}),
    role,
    ...(fsPolicy ? { fs: fsPolicy } : {}),
    ...(execPolicy ? { exec: execPolicy } : {}),
  };
}

export function resolveStoredSessionAccessPolicy(
  agentSessionKey: string | undefined,
  cfg: OpenClawConfig | undefined,
): SessionAccessPolicy | undefined {
  const initialKey = agentSessionKey?.trim();
  if (!initialKey || !cfg) {
    return undefined;
  }
  const { mainKey, alias } = resolveMainSessionAlias(cfg);
  const visited = new Set<string>();
  let currentKey: string | undefined = initialKey;
  for (let depth = 0; depth < 6 && currentKey; depth += 1) {
    const resolvedKey = resolveInternalSessionKey({ key: currentKey, alias, mainKey });
    if (visited.has(resolvedKey)) {
      break;
    }
    visited.add(resolvedKey);
    const agentId = resolveSessionAgentId({ sessionKey: resolvedKey, config: cfg });
    const storePath = resolveStorePath(cfg.session?.store, { agentId });
    const entry = loadSessionStore(storePath)[resolvedKey];
    if (entry?.accessPolicy) {
      return entry.accessPolicy;
    }
    currentKey = typeof entry?.spawnedBy === "string" ? entry.spawnedBy.trim() : undefined;
  }
  return undefined;
}

function resolveRealPathAllowMissing(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingSegments.length > 0 ? path.join(real, ...missingSegments.toReversed()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeCandidateToolPath(rawPath: string, cwd: string): string {
  let candidate = rawPath.trim();
  if (candidate.startsWith("@")) {
    candidate = candidate.slice(1);
  }
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      // Keep original candidate so absolute/root check rejects invalid URI safely.
    }
  }
  return path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(cwd, candidate);
}

function isPathWithinRoot(resolvedTarget: string, resolvedRoot: string): boolean {
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function expandRootVariants(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    const abs = path.resolve(root);
    if (!out.includes(abs)) {
      out.push(abs);
    }
    try {
      const real = fs.realpathSync(abs);
      if (!out.includes(real)) {
        out.push(real);
      }
    } catch {
      // Root may not exist yet; keep lexical absolute path.
    }
  }
  return out;
}

export function assertAccessPolicyPath(params: {
  filePath: string;
  cwd: string;
  mode: "read" | "write";
  policy: SessionAccessPolicy;
}): string {
  const raw = params.filePath.trim();
  if (!raw) {
    return raw;
  }
  const lexicalTarget = normalizeCandidateToolPath(raw, params.cwd);
  const resolvedTarget = resolveRealPathAllowMissing(lexicalTarget);
  const basenameLower = path.basename(resolvedTarget).toLowerCase();
  const denyWriteNames = new Set(
    (params.policy.fs?.denyWriteNames ?? DEFAULT_DENY_WRITE_NAMES).map((name) =>
      name.toLowerCase(),
    ),
  );

  if (params.mode === "write" && denyWriteNames.has(basenameLower)) {
    throw new Error(
      `Access denied by session accessPolicy: protected control file '${path.basename(resolvedTarget)}' is read-only.`,
    );
  }

  if (params.policy.role === "admin") {
    return resolvedTarget;
  }

  if (ALWAYS_DENY_SENSITIVE_NAMES.has(basenameLower)) {
    throw new Error(
      `Access denied by session accessPolicy: '${path.basename(resolvedTarget)}' is restricted.`,
    );
  }

  const rwRoots = expandRootVariants(params.policy.fs?.rwRoots ?? []);
  const roRoots = expandRootVariants(params.policy.fs?.roRoots ?? []);
  const allowedRoots = params.mode === "write" ? rwRoots : [...rwRoots, ...roRoots];
  if (allowedRoots.length === 0) {
    throw new Error(
      `Access denied by session accessPolicy: no ${params.mode} roots configured for this session.`,
    );
  }
  const allowed = allowedRoots.some((root) => isPathWithinRoot(resolvedTarget, root));
  if (!allowed) {
    throw new Error(
      `Access denied by session accessPolicy: ${params.mode} path '${params.filePath}' is outside allowed roots.`,
    );
  }
  return resolvedTarget;
}

function extractToolFilePath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") {
    return undefined;
  }
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function extractApplyPatchTargets(args: unknown): string[] {
  if (!args || typeof args !== "object") {
    return [];
  }
  const input = (args as Record<string, unknown>).input;
  if (typeof input !== "string" || !input.trim()) {
    return [];
  }
  const targets: string[] = [];
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      targets.push(match[1]);
    }
  }
  return targets;
}

export function wrapToolWithAccessPolicyGuard(params: {
  tool: AnyAgentTool;
  cwd: string;
  mode: "read" | "write" | "apply_patch";
  policy: SessionAccessPolicy;
}): AnyAgentTool {
  const { tool, cwd, mode, policy } = params;
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      if (mode === "apply_patch") {
        for (const target of extractApplyPatchTargets(args)) {
          assertAccessPolicyPath({ filePath: target, cwd, mode: "write", policy });
        }
      } else {
        const filePath = extractToolFilePath(args);
        if (filePath) {
          assertAccessPolicyPath({ filePath, cwd, mode, policy });
        }
      }
      return tool.execute(toolCallId, args, signal, onUpdate);
    },
  };
}

export function resolveBwrapSandboxSpec(params: {
  policy?: SessionAccessPolicy;
  stateDir?: string;
}): BwrapSandboxSpec | undefined {
  const policy = params.policy;
  if (!policy || policy.role === "admin") {
    return undefined;
  }
  if (policy.exec?.sandbox !== "bwrap") {
    return undefined;
  }
  return {
    bwrapBinary: resolveBwrapBinary() ?? "",
    rwRoots: policy.fs?.rwRoots ?? [],
    roRoots: policy.fs?.roRoots ?? [],
    denyWriteNames: policy.fs?.denyWriteNames ?? DEFAULT_DENY_WRITE_NAMES,
    extraRoBinds: policy.exec?.extraRoBinds ?? [],
    stateDir: params.stateDir,
  };
}

function appendSystemPathBind(args: string[], systemPath: string): void {
  try {
    const stat = fs.lstatSync(systemPath);
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(systemPath);
      args.push("--symlink", target, systemPath);
    } else if (stat.isDirectory()) {
      args.push("--ro-bind", systemPath, systemPath);
    }
  } catch {
    // Path absent on this distro; skip.
  }
}

export function assertBwrapWorkdirAllowed(workdir: string, spec: BwrapSandboxSpec): string {
  const resolvedWorkdir = resolveRealPathAllowMissing(workdir);
  const allowedRoots = expandRootVariants([...spec.rwRoots, ...spec.roRoots]);
  if (
    allowedRoots.length === 0 ||
    !allowedRoots.some((root) => isPathWithinRoot(resolvedWorkdir, root))
  ) {
    throw new Error(
      `Access denied by session accessPolicy: exec workdir '${workdir}' is outside allowed roots.`,
    );
  }
  return resolvedWorkdir;
}

export function buildBwrapExecArgs(params: {
  spec: BwrapSandboxSpec;
  workdir: string;
  shellArgv: string[];
}): string[] {
  const resolvedWorkdir = assertBwrapWorkdirAllowed(params.workdir, params.spec);
  const args: string[] = ["--die-with-parent"];

  for (const entry of SYSTEM_TOP_LEVEL_ENTRIES) {
    appendSystemPathBind(args, entry);
  }

  // If /etc/resolv.conf symlinks into /run/... (systemd-resolved), bind its parent read-only for DNS.
  try {
    const resolvStat = fs.lstatSync("/etc/resolv.conf");
    if (resolvStat.isSymbolicLink()) {
      const resolvedResolv = fs.realpathSync("/etc/resolv.conf");
      if (resolvedResolv.startsWith("/run/")) {
        const resolvDir = path.dirname(resolvedResolv);
        args.push("--ro-bind", resolvDir, resolvDir);
      }
    }
  } catch {
    // Best-effort DNS symlink resolution.
  }

  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");

  // Standard read-only toolchains if present on host (never mount /opt/OpenClaw or /opt/LoongX root).
  const autoRoDirs = ["/opt/brainx", "/opt/nvidia", "/opt/cargo", "/opt/rustup"];
  const boundRo = new Set<string>();
  const addRoBind = (candidate: string) => {
    const resolved = path.resolve(candidate);
    if (boundRo.has(resolved) || !fs.existsSync(resolved)) {
      return;
    }
    boundRo.add(resolved);
    args.push("--ro-bind", resolved, resolved);
  };
  for (const dir of autoRoDirs) {
    addRoBind(dir);
  }
  for (const extra of params.spec.extraRoBinds) {
    addRoBind(extra);
  }

  const boundRw = new Set<string>();
  const addRwBind = (candidate: string) => {
    const resolved = path.resolve(candidate);
    if (boundRw.has(resolved) || !fs.existsSync(resolved)) {
      return;
    }
    boundRw.add(resolved);
    args.push("--bind", resolved, resolved);
  };

  // Allow configured shared Python venv inside OpenClaw stateDir without exposing stateDir root/openclaw.json.
  if (params.spec.stateDir) {
    const sharedVenv = path.join(path.resolve(params.spec.stateDir), ".venv");
    if (fs.existsSync(sharedVenv)) {
      addRwBind(sharedVenv);
    }
    const npmGlobal = path.join(path.resolve(params.spec.stateDir), "..", ".npm-global");
    if (fs.existsSync(npmGlobal)) {
      addRoBind(npmGlobal);
    }
  }

  for (const rwRoot of params.spec.rwRoots) {
    addRwBind(rwRoot);
    try {
      const realRoot = fs.realpathSync(rwRoot);
      if (realRoot !== path.resolve(rwRoot)) {
        addRwBind(realRoot);
      }
    } catch {
      // Ignore missing root.
    }
  }
  for (const roRoot of params.spec.roRoots) {
    addRoBind(roRoot);
    try {
      const realRoot = fs.realpathSync(roRoot);
      if (realRoot !== path.resolve(roRoot)) {
        addRoBind(realRoot);
      }
    } catch {
      // Ignore missing root.
    }
  }

  // Kernel-enforced read-only overlay for protected control files inside writable roots.
  for (const rwRoot of boundRw) {
    for (const fileName of params.spec.denyWriteNames) {
      const targetFile = path.join(rwRoot, fileName);
      try {
        const stat = fs.lstatSync(targetFile);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          args.push("--ro-bind", targetFile, targetFile);
        }
      } catch {
        // Control file does not exist in this root.
      }
    }
  }

  const chdirTarget = fs.existsSync(params.workdir)
    ? path.resolve(params.workdir)
    : resolvedWorkdir;
  args.push("--chdir", chdirTarget, "--", ...params.shellArgv);
  return args;
}
