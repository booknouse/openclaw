import { beforeEach, describe, expect, it } from "vitest";
import "./test-helpers/fast-core-tools.js";
import * as sessionsHarness from "./openclaw-tools.subagents.sessions-spawn.test-harness.js";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "./subagent-registry.js";

describe("sessions_spawn maxChildrenPerUser", () => {
  beforeEach(() => {
    sessionsHarness.resetSessionsSpawnConfigOverride();
    resetSubagentRegistryForTests();
    sessionsHarness.getCallGatewayMock().mockClear();
    sessionsHarness.setupSessionsSpawnGatewayMock({});
  });

  it("enforces maxChildrenPerUser across personal and shared virtual-employee sessions of the same LoongX user without blocking other users", async () => {
    sessionsHarness.setSessionsSpawnConfigOverride({
      session: { mainKey: "main", scope: "per-sender" },
      agents: {
        defaults: {
          subagents: {
            maxSpawnDepth: 1,
            maxChildrenPerAgent: 4,
            maxChildrenPerUser: 2,
          },
        },
      },
    });

    addSubagentRunForTests({
      runId: "hhq-run-1",
      childSessionKey: "agent:hehengqiang:subagent:c1",
      requesterSessionKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-1:role:user",
      requesterDisplayKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-1:role:user",
      task: "task-1",
      cleanup: "keep",
      createdAt: Date.now(),
      startedAt: Date.now(),
    });
    addSubagentRunForTests({
      runId: "hhq-run-2",
      childSessionKey: "agent:erp_manager:subagent:c2",
      requesterSessionKey: "agent:erp_manager:tenant:hehengqiang:web:conv-2:role:user",
      requesterDisplayKey: "agent:erp_manager:tenant:hehengqiang:web:conv-2:role:user",
      task: "task-2",
      cleanup: "keep",
      createdAt: Date.now(),
      startedAt: Date.now(),
    });
    // Completed run must not count toward the active user cap.
    addSubagentRunForTests({
      runId: "hhq-run-done",
      childSessionKey: "agent:hehengqiang:subagent:c-done",
      requesterSessionKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-1:role:user",
      requesterDisplayKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-1:role:user",
      task: "done-task",
      cleanup: "keep",
      createdAt: Date.now() - 10_000,
      startedAt: Date.now() - 10_000,
      endedAt: Date.now() - 1_000,
    });

    // Different session (conv-3) of the SAME user hehengqiang is blocked at 2/2.
    const hhqTool = await sessionsHarness.getSessionsSpawnTool({
      agentSessionKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-3:role:user",
    });
    const blocked = await hhqTool.execute("call-max-user-children", { task: "hello" });
    expect(blocked.details).toMatchObject({
      status: "forbidden",
      error: "sessions_spawn has reached max active children for user hehengqiang (2/2)",
    });

    // Another user using the shared virtual employee agent erp_manager is NOT blocked.
    const otherTool = await sessionsHarness.getSessionsSpawnTool({
      agentSessionKey: "agent:erp_manager:tenant:xuebing:web:conv-9:role:user",
    });
    const allowed = await otherTool.execute("call-other-user-children", { task: "hello" });
    expect(allowed.details).toMatchObject({
      status: "accepted",
      runId: "run-1",
    });
  });

  it("attributes nested depth-2 subagent spawns to the root LoongX user via parent lineage", async () => {
    sessionsHarness.setSessionsSpawnConfigOverride({
      session: { mainKey: "main", scope: "per-sender" },
      agents: {
        defaults: {
          subagents: {
            maxSpawnDepth: 2,
            maxChildrenPerAgent: 4,
            maxChildrenPerUser: 2,
          },
        },
      },
    });

    addSubagentRunForTests({
      runId: "hhq-parent-subagent",
      childSessionKey: "agent:erp_manager:subagent:depth1",
      requesterSessionKey: "agent:erp_manager:tenant:hehengqiang:web:conv-1:role:user",
      requesterDisplayKey: "agent:erp_manager:tenant:hehengqiang:web:conv-1:role:user",
      task: "depth1-task",
      cleanup: "keep",
      createdAt: Date.now(),
      startedAt: Date.now(),
    });
    addSubagentRunForTests({
      runId: "hhq-sibling-subagent",
      childSessionKey: "agent:hehengqiang:subagent:sibling",
      requesterSessionKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-2:role:user",
      requesterDisplayKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-2:role:user",
      task: "sibling-task",
      cleanup: "keep",
      createdAt: Date.now(),
      startedAt: Date.now(),
    });

    // Depth-1 subagent session key does not contain `:tenant:hehengqiang:`,
    // so maxChildrenPerUser must resolve hehengqiang through subagent parent lineage.
    const nestedTool = await sessionsHarness.getSessionsSpawnTool({
      agentSessionKey: "agent:erp_manager:subagent:depth1",
    });
    const blocked = await nestedTool.execute("call-nested-max-user", { task: "nested" });
    expect(blocked.details).toMatchObject({
      status: "forbidden",
      error: "sessions_spawn has reached max active children for user hehengqiang (2/2)",
    });
  });

  it("does not impose a cross-session user cap when maxChildrenPerUser is omitted", async () => {
    sessionsHarness.setSessionsSpawnConfigOverride({
      session: { mainKey: "main", scope: "per-sender" },
      agents: {
        defaults: {
          subagents: {
            maxSpawnDepth: 1,
            maxChildrenPerAgent: 4,
          },
        },
      },
    });

    for (let i = 1; i <= 3; i += 1) {
      addSubagentRunForTests({
        runId: `hhq-unlimited-${i}`,
        childSessionKey: `agent:hehengqiang:subagent:u${i}`,
        requesterSessionKey: `agent:hehengqiang:tenant:hehengqiang:web:conv-${i}:role:user`,
        requesterDisplayKey: `agent:hehengqiang:tenant:hehengqiang:web:conv-${i}:role:user`,
        task: `task-${i}`,
        cleanup: "keep",
        createdAt: Date.now(),
        startedAt: Date.now(),
      });
    }

    const tool = await sessionsHarness.getSessionsSpawnTool({
      agentSessionKey: "agent:hehengqiang:tenant:hehengqiang:web:conv-4:role:user",
    });
    const result = await tool.execute("call-no-user-cap", { task: "allowed" });
    expect(result.details).toMatchObject({
      status: "accepted",
      runId: "run-1",
    });
  });
});
