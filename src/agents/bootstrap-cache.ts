import {
  loadWorkspaceBootstrapFiles,
  loadWorkspaceMemoryBootstrapFile,
  loadWorkspaceRecentDailyMemoryBootstrapFile,
  type WorkspaceBootstrapFile,
} from "./workspace.js";

type BootstrapSnapshot = {
  workspaceDir: string;
  files: Promise<WorkspaceBootstrapFile[]>;
  dailyMemory?: Promise<WorkspaceBootstrapFile | null>;
};
const cache = new Map<string, BootstrapSnapshot>();

export async function getOrLoadBootstrapFiles(params: {
  workspaceDir: string;
  sessionKey: string;
  includeMemory?: boolean;
  userTimezone?: string;
  dailyMemoryMaxChars?: number;
}): Promise<WorkspaceBootstrapFile[]> {
  const { workspaceDir, sessionKey } = params;
  let snapshot = cache.get(sessionKey);
  if (!snapshot || snapshot.workspaceDir !== workspaceDir) {
    const files = loadWorkspaceBootstrapFiles(workspaceDir, { includeMemory: false });
    snapshot = { workspaceDir, files };
    cache.set(sessionKey, snapshot);
    files.catch(() => {
      if (cache.get(sessionKey) === snapshot) {
        cache.delete(sessionKey);
      }
    });
  }

  // Static instructions and recent daily memory excerpt stay pinned for this session
  // so mid-session background memoryFlush appends never invalidate KV cache.
  // Root MEMORY.md remains a mutable index.
  const files = await snapshot.files;
  if (params.includeMemory === false) {
    return files;
  }
  if (!snapshot.dailyMemory) {
    const dailyMemory = loadWorkspaceRecentDailyMemoryBootstrapFile(workspaceDir, {
      userTimezone: params.userTimezone,
      maxChars: params.dailyMemoryMaxChars,
    });
    snapshot.dailyMemory = dailyMemory;
    dailyMemory.catch(() => {
      if (snapshot && snapshot.dailyMemory === dailyMemory) {
        snapshot.dailyMemory = undefined;
      }
    });
  }
  const [memory, dailyMemory] = await Promise.all([
    loadWorkspaceMemoryBootstrapFile(workspaceDir),
    snapshot.dailyMemory,
  ]);
  const out = [...files];
  if (memory) {
    out.push(memory);
  }
  if (dailyMemory) {
    out.push(dailyMemory);
  }
  return out;
}

export function clearBootstrapSnapshot(sessionKey: string): void {
  cache.delete(sessionKey);
}

export function clearBootstrapSnapshotOnSessionRollover(params: {
  sessionKey?: string;
  previousSessionId?: string;
}): void {
  if (!params.sessionKey || !params.previousSessionId) {
    return;
  }

  clearBootstrapSnapshot(params.sessionKey);
}

export function clearAllBootstrapSnapshots(): void {
  cache.clear();
}
