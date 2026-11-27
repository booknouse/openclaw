import {
  loadWorkspaceBootstrapFiles,
  loadWorkspaceMemoryBootstrapFile,
  type WorkspaceBootstrapFile,
} from "./workspace.js";

type BootstrapSnapshot = { workspaceDir: string; files: Promise<WorkspaceBootstrapFile[]> };
const cache = new Map<string, BootstrapSnapshot>();

export async function getOrLoadBootstrapFiles(params: {
  workspaceDir: string;
  sessionKey: string;
  includeMemory?: boolean;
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

  // Static instructions stay pinned for this session. Memory is a mutable index.
  const files = await snapshot.files;
  const memory =
    params.includeMemory !== false ? await loadWorkspaceMemoryBootstrapFile(workspaceDir) : null;
  return memory ? [...files, memory] : files;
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
