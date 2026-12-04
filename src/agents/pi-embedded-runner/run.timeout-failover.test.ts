import "./run.overflow-compaction.mocks.shared.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { FailoverError } from "../failover-error.js";
import {
  classifyFailoverReason,
  isFailoverAssistantError,
  isFailoverErrorMessage,
  isTimeoutErrorMessage,
} from "../pi-embedded-helpers.js";
import { runEmbeddedPiAgent } from "./run.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
} from "./run.overflow-compaction.shared-test.js";
import { buildEmbeddedRunPayloads } from "./run/payloads.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

const fallbackConfig: OpenClawConfig = {
  agents: {
    defaults: {
      model: {
        primary: "ddww/loongx-llm",
        fallbacks: ["ddww/gpt-6.2-sol"],
      },
    },
  },
};

const mockedClassifyFailoverReason = vi.mocked(classifyFailoverReason);
const mockedIsFailoverAssistantError = vi.mocked(isFailoverAssistantError);
const mockedIsFailoverErrorMessage = vi.mocked(isFailoverErrorMessage);
const mockedIsTimeoutErrorMessage = vi.mocked(isTimeoutErrorMessage);
const mockedBuildEmbeddedRunPayloads = vi.mocked(buildEmbeddedRunPayloads);

describe("runEmbeddedPiAgent timeout failover guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedRunEmbeddedAttempt.mockReset();
    mockedClassifyFailoverReason.mockImplementation((raw) =>
      typeof raw === "string" && raw.toLowerCase().includes("timed out") ? "timeout" : null,
    );
    mockedIsFailoverAssistantError.mockImplementation((assistant) =>
      Boolean(
        assistant?.stopReason === "error" &&
        assistant.errorMessage?.toLowerCase().includes("timed out"),
      ),
    );
    mockedIsFailoverErrorMessage.mockImplementation((raw) =>
      Boolean(typeof raw === "string" && raw.toLowerCase().includes("timed out")),
    );
    mockedIsTimeoutErrorMessage.mockImplementation((raw) =>
      Boolean(typeof raw === "string" && raw.toLowerCase().includes("timed out")),
    );
    mockedBuildEmbeddedRunPayloads.mockImplementation((params) =>
      (params.assistantTexts ?? []).map((text) => ({ text })),
    );
  });

  it("does not throw FailoverError after hard_timeout with multi-step progress", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: true,
        timedOut: true,
        timeoutReason: "hard_timeout",
        timedOutDuringCompaction: false,
        assistantTexts: ["已完成 STEP_1", "已完成 STEP_21"],
        toolMetas: [{ toolName: "exec", meta: "sleep 50" }],
      }),
    );

    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      config: fallbackConfig,
      runId: "run-hard-timeout-progress",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.aborted).toBe(true);
    expect(result.payloads?.map((p) => p.text)).toEqual(["已完成 STEP_1", "已完成 STEP_21"]);
  });

  it("does not throw FailoverError on hard_timeout even before visible payloads", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: true,
        timedOut: true,
        timeoutReason: "hard_timeout",
        timedOutDuringCompaction: false,
        assistantTexts: [],
        toolMetas: [],
      }),
    );

    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      config: fallbackConfig,
      runId: "run-hard-timeout-empty",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.aborted).toBe(true);
    expect(result.payloads?.[0]?.isError).toBe(true);
    expect(result.payloads?.[0]?.text).toContain("timed out");
  });

  it("does not throw FailoverError on non-hard timeout after tool execution progress", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: true,
        timedOut: true,
        timeoutReason: "progress_timeout",
        timedOutDuringCompaction: false,
        assistantTexts: [],
        toolMetas: [{ toolName: "exec", meta: "step 1" }],
      }),
    );

    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      config: fallbackConfig,
      runId: "run-progress-timeout-with-tools",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.aborted).toBe(true);
  });

  it("does not throw FailoverError on assistant idle-timeout error after tool progress", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: false,
        timedOut: false,
        timedOutDuringCompaction: false,
        assistantTexts: ["已完成 STEP_1"],
        toolMetas: [{ toolName: "exec", meta: "step 1" }],
        lastAssistant: {
          stopReason: "error",
          errorMessage: "LLM request timed out after 180s without streaming progress",
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    );

    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      config: fallbackConfig,
      runId: "run-assistant-idle-timeout-after-tools",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.payloads?.some((p) => p.text?.includes("已完成 STEP_1"))).toBe(true);
  });

  it("still throws FailoverError on initial assistant idle-timeout error with no progress", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: false,
        timedOut: false,
        timedOutDuringCompaction: false,
        assistantTexts: [],
        toolMetas: [],
        lastAssistant: {
          stopReason: "error",
          errorMessage: "LLM request timed out after 180s without streaming progress",
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    );

    await expect(
      runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        config: fallbackConfig,
        runId: "run-initial-assistant-idle-timeout",
      }),
    ).rejects.toBeInstanceOf(FailoverError);
  });

  it("does not wrap promptError timeout in FailoverError after tool progress", async () => {
    const idleErr = new Error("LLM request timed out after 180s without streaming progress");
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: false,
        timedOut: false,
        timedOutDuringCompaction: false,
        promptError: idleErr,
        toolMetas: [{ toolName: "exec", meta: "step 1" }],
      }),
    );

    let caught: unknown;
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        config: fallbackConfig,
        runId: "run-prompt-error-timeout-after-tools",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(idleErr);
    expect(caught).not.toBeInstanceOf(FailoverError);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it("still wraps initial promptError timeout in FailoverError when no progress occurred", async () => {
    const idleErr = new Error("LLM request timed out after 180s without streaming progress");
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: false,
        timedOut: false,
        timedOutDuringCompaction: false,
        promptError: idleErr,
        assistantTexts: [],
        toolMetas: [],
      }),
    );

    await expect(
      runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        config: fallbackConfig,
        runId: "run-initial-prompt-error-timeout",
      }),
    ).rejects.toBeInstanceOf(FailoverError);
  });

  it("still throws FailoverError on initial-turn base_timeout with no progress", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: true,
        timedOut: true,
        timeoutReason: "base_timeout",
        timedOutDuringCompaction: false,
        assistantTexts: [],
        toolMetas: [],
        didSendViaMessagingTool: false,
      }),
    );

    await expect(
      runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        config: fallbackConfig,
        runId: "run-initial-timeout-failover",
      }),
    ).rejects.toBeInstanceOf(FailoverError);
  });
});
