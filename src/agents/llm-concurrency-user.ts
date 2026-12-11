import { parseAgentSessionKey } from "../routing/session-key.js";

/**
 * Extract the LoongX / multi-tenant username from a session key of the form
 * `agent:<agentId>:tenant:<username>:...` (including derived suffixes such as
 * `:memory-maintenance:<id>`).
 */
export function extractTenantUserFromSessionKey(sessionKey?: string): string | undefined {
  const trimmed = sessionKey?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parts = trimmed.split(":");
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i]?.toLowerCase() === "tenant") {
      const candidate = parts[i + 1]?.trim();
      if (candidate) {
        return candidate.toLowerCase();
      }
    }
  }
  return undefined;
}

/**
 * Resolve the stable per-user concurrency key for a run:
 * 1. `:tenant:<username>:` in `sessionKey` (handles both personal agents and shared virtual employees)
 * 2. Parent lineage via `spawnedBy` / `resolveParentSessionKey` (for subagent runs)
 * 3. Fallback to `agentId` (for cron/heartbeat/non-tenant sessions)
 */
export function resolveUserKeyFromSessionLineage(params: {
  sessionKey?: string;
  agentId?: string;
  spawnedBy?: string;
  resolveParentSessionKey?: (childSessionKey: string) => string | undefined;
}): string {
  const directTenant = extractTenantUserFromSessionKey(params.sessionKey);
  if (directTenant) {
    return directTenant;
  }

  const visited = new Set<string>();
  let current = params.spawnedBy?.trim() || params.sessionKey?.trim();
  let hops = 0;
  while (current && hops < 8) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    const tenant = extractTenantUserFromSessionKey(current);
    if (tenant) {
      return tenant;
    }
    const parent = params.resolveParentSessionKey?.(current)?.trim();
    if (!parent) {
      break;
    }
    current = parent;
    hops += 1;
  }

  const parsedAgent = parseAgentSessionKey(params.sessionKey ?? "")?.agentId?.trim();
  const explicitAgent = params.agentId?.trim();
  return (explicitAgent || parsedAgent || "default").toLowerCase();
}
