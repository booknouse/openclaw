import { beforeEach, describe, expect, it, vi } from "vitest";

const { callGatewayMock } = vi.hoisted(() => ({
  callGatewayMock: vi.fn(),
}));

vi.mock("../../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../agent-scope.js", () => ({
  resolveSessionAgentId: () => "agent-123",
}));

import { createCronTool } from "./cron-tool.js";

describe("cron tool", () => {
  function readGatewayCall(index = 0): { method?: string; params?: Record<string, unknown> } {
    return (
      (callGatewayMock.mock.calls[index]?.[0] as
        | { method?: string; params?: Record<string, unknown> }
        | undefined) ?? { method: undefined, params: undefined }
    );
  }

  function readCronPayloadText(index = 0): string {
    const params = readGatewayCall(index).params as { payload?: { text?: string } } | undefined;
    return params?.payload?.text ?? "";
  }

  function readCronPayloadMessage(index = 0): string {
    const params = readGatewayCall(index).params as { payload?: { message?: string } } | undefined;
    return params?.payload?.message ?? "";
  }

  function expectSingleGatewayCallMethod(method: string) {
    expect(callGatewayMock).toHaveBeenCalledTimes(1);
    const call = readGatewayCall(0);
    expect(call.method).toBe(method);
    return call.params;
  }

  function buildReminderAgentTurnJob(overrides: Record<string, unknown> = {}): {
    name: string;
    schedule: { at: string };
    payload: { kind: "agentTurn"; message: string };
    delivery?: { mode: string; to?: string };
  } {
    return {
      name: "reminder",
      schedule: { at: new Date(123).toISOString() },
      payload: { kind: "agentTurn", message: "hello" },
      ...overrides,
    };
  }

  async function executeAddAndReadDelivery(params: {
    callId: string;
    agentSessionKey: string;
    delivery?: { mode?: string; channel?: string; to?: string } | null;
  }) {
    const tool = createCronTool({ agentSessionKey: params.agentSessionKey });
    await tool.execute(params.callId, {
      action: "add",
      job: {
        ...buildReminderAgentTurnJob(),
        ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
      },
    });

    const call = callGatewayMock.mock.calls[0]?.[0] as {
      params?: { delivery?: { mode?: string; channel?: string; to?: string } };
    };
    return call?.params?.delivery;
  }

  async function executeAddAndReadSessionKey(params: {
    callId: string;
    agentSessionKey: string;
    jobSessionKey?: string;
  }): Promise<string | undefined> {
    const tool = createCronTool({ agentSessionKey: params.agentSessionKey });
    await tool.execute(params.callId, {
      action: "add",
      job: {
        name: "wake-up",
        schedule: { at: new Date(123).toISOString() },
        ...(params.jobSessionKey ? { sessionKey: params.jobSessionKey } : {}),
        payload: { kind: "systemEvent", text: "hello" },
      },
    });
    const call = readGatewayCall();
    const payload = call.params as { sessionKey?: string } | undefined;
    return payload?.sessionKey;
  }

  async function executeAddWithContextMessages(callId: string, contextMessages: number) {
    const tool = createCronTool({ agentSessionKey: "main" });
    await tool.execute(callId, {
      action: "add",
      contextMessages,
      job: {
        name: "reminder",
        schedule: { at: new Date(123).toISOString() },
        payload: { kind: "systemEvent", text: "Reminder: the thing." },
      },
    });
  }

  beforeEach(() => {
    callGatewayMock.mockClear();
    callGatewayMock.mockResolvedValue({ ok: true });
  });

  it("marks cron as owner-only", async () => {
    const tool = createCronTool();
    expect(tool.ownerOnly).toBe(true);
  });

  it.each([
    [
      "update",
      { action: "update", jobId: "job-1", patch: { foo: "bar" } },
      { id: "job-1", patch: { foo: "bar" } },
    ],
    [
      "update",
      { action: "update", id: "job-2", patch: { foo: "bar" } },
      { id: "job-2", patch: { foo: "bar" } },
    ],
    ["remove", { action: "remove", jobId: "job-1" }, { id: "job-1" }],
    ["remove", { action: "remove", id: "job-2" }, { id: "job-2" }],
    ["run", { action: "run", jobId: "job-1" }, { id: "job-1", mode: "force" }],
    ["run", { action: "run", id: "job-2" }, { id: "job-2", mode: "force" }],
    ["runs", { action: "runs", jobId: "job-1" }, { id: "job-1" }],
    ["runs", { action: "runs", id: "job-2" }, { id: "job-2" }],
  ])("%s sends id to gateway", async (action, args, expectedParams) => {
    const tool = createCronTool();
    await tool.execute("call1", args);

    const params = expectSingleGatewayCallMethod(`cron.${action}`);
    expect(params).toEqual(expectedParams);
  });

  it("prefers jobId over id when both are provided", async () => {
    const tool = createCronTool();
    await tool.execute("call1", {
      action: "run",
      jobId: "job-primary",
      id: "job-legacy",
    });

    expect(readGatewayCall().params).toEqual({ id: "job-primary", mode: "force" });
  });

  it("supports due-only run mode", async () => {
    const tool = createCronTool();
    await tool.execute("call-due", {
      action: "run",
      jobId: "job-due",
      runMode: "due",
    });

    expect(readGatewayCall().params).toEqual({ id: "job-due", mode: "due" });
  });

  it("normalizes cron.add job payloads", async () => {
    const tool = createCronTool();
    await tool.execute("call2", {
      action: "add",
      job: {
        data: {
          name: "wake-up",
          schedule: { atMs: 123 },
          payload: { kind: "systemEvent", text: "hello" },
        },
      },
    });

    const params = expectSingleGatewayCallMethod("cron.add");
    expect(params).toEqual({
      name: "wake-up",
      enabled: true,
      deleteAfterRun: true,
      schedule: { kind: "at", at: new Date(123).toISOString() },
      sessionTarget: "main",
      wakeMode: "now",
      payload: { kind: "systemEvent", text: "hello" },
    });
  });

  it("does not default agentId when job.agentId is null", async () => {
    const tool = createCronTool({ agentSessionKey: "main" });
    await tool.execute("call-null", {
      action: "add",
      job: {
        name: "wake-up",
        schedule: { at: new Date(123).toISOString() },
        agentId: null,
      },
    });

    const call = callGatewayMock.mock.calls[0]?.[0] as {
      params?: { agentId?: unknown };
    };
    expect(call?.params?.agentId).toBeNull();
  });

  it("stamps cron.add with caller sessionKey when missing", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const callerSessionKey = "agent:main:discord:channel:ops";
    const sessionKey = await executeAddAndReadSessionKey({
      callId: "call-session-key",
      agentSessionKey: callerSessionKey,
    });
    expect(sessionKey).toBe(callerSessionKey);
  });

  it("preserves explicit job.sessionKey on add", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const sessionKey = await executeAddAndReadSessionKey({
      callId: "call-explicit-session-key",
      agentSessionKey: "agent:main:discord:channel:ops",
      jobSessionKey: "agent:main:telegram:group:-100123:topic:99",
    });
    expect(sessionKey).toBe("agent:main:telegram:group:-100123:topic:99");
  });

  it("adds recent context for systemEvent reminders when contextMessages > 0", async () => {
    callGatewayMock
      .mockResolvedValueOnce({
        messages: [
          { role: "user", content: [{ type: "text", text: "Discussed Q2 budget" }] },
          {
            role: "assistant",
            content: [{ type: "text", text: "We agreed to review on Tuesday." }],
          },
          { role: "user", content: [{ type: "text", text: "Remind me about the thing at 2pm" }] },
        ],
      })
      .mockResolvedValueOnce({ ok: true });

    await executeAddWithContextMessages("call3", 3);

    expect(callGatewayMock).toHaveBeenCalledTimes(2);
    const historyCall = readGatewayCall(0);
    expect(historyCall.method).toBe("chat.history");

    const cronCall = readGatewayCall(1);
    expect(cronCall.method).toBe("cron.add");
    const text = readCronPayloadText(1);
    expect(text).toContain("Recent context:");
    expect(text).toContain("User: Discussed Q2 budget");
    expect(text).toContain("Assistant: We agreed to review on Tuesday.");
    expect(text).toContain("User: Remind me about the thing at 2pm");
  });

  it("applies session cron policy to an isolated agentTurn", async () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          sessionTarget: "isolated",
          deliveryMode: "none",
          externalDelivery: "explicit-only",
          contextMessagesMax: 6,
        }),
      },
    );
    await tool.execute("call-policy", {
      action: "add",
      job: {
        name: "reminder",
        schedule: { at: new Date(123).toISOString() },
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Review the report" },
      },
    });

    const params = expectSingleGatewayCallMethod("cron.add") as
      | {
          sessionTarget?: string;
          payload?: { kind?: string; message?: string };
          delivery?: { mode?: string };
        }
      | undefined;
    expect(params?.sessionTarget).toBe("isolated");
    expect(params?.payload).toEqual({ kind: "agentTurn", message: "Review the report" });
    expect(params?.delivery).toEqual({ mode: "none" });
  });

  it("preserves an explicit external target under session cron policy", async () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          sessionTarget: "isolated",
          deliveryMode: "none",
          externalDelivery: "explicit-only",
        }),
      },
    );
    await tool.execute("call-policy-target", {
      action: "add",
      job: {
        ...buildReminderAgentTurnJob(),
        delivery: { mode: "announce", channel: "telegram", to: "123" },
      },
    });

    const params = expectSingleGatewayCallMethod("cron.add") as
      | { delivery?: { mode?: string; channel?: string; to?: string } }
      | undefined;
    expect(params?.delivery).toEqual({ mode: "announce", channel: "telegram", to: "123" });
  });

  it("requires both channel and recipient for explicit external delivery", async () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          deliveryMode: "none",
          externalDelivery: "explicit-only",
        }),
      },
    );
    await tool.execute("call-policy-incomplete-target", {
      action: "add",
      job: {
        ...buildReminderAgentTurnJob(),
        delivery: { mode: "announce", channel: "webchat", bestEffort: true },
      },
    });

    const params = expectSingleGatewayCallMethod("cron.add") as
      | { delivery?: { mode?: string; channel?: string; bestEffort?: boolean } }
      | undefined;
    expect(params?.delivery).toEqual({ mode: "none" });
  });

  it("applies session cron policy to delivery updates", async () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          deliveryMode: "none",
          externalDelivery: "explicit-only",
        }),
      },
    );
    await tool.execute("call-policy-update", {
      action: "update",
      jobId: "job-1",
      patch: { delivery: { mode: "announce" } },
    });

    const params = expectSingleGatewayCallMethod("cron.update") as
      | { patch?: { delivery?: { mode?: string } } }
      | undefined;
    expect(params?.patch?.delivery).toEqual({ mode: "none" });
  });

  it("normalizes incomplete external targets in delivery updates", async () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          deliveryMode: "none",
          externalDelivery: "explicit-only",
        }),
      },
    );
    await tool.execute("call-policy-update-incomplete-target", {
      action: "update",
      jobId: "job-1",
      patch: { delivery: { mode: "announce", channel: "webchat", bestEffort: true } },
    });

    const params = expectSingleGatewayCallMethod("cron.update") as
      | { patch?: { delivery?: { mode?: string } } }
      | undefined;
    expect(params?.patch?.delivery).toEqual({ mode: "none" });
  });

  it("preserves complete external targets in delivery updates", async () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          deliveryMode: "none",
          externalDelivery: "explicit-only",
        }),
      },
    );
    await tool.execute("call-policy-update-external-target", {
      action: "update",
      jobId: "job-1",
      patch: { delivery: { mode: "announce", channel: "telegram", to: "123" } },
    });

    const params = expectSingleGatewayCallMethod("cron.update") as
      | { patch?: { delivery?: { mode?: string; channel?: string; to?: string } } }
      | undefined;
    expect(params?.patch?.delivery).toEqual({
      mode: "announce",
      channel: "telegram",
      to: "123",
    });
  });

  it("does not add delivery to unrelated updates under session cron policy", async () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          deliveryMode: "none",
          externalDelivery: "explicit-only",
        }),
      },
    );
    await tool.execute("call-policy-disable", {
      action: "update",
      jobId: "job-1",
      patch: { enabled: false },
    });

    const params = expectSingleGatewayCallMethod("cron.update") as
      | { patch?: { enabled?: boolean; delivery?: unknown } }
      | undefined;
    expect(params?.patch).toEqual({ enabled: false });
  });

  it("adds session cron policy guidance to the tool description", () => {
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      {
        resolveSessionCronPolicy: () => ({
          sessionTarget: "isolated",
          deliveryMode: "none",
          externalDelivery: "explicit-only",
        }),
      },
    );

    expect(tool.description).toContain("SESSION CRON POLICY (enforced)");
    expect(tool.description).toContain(
      'Never change a policy-normalized delivery.mode="none" back to "announce".',
    );
  });

  it("adds bounded recent context to agentTurn reminders", async () => {
    callGatewayMock
      .mockResolvedValueOnce({
        messages: [
          { role: "user", content: [{ type: "text", text: "Older detail" }] },
          { role: "assistant", content: [{ type: "text", text: "Current detail" }] },
          { role: "user", content: [{ type: "text", text: "Remind me tomorrow" }] },
        ],
      })
      .mockResolvedValueOnce({ ok: true });
    const tool = createCronTool(
      { agentSessionKey: "agent:main:tenant:user:web:conversation:role:user" },
      { resolveSessionCronPolicy: () => ({ contextMessagesMax: 2 }) },
    );
    await tool.execute("call-agent-context", {
      action: "add",
      contextMessages: 6,
      job: {
        ...buildReminderAgentTurnJob(),
        sessionTarget: "isolated",
      },
    });

    const historyCall = readGatewayCall(0);
    expect(historyCall.method).toBe("chat.history");
    expect(historyCall.params).toMatchObject({ limit: 2 });
    const message = readCronPayloadMessage(1);
    expect(message).not.toContain("Older detail");
    expect(message).toContain("Current detail");
    expect(message).toContain("Remind me tomorrow");
  });

  it("caps contextMessages at 10", async () => {
    const messages = Array.from({ length: 12 }, (_, idx) => ({
      role: "user",
      content: [{ type: "text", text: `Message ${idx + 1}` }],
    }));
    callGatewayMock.mockResolvedValueOnce({ messages }).mockResolvedValueOnce({ ok: true });

    await executeAddWithContextMessages("call5", 20);

    expect(callGatewayMock).toHaveBeenCalledTimes(2);
    const historyCall = readGatewayCall(0);
    expect(historyCall.method).toBe("chat.history");
    const historyParams = historyCall.params as { limit?: number } | undefined;
    expect(historyParams?.limit).toBe(10);

    const text = readCronPayloadText(1);
    expect(text).not.toMatch(/Message 1\\b/);
    expect(text).not.toMatch(/Message 2\\b/);
    expect(text).toContain("Message 3");
    expect(text).toContain("Message 12");
  });

  it("does not add context when contextMessages is 0 (default)", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool({ agentSessionKey: "main" });
    await tool.execute("call4", {
      action: "add",
      job: {
        name: "reminder",
        schedule: { at: new Date(123).toISOString() },
        payload: { text: "Reminder: the thing." },
      },
    });

    // Should only call cron.add, not chat.history
    expect(callGatewayMock).toHaveBeenCalledTimes(1);
    const cronCall = readGatewayCall(0);
    expect(cronCall.method).toBe("cron.add");
    const text = readCronPayloadText(0);
    expect(text).not.toContain("Recent context:");
  });

  it("preserves explicit agentId null on add", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool({ agentSessionKey: "main" });
    await tool.execute("call6", {
      action: "add",
      job: {
        name: "reminder",
        schedule: { at: new Date(123).toISOString() },
        agentId: null,
        payload: { kind: "systemEvent", text: "Reminder: the thing." },
      },
    });

    const call = callGatewayMock.mock.calls[0]?.[0] as {
      method?: string;
      params?: { agentId?: string | null };
    };
    expect(call.method).toBe("cron.add");
    expect(call.params?.agentId).toBeNull();
  });

  it("infers delivery from threaded session keys", async () => {
    expect(
      await executeAddAndReadDelivery({
        callId: "call-thread",
        agentSessionKey: "agent:main:slack:channel:general:thread:1699999999.0001",
      }),
    ).toEqual({
      mode: "announce",
      channel: "slack",
      to: "general",
    });
  });

  it("preserves telegram forum topics when inferring delivery", async () => {
    expect(
      await executeAddAndReadDelivery({
        callId: "call-telegram-topic",
        agentSessionKey: "agent:main:telegram:group:-1001234567890:topic:99",
      }),
    ).toEqual({
      mode: "announce",
      channel: "telegram",
      to: "-1001234567890:topic:99",
    });
  });

  it("infers delivery when delivery is null", async () => {
    expect(
      await executeAddAndReadDelivery({
        callId: "call-null-delivery",
        agentSessionKey: "agent:main:dm:alice",
        delivery: null,
      }),
    ).toEqual({
      mode: "announce",
      to: "alice",
    });
  });

  // ── Flat-params recovery (issue #11310) ──────────────────────────────

  it("recovers flat params when job is missing", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool();
    await tool.execute("call-flat", {
      action: "add",
      name: "flat-job",
      schedule: { kind: "at", at: new Date(123).toISOString() },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "do stuff" },
    });

    const params = expectSingleGatewayCallMethod("cron.add") as
      | { name?: string; sessionTarget?: string; payload?: { kind?: string } }
      | undefined;
    expect(params?.name).toBe("flat-job");
    expect(params?.sessionTarget).toBe("isolated");
    expect(params?.payload?.kind).toBe("agentTurn");
  });

  it("recovers flat params when job is empty object", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool();
    await tool.execute("call-empty-job", {
      action: "add",
      job: {},
      name: "empty-job",
      schedule: { kind: "cron", expr: "0 9 * * *" },
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "wake up" },
    });

    const params = expectSingleGatewayCallMethod("cron.add") as
      | { name?: string; sessionTarget?: string; payload?: { text?: string } }
      | undefined;
    expect(params?.name).toBe("empty-job");
    expect(params?.sessionTarget).toBe("main");
    expect(params?.payload?.text).toBe("wake up");
  });

  it("recovers flat message shorthand as agentTurn payload", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool();
    await tool.execute("call-msg-shorthand", {
      action: "add",
      schedule: { kind: "at", at: new Date(456).toISOString() },
      message: "do stuff",
    });

    const params = expectSingleGatewayCallMethod("cron.add") as
      | { payload?: { kind?: string; message?: string }; sessionTarget?: string }
      | undefined;
    // normalizeCronJobCreate infers agentTurn from message and isolated from agentTurn
    expect(params?.payload?.kind).toBe("agentTurn");
    expect(params?.payload?.message).toBe("do stuff");
    expect(params?.sessionTarget).toBe("isolated");
  });

  it("does not recover flat params when no meaningful job field is present", async () => {
    const tool = createCronTool();
    await expect(
      tool.execute("call-no-signal", {
        action: "add",
        name: "orphan-name",
        enabled: true,
      }),
    ).rejects.toThrow("job required");
  });

  it("prefers existing non-empty job over flat params", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool();
    await tool.execute("call-nested-wins", {
      action: "add",
      job: {
        name: "nested-job",
        schedule: { kind: "at", at: new Date(123).toISOString() },
        payload: { kind: "systemEvent", text: "from nested" },
      },
      name: "flat-name-should-be-ignored",
    });

    const call = callGatewayMock.mock.calls[0]?.[0] as {
      params?: { name?: string; payload?: { text?: string } };
    };
    expect(call?.params?.name).toBe("nested-job");
    expect(call?.params?.payload?.text).toBe("from nested");
  });

  it("does not infer delivery when mode is none", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });
    const delivery = await executeAddAndReadDelivery({
      callId: "call-none",
      agentSessionKey: "agent:main:discord:dm:buddy",
      delivery: { mode: "none" },
    });
    expect(delivery).toEqual({ mode: "none" });
  });

  it("does not infer announce delivery when mode is webhook", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });
    const delivery = await executeAddAndReadDelivery({
      callId: "call-webhook-explicit",
      agentSessionKey: "agent:main:discord:dm:buddy",
      delivery: { mode: "webhook", to: "https://example.invalid/cron-finished" },
    });
    expect(delivery).toEqual({
      mode: "webhook",
      to: "https://example.invalid/cron-finished",
    });
  });

  it("fails fast when webhook mode is missing delivery.to", async () => {
    const tool = createCronTool({ agentSessionKey: "agent:main:discord:dm:buddy" });

    await expect(
      tool.execute("call-webhook-missing", {
        action: "add",
        job: {
          ...buildReminderAgentTurnJob(),
          delivery: { mode: "webhook" },
        },
      }),
    ).rejects.toThrow('delivery.mode="webhook" requires delivery.to to be a valid http(s) URL');
    expect(callGatewayMock).toHaveBeenCalledTimes(0);
  });

  it("fails fast when webhook mode uses a non-http URL", async () => {
    const tool = createCronTool({ agentSessionKey: "agent:main:discord:dm:buddy" });

    await expect(
      tool.execute("call-webhook-invalid", {
        action: "add",
        job: {
          ...buildReminderAgentTurnJob(),
          delivery: { mode: "webhook", to: "ftp://example.invalid/cron-finished" },
        },
      }),
    ).rejects.toThrow('delivery.mode="webhook" requires delivery.to to be a valid http(s) URL');
    expect(callGatewayMock).toHaveBeenCalledTimes(0);
  });

  it("recovers flat patch params for update action", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool();
    await tool.execute("call-update-flat", {
      action: "update",
      jobId: "job-1",
      name: "new-name",
      enabled: false,
    });

    const params = expectSingleGatewayCallMethod("cron.update") as
      | { id?: string; patch?: { name?: string; enabled?: boolean } }
      | undefined;
    expect(params?.id).toBe("job-1");
    expect(params?.patch?.name).toBe("new-name");
    expect(params?.patch?.enabled).toBe(false);
  });

  it("recovers additional flat patch params for update action", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });

    const tool = createCronTool();
    await tool.execute("call-update-flat-extra", {
      action: "update",
      id: "job-2",
      sessionTarget: "main",
      failureAlert: { after: 3, cooldownMs: 60_000 },
    });

    const params = expectSingleGatewayCallMethod("cron.update") as
      | {
          id?: string;
          patch?: {
            sessionTarget?: string;
            failureAlert?: { after?: number; cooldownMs?: number };
          };
        }
      | undefined;
    expect(params?.id).toBe("job-2");
    expect(params?.patch?.sessionTarget).toBe("main");
    expect(params?.patch?.failureAlert).toEqual({ after: 3, cooldownMs: 60_000 });
  });

  it("enforces per-agent cron isolation for non-admin sessions across list/add/update/remove/run/runs/wake", async () => {
    const userPolicy = () => ({ version: 1 as const, actor: "alice", role: "user" as const });
    const tool = createCronTool(
      { agentSessionKey: "agent:alice:tenant:alice:web:conv-1:role:user" },
      { resolveSessionAccessPolicy: userPolicy },
    );

    const mixedJobs = {
      jobs: [
        {
          id: "own-1",
          agentId: "alice",
          sessionKey: "agent:alice:tenant:alice:web:conv-1:role:user",
          enabled: true,
          state: { nextRunAtMs: 5000 },
        },
        {
          id: "other-1",
          agentId: "bob",
          sessionKey: "agent:bob:tenant:bob:web:conv-2:role:user",
          enabled: true,
          state: { nextRunAtMs: 1000 },
        },
        { id: "main-1", agentId: "main", enabled: true, state: { nextRunAtMs: 2000 } },
        { id: "internal-1" },
      ],
      total: 4,
      offset: 1,
      limit: 50,
      hasMore: true,
      nextOffset: 2,
    };

    // list only returns own agent's jobs and rewrites global pagination metadata
    callGatewayMock.mockResolvedValueOnce(mixedJobs);
    const listRes = await tool.execute("c-list", { action: "list", includeDisabled: true });
    const listDetails = listRes.details as {
      jobs: Array<{ id: string }>;
      total: number;
      offset: number;
      hasMore: boolean;
      nextOffset: number | null;
    };
    expect(listDetails.jobs.map((j) => j.id)).toEqual(["own-1"]);
    expect(listDetails.total).toBe(1);
    expect(listDetails.offset).toBe(0);
    expect(listDetails.hasMore).toBe(false);
    expect(listDetails.nextOffset).toBeNull();

    // status scopes job count + nextWakeAtMs and strips host storePath
    callGatewayMock
      .mockResolvedValueOnce({
        enabled: true,
        storePath: "/home/lion/.openclaw/cron/jobs.json",
        jobs: 4,
        nextWakeAtMs: 1000,
      })
      .mockResolvedValueOnce(mixedJobs);
    const statusRes = await tool.execute("c-status", { action: "status" });
    expect(statusRes.details).toEqual({
      enabled: true,
      jobs: 1,
      nextWakeAtMs: 5000,
    });

    // add rejects targeting another agent or sessionKey
    await expect(
      tool.execute("c-add-other", {
        action: "add",
        job: { ...buildReminderAgentTurnJob(), agentId: "bob" },
      }),
    ).rejects.toThrow(/Access denied/);
    await expect(
      tool.execute("c-add-sk", {
        action: "add",
        job: {
          ...buildReminderAgentTurnJob(),
          sessionKey: "agent:alice:tenant:bob:web:conv-x:role:user",
        },
      }),
    ).rejects.toThrow(/Access denied/);

    // update/remove/run/runs reject other-agent and main/internal jobs
    for (const [action, extra] of [
      ["update", { patch: { enabled: false } }],
      ["remove", {}],
      ["run", {}],
      ["runs", {}],
    ] as const) {
      callGatewayMock.mockResolvedValueOnce(mixedJobs);
      await expect(
        tool.execute(`c-deny-${action}`, { action, jobId: "other-1", ...extra }),
      ).rejects.toThrow(/Access denied/);

      callGatewayMock.mockResolvedValueOnce(mixedJobs);
      await expect(
        tool.execute(`c-deny-main-${action}`, { action, jobId: "main-1", ...extra }),
      ).rejects.toThrow(/Access denied/);
    }

    // update allows own job when agentId is not reassigned
    callGatewayMock.mockResolvedValueOnce(mixedJobs).mockResolvedValueOnce({ ok: true });
    await tool.execute("c-update-own", {
      action: "update",
      jobId: "own-1",
      patch: { enabled: false },
    });
    expect(callGatewayMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "cron.update",
        params: expect.objectContaining({ id: "own-1" }),
      }),
    );

    // update rejects reassigning own job to another agent or clearing ownership fields
    callGatewayMock.mockResolvedValueOnce(mixedJobs);
    await expect(
      tool.execute("c-reassign", {
        action: "update",
        jobId: "own-1",
        patch: { agentId: "bob" },
      }),
    ).rejects.toThrow(/Access denied/);
    callGatewayMock.mockResolvedValueOnce(mixedJobs);
    await expect(
      tool.execute("c-clear-sk", {
        action: "update",
        jobId: "own-1",
        patch: { sessionKey: null },
      }),
    ).rejects.toThrow(/Access denied/);

    // wake is denied for non-admin
    await expect(tool.execute("c-wake", { action: "wake", text: "ping" })).rejects.toThrow(
      /Access denied/,
    );

    // admin retains unrestricted cron access
    const adminTool = createCronTool(
      { agentSessionKey: "agent:admin:tenant:admin:web:conv-admin:role:user" },
      { resolveSessionAccessPolicy: () => ({ version: 1, actor: "admin", role: "admin" }) },
    );
    callGatewayMock.mockResolvedValueOnce(mixedJobs);
    const adminList = await adminTool.execute("c-admin-list", { action: "list" });
    expect((adminList.details as { jobs: unknown[] }).jobs).toHaveLength(4);
  });
});
