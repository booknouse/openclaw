import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createEditTool, createReadTool } from "@mariozechner/pi-coding-agent";
import { withFileLock } from "../infra/file-lock.js";
import { SafeOpenError, readFileWithinRoot, writeFileWithinRoot } from "../infra/fs-safe.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import {
  assertRequiredParams,
  CLAUDE_PARAM_GROUPS,
  createOpenClawReadTool,
  normalizeToolParams,
} from "./pi-tools.read.js";
import type { AnyAgentTool } from "./pi-tools.types.js";
import { resolveSandboxInputPath } from "./sandbox-paths.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import { DEFAULT_MEMORY_ALT_FILENAME, DEFAULT_MEMORY_FILENAME } from "./workspace.js";

const MAX_INDEX_CHARS = 1500;
const mutations = new KeyedAsyncQueue();

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fitsIndex(text: string): boolean {
  let chars = 0;
  for (const _codePoint of text) {
    if (++chars > MAX_INDEX_CHARS) {
      return false;
    }
  }
  return true;
}

type IndexToolsOptions = {
  root: string;
  bridge?: SandboxFsBridge;
  modelContextWindowTokens?: number;
};

/** Keep the observation local to one toolset. A read in another session cannot authorize a rewrite. */
export function protectMemoryIndexTools(
  tools: AnyAgentTool[],
  options: IndexToolsOptions,
): AnyAgentTool[] {
  const root = path.resolve(options.root);
  const { bridge } = options;
  const observed = new Map<string, string>();

  async function readFile(relativePath: string): Promise<Buffer | null> {
    if (bridge) {
      if (!(await bridge.stat({ filePath: relativePath, cwd: root }))) {
        return null;
      }
      return await bridge.readFile({ filePath: relativePath, cwd: root });
    }
    try {
      return (await readFileWithinRoot({ rootDir: root, relativePath })).buffer;
    } catch (error) {
      if (error instanceof SafeOpenError && error.code === "not-found") {
        return null;
      }
      throw error;
    }
  }

  async function writeFile(relativePath: string, data: Buffer): Promise<void> {
    if (bridge) {
      await bridge.writeFile({ filePath: relativePath, cwd: root, data });
    } else {
      await writeFileWithinRoot({ rootDir: root, relativePath, data });
    }
  }

  async function archiveOversized(bytes: Buffer, hash: string) {
    const name = `memory/archive/MEMORY-${hash}.md`;
    let archived = await readFile(name);
    if (archived === null) {
      await writeFile(name, bytes);
      archived = await readFile(name);
    }
    if (!archived?.equals(bytes)) {
      throw new Error(`Memory archive verification failed: ${name}`);
    }
    return name;
  }

  return tools.map((tool) => {
    if (tool.name !== "read" && tool.name !== "write" && tool.name !== "edit") {
      return tool;
    }
    const name = tool.name;
    return {
      ...tool,
      execute: async (id, args, signal, onUpdate) => {
        const inputPath = args?.path ?? args?.file_path;
        if (typeof inputPath !== "string") {
          return tool.execute(id, args, signal, onUpdate);
        }
        const requested = resolveSandboxInputPath(inputPath, root);
        const base = path.basename(requested);
        if (base !== DEFAULT_MEMORY_FILENAME && base !== DEFAULT_MEMORY_ALT_FILENAME) {
          return tool.execute(id, args, signal, onUpdate);
        }
        const target = bridge
          ? bridge.resolvePath({ filePath: requested, cwd: root }).hostPath
          : requested;
        const relative = path.relative(root, target);
        if (relative !== DEFAULT_MEMORY_FILENAME && relative !== DEFAULT_MEMORY_ALT_FILENAME) {
          return tool.execute(id, args, signal, onUpdate);
        }
        const params = normalizeToolParams(args)!;
        assertRequiredParams(params, CLAUDE_PARAM_GROUPS[name], name);
        const writeBaseline = observed.get(relative);
        const run = async () => {
          signal?.throwIfAborted();
          const before = await readFile(relative);
          const hash = before === null ? undefined : digest(before);
          const fileData = async () => {
            if (before === null) {
              throw new Error(`File not found: ${relative}`);
            }
            return before;
          };
          if (name === "read") {
            if (before === null) {
              observed.delete(relative);
            }
            const reader = createReadTool(root, {
              operations: { readFile: fileData, access: async () => {} },
            });
            const result = await createOpenClawReadTool(reader as AnyAgentTool, options).execute(
              id,
              params,
              signal,
              onUpdate,
            );
            if (hash !== undefined) {
              observed.set(relative, hash);
            }
            return result;
          }
          const conflict = () =>
            new Error(`Read ${relative} again and merge the current contents before writing.`);
          let content: string;
          let result;
          if (name === "edit") {
            let edited: string | undefined;
            // Let pi apply its exact/fuzzy matching, BOM and newline handling to the captured bytes.
            const editor = createEditTool(root, {
              operations: {
                access: async () => {},
                readFile: fileData,
                writeFile: async (_file, value) => {
                  edited = value;
                },
              },
            });
            result = await (editor as AnyAgentTool).execute(id, params, signal, onUpdate);
            if (edited === undefined) {
              throw new Error(`No edit was produced for ${relative}`);
            }
            content = edited;
          } else {
            if (writeBaseline !== hash) {
              throw conflict();
            }
            if (typeof params.content !== "string") {
              throw new Error("Expected text content");
            }
            content = params.content;
            result = {
              content: [
                {
                  type: "text" as const,
                  text: `Successfully wrote ${Buffer.byteLength(content)} bytes to ${relative}`,
                },
              ],
              details: undefined,
            };
          }
          if (!fitsIndex(content)) {
            throw new Error(
              `${relative} exceeds ${MAX_INDEX_CHARS} characters. Archive details under memory/ and retry with a shorter index.`,
            );
          }
          const archivedPath =
            before !== null && hash && !fitsIndex(before.toString("utf8"))
              ? await archiveOversized(before, hash)
              : undefined;
          const current = await readFile(relative);
          if (before === null ? current !== null : !current?.equals(before)) {
            throw conflict();
          }
          signal?.throwIfAborted();
          const next = Buffer.from(content, "utf8");
          await writeFile(relative, next);
          if (name === "write" || writeBaseline === hash) {
            observed.set(relative, digest(next));
          }
          if (archivedPath) {
            result.content.push({
              type: "text",
              text: `Previous index preserved at ${archivedPath}.`,
            });
          }
          return result;
        };
        if (name === "read") {
          return run();
        }
        const canonicalRoot = await fs.realpath(root);
        const lockPath = path.join(
          resolvePreferredOpenClawTmpDir(),
          "memory-index-" + digest(Buffer.from(canonicalRoot)),
        );
        // The file lock is process-reentrant, so serialize same-process mutations as well.
        return mutations.enqueue(lockPath, () =>
          withFileLock(
            lockPath,
            {
              retries: { retries: 25, factor: 1.4, minTimeout: 12, maxTimeout: 150 },
              stale: 120_000,
            },
            run,
          ),
        );
      },
    };
  });
}
