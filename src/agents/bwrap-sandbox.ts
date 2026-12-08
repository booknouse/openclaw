import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type BwrapSandboxSpec = {
  bwrapBinary: string;
  rwRoots: string[];
  roRoots: string[];
  denyWriteNames: string[];
  extraRoBinds: string[];
  stateDir?: string;
  workspaceBaseDir?: string;
  venvMode?: "rw" | "ro";
};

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

  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp");

  // Ephemeral writable cache/config under HOME when HOME is outside user rw/ro roots
  // (keeps matplotlib/libreoffice/fontconfig/pip working without exposing host HOME).
  const homeDir = (process.env.HOME?.trim() || os.homedir() || "").trim();
  const normalizedPolicyRoots = expandRootVariants([
    ...params.spec.rwRoots,
    ...params.spec.roRoots,
  ]);
  if (homeDir && path.isAbsolute(homeDir) && path.resolve(homeDir) !== "/") {
    const resolvedHome = path.resolve(homeDir);
    for (const subdir of [".cache", ".config"]) {
      const candidate = path.join(resolvedHome, subdir);
      const overlapsRoot = normalizedPolicyRoots.some(
        (root) => isPathWithinRoot(candidate, root) || isPathWithinRoot(root, candidate),
      );
      if (!overlapsRoot) {
        args.push("--tmpfs", candidate);
      }
    }
  }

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

  // Allow configured shared Python venv inside workspaceBaseDir / stateDir without exposing parent root or openclaw.json.
  const baseDirCandidates: string[] = [];
  for (const rawBase of [
    params.spec.workspaceBaseDir,
    params.spec.stateDir,
    homeDir && path.isAbsolute(homeDir) ? path.join(path.resolve(homeDir), ".openclaw") : undefined,
  ]) {
    if (!rawBase?.trim()) {
      continue;
    }
    const resolvedBase = path.resolve(rawBase.trim());
    if (!baseDirCandidates.includes(resolvedBase)) {
      baseDirCandidates.push(resolvedBase);
    }
  }
  const bindVenv = params.spec.venvMode === "ro" ? addRoBind : addRwBind;
  for (const baseDir of baseDirCandidates) {
    const sharedVenv = path.join(baseDir, ".venv");
    if (fs.existsSync(sharedVenv)) {
      bindVenv(sharedVenv);
    }
    const npmGlobal = path.join(baseDir, "..", ".npm-global");
    if (fs.existsSync(npmGlobal)) {
      addRoBind(npmGlobal);
    }
  }
  if (homeDir && path.isAbsolute(homeDir)) {
    const homeNpmGlobal = path.join(path.resolve(homeDir), ".npm-global");
    if (fs.existsSync(homeNpmGlobal)) {
      addRoBind(homeNpmGlobal);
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

const SHARED_HUB_DIR_NAMES = new Set(["sharehub", "loonghub"]);

/**
 * Pick a tenant-private persistent cache directory inside the first non-shared writable root.
 * Keeps caches (matplotlib fontlist, fontconfig, etc.) warm across exec calls without sharing
 * host $HOME/.cache or ShareHub across tenants.
 */
export function resolveBwrapTenantCacheDir(
  spec: Pick<BwrapSandboxSpec, "rwRoots">,
): string | undefined {
  for (const rawRoot of spec.rwRoots) {
    const trimmed = rawRoot?.trim();
    if (!trimmed) {
      continue;
    }
    const resolved = path.resolve(trimmed);
    const baseName = path.basename(resolved).toLowerCase();
    if (SHARED_HUB_DIR_NAMES.has(baseName)) {
      continue;
    }
    return path.join(resolved, ".cache");
  }
  return undefined;
}

export function applyBwrapSandboxCacheEnv(
  env: Record<string, string>,
  spec: Pick<BwrapSandboxSpec, "rwRoots">,
): Record<string, string> {
  const cacheDir = resolveBwrapTenantCacheDir(spec);
  if (!cacheDir) {
    return env;
  }
  const mplDir = path.join(cacheDir, "matplotlib");
  if (!env.XDG_CACHE_HOME?.trim()) {
    env.XDG_CACHE_HOME = cacheDir;
  }
  if (!env.MPLCONFIGDIR?.trim()) {
    env.MPLCONFIGDIR = mplDir;
  }
  // Best-effort pre-create when the tenant root exists so matplotlib never warns on missing dir.
  const tenantRoot = path.dirname(cacheDir);
  if (fs.existsSync(tenantRoot)) {
    try {
      fs.mkdirSync(mplDir, { recursive: true });
    } catch {
      // Fall back to runtime creation inside the sandbox.
    }
  }
  return env;
}
