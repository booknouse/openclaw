import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { describe, expect, it } from "vitest";
import {
  createMessageCharEstimateCache,
  estimateMessageCharsCached,
} from "./tool-result-char-estimator.js";

describe("tool-result-char-estimator", () => {
  it("excludes toolResult.details from character budget estimates", () => {
    const msg = {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "exec",
      content: [{ type: "text", text: "short text!" }],
      details: { huge: "x".repeat(50_000) },
      isError: false,
      timestamp: 1,
    } as unknown as AgentMessage;

    const cache = createMessageCharEstimateCache();
    expect(estimateMessageCharsCached(msg, cache)).toBe(22);
  });

  it("handles malformed text blocks without throwing", () => {
    const msg = {
      role: "toolResult",
      toolCallId: "call_malformed",
      toolName: "read",
      content: [{ type: "text", text: 123 }],
      isError: false,
      timestamp: 1,
    } as unknown as AgentMessage;

    const cache = createMessageCharEstimateCache();
    expect(estimateMessageCharsCached(msg, cache)).toBeGreaterThan(0);
  });

  it("estimates a large bashExecution near its rendered size", () => {
    const bigOutput = "build log line\n".repeat(60_000);
    const msg = {
      role: "bashExecution",
      command: "npm run build",
      output: bigOutput,
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 1,
    } as unknown as AgentMessage;

    const cache = createMessageCharEstimateCache();
    const chars = estimateMessageCharsCached(msg, cache);
    expect(chars).toBeGreaterThan(500_000);
  });

  it("returns 0 for bashExecution with excludeFromContext", () => {
    const msg = {
      role: "bashExecution",
      command: "npm run build",
      output: "huge output ".repeat(50_000),
      exitCode: 0,
      cancelled: false,
      truncated: false,
      excludeFromContext: true,
      timestamp: 1,
    } as unknown as AgentMessage;

    const cache = createMessageCharEstimateCache();
    expect(estimateMessageCharsCached(msg, cache)).toBe(0);
  });

  it("estimates compactionSummary with prefix/suffix", () => {
    const summary = "recap ".repeat(20_000);
    const msg = {
      role: "compactionSummary",
      summary,
      tokensBefore: 0,
      timestamp: 1,
    } as unknown as AgentMessage;

    const cache = createMessageCharEstimateCache();
    const chars = estimateMessageCharsCached(msg, cache);
    expect(chars).toBeGreaterThan(summary.length);
    expect(chars).toBeGreaterThan(256);
  });

  it("estimates branchSummary with prefix/suffix", () => {
    const summary = "branch recap ".repeat(10_000);
    const msg = {
      role: "branchSummary",
      summary,
      timestamp: 1,
    } as unknown as AgentMessage;

    const cache = createMessageCharEstimateCache();
    const chars = estimateMessageCharsCached(msg, cache);
    expect(chars).toBeGreaterThan(summary.length);
    expect(chars).toBeGreaterThan(256);
  });

  it("estimates custom message with string and block-array content", () => {
    const text = "custom data ".repeat(5_000);
    const stringMsg = {
      role: "custom",
      customType: "test",
      content: text,
      display: true,
      timestamp: 1,
    } as unknown as AgentMessage;
    const arrayMsg = {
      role: "custom",
      customType: "test",
      content: [{ type: "text", text }],
      display: true,
      timestamp: 2,
    } as unknown as AgentMessage;

    const cache = createMessageCharEstimateCache();
    expect(estimateMessageCharsCached(stringMsg, cache)).toBe(text.length);
    expect(estimateMessageCharsCached(arrayMsg, cache)).toBe(text.length);
  });
});
