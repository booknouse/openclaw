import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  DEFAULT_MEMORY_FLUSH_PROMPT,
  DEFAULT_MEMORY_FLUSH_TIMEOUT_MS,
  resolveMemoryFlushPromptForRun,
  resolveMemoryFlushRelativePathForRun,
  resolveMemoryFlushSettings,
} from "./memory-flush.js";

describe("resolveMemoryFlushPromptForRun", () => {
  const cfg = {
    agents: {
      defaults: {
        userTimezone: "America/New_York",
        timeFormat: "12",
      },
    },
  } as OpenClawConfig;

  it("replaces YYYY-MM-DD using user timezone and appends current time", () => {
    const prompt = resolveMemoryFlushPromptForRun({
      prompt: "Store durable notes in memory/YYYY-MM-DD.md",
      cfg,
      nowMs: Date.UTC(2026, 1, 16, 15, 0, 0),
    });

    expect(prompt).toContain("memory/2026-02-16.md");
    expect(prompt).toContain(
      "Current time: Monday, February 16th, 2026 — 10:00 AM (America/New_York) / 2026-02-16 15:00 UTC",
    );
  });

  it("does not append a duplicate current time line", () => {
    const prompt = resolveMemoryFlushPromptForRun({
      prompt: "Store notes.\nCurrent time: already present",
      cfg,
      nowMs: Date.UTC(2026, 1, 16, 15, 0, 0),
    });

    expect(prompt).toContain("Current time: already present");
    expect((prompt.match(/Current time:/g) ?? []).length).toBe(1);
  });

  it("resolves the canonical relative memory path using user timezone", () => {
    const relativePath = resolveMemoryFlushRelativePathForRun({
      cfg,
      nowMs: Date.UTC(2026, 1, 16, 15, 0, 0),
    });

    expect(relativePath).toBe("memory/2026-02-16.md");
  });
});

describe("DEFAULT_MEMORY_FLUSH_PROMPT", () => {
  it("includes append-only instruction to prevent overwrites (#6877)", () => {
    expect(DEFAULT_MEMORY_FLUSH_PROMPT).toMatch(/APPEND/i);
    expect(DEFAULT_MEMORY_FLUSH_PROMPT).toContain("do not overwrite");
  });

  it("includes anti-fragmentation instruction to prevent timestamped variant files (#34919)", () => {
    // Agents must not create YYYY-MM-DD-HHMM.md variants alongside the canonical file
    expect(DEFAULT_MEMORY_FLUSH_PROMPT).toContain("timestamped variant");
    expect(DEFAULT_MEMORY_FLUSH_PROMPT).toContain("YYYY-MM-DD.md");
  });

  it("includes language consistency and concise budget guidance", () => {
    expect(DEFAULT_MEMORY_FLUSH_PROMPT).toMatch(/primary language/i);
    expect(DEFAULT_MEMORY_FLUSH_PROMPT).toContain("2,000-3,500");
  });
});

describe("resolveMemoryFlushSettings", () => {
  it("resolves model, thinking, and timeoutMs overrides with safe defaults", () => {
    const defaultsOnly = resolveMemoryFlushSettings({} as OpenClawConfig);
    expect(defaultsOnly?.model).toBeUndefined();
    expect(defaultsOnly?.thinking).toBeUndefined();
    expect(defaultsOnly?.timeoutMs).toBe(DEFAULT_MEMORY_FLUSH_TIMEOUT_MS);

    const configured = resolveMemoryFlushSettings({
      agents: {
        defaults: {
          compaction: {
            memoryFlush: {
              model: "ddww/loongx-llm",
              thinking: "low",
              timeoutMs: 90_000,
            },
          },
        },
      },
    } as OpenClawConfig);
    expect(configured?.model).toBe("ddww/loongx-llm");
    expect(configured?.thinking).toBe("low");
    expect(configured?.timeoutMs).toBe(90_000);
  });
});
