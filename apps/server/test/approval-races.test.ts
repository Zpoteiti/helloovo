import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableColumns, type Table } from "drizzle-orm";
import { db } from "../src/db/index.js";
import { agentRuns, pendingApprovals } from "../src/db/schema.js";
import { encryptAtRest, signApprovalPayload } from "../src/lib/crypto.js";
import { approvalManager, approvalSignaturePayload, initApprovalsCluster, requestRunApproval } from "../src/agent/approvals.js";
import { REPLICA_ID, approvalRpcChannel, sendRpcToChannel } from "../src/infra/redis.js";
import { processApprovalResume, recoverWaitingApprovals } from "../src/agent/approval-resume.js";
import { eventBus } from "../src/agent/event-bus.js";
import { reapStaleRuns } from "../src/agent/reaper.js";
import { workspaceStorage } from "../src/storage/index.js";

const mocks = vi.hoisted(() => ({
  query: vi.fn<(sql: string, params: unknown[]) => { rows: unknown[][] }>(),
  loadMessages: vi.fn(async (): Promise<unknown[]> => []),
  append: vi.fn(),
  resume: vi.fn(),
  workspace: vi.fn(async () => ({ id: "ws", storagePrefix: "workspaces/ws" })),
  resolve: vi.fn(async (): Promise<{ toolName: string; targetDevice: string } | null> => null),
  call: vi.fn(async () => ({ ok: true })),
  committed: vi.fn(),
  pushed: vi.fn(),
  mirrored: vi.fn(),
}));

vi.mock("../src/config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/config.js")>();
  return { ...original, config: { ...original.config, encryptionKey: "ab".repeat(32) } };
});

// Run the actual Drizzle query builder with controlled PostgreSQL responses.
vi.mock("../src/db/index.js", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  const db = drizzle(async (sql, params) => mocks.query(sql, params));
  return {
    db: Object.assign(db, {
      transaction: async (fn: (tx: typeof db) => Promise<unknown>) => {
        const result = await fn(db);
        await mocks.committed(result);
        return result;
      },
    }),
  };
});
vi.mock("../src/db/conversation-repo.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/db/conversation-repo.js")>(),
  findConversationById: async () => ({ id: "conv" }),
  findActiveRun: async () => null,
  listMessages: mocks.loadMessages,
  appendMessagesAtomic: mocks.append,
  appendMessage: mocks.append,
}));
vi.mock("../src/channels/manager.js", () => ({ channelManager: { notifyApproval: mocks.mirrored } }));
vi.mock("../src/notifications/web-push.js", () => ({
  sendPushToUser: mocks.pushed,
  buildApprovalDeepLink: () => "link",
}));
vi.mock("../src/agent/tool-context.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/agent/tool-context.js")>(),
  createSharedToolCallbacks: () => ({ resolveMcpTool: mocks.resolve, mcpCallTool: mocks.call }),
}));
vi.mock("../src/agent/runtime.js", () => ({ startApprovalResumeRun: mocks.resume, triggerBackgroundWakeupRun: vi.fn(async () => undefined) }));
vi.mock("../src/workspaces/default.js", () => ({ getOrCreateDefaultWorkspace: mocks.workspace }));

function row(table: Table, values: Record<string, unknown>) {
  return Object.keys(getTableColumns(table)).map((key) => values[key] ?? null);
}

function scenario(opts: {
  status?: "pending" | "approved" | "rejected" | "cancelled";
  decidedBy?: string;
  cancelled?: boolean;
  lostCompletion?: boolean;
  sibling?: string;
  secret?: Record<string, string>;
  fileTarget?: string;
  busy?: boolean;
  lostDispatch?: boolean;
} = {}) {
  const approval = {
    id: "a", conversationId: "conv", runId: "r", toolCallId: "tc", toolName: "exec",
    requiredApproverUserId: "owner", decidedByUserId: opts.decidedBy ?? "owner",
    status: opts.status ?? "rejected", argumentsJson: {}, expiresAt: new Date(2000), createdAt: new Date(1000),
    ...(opts.fileTarget && {
      toolName: "read_file", argumentsJson: { path: ".env" }, targetDevice: opts.fileTarget,
    }),
    ...(opts.secret && {
      toolName: "ovo_model_add_credential",
      argumentsJson: { label: "Example", requiresSecret: true, secretFields: ["apiKey"] },
      secretValuesEncrypted: encryptAtRest(JSON.stringify(opts.secret)),
    }),
  };
  const run = { id: "r", conversationId: "conv", userId: "owner", status: "waiting_approval", permissionMode: "build", triggerSource: "web" };
  mocks.query.mockImplementation((sql, params) => {
    if (sql.startsWith('select "tool_call_id" from "pending_approvals"')) {
      return { rows: opts.sibling ? [[opts.sibling]] : [] };
    }
    if (sql.startsWith("select") && sql.includes('inner join "agent_runs"')) return { rows: [["a"]] };
    if (sql.startsWith("select") && sql.includes('from "pending_approvals"')) {
      return { rows: [row(pendingApprovals, {
        ...approval, hmacSignature: signApprovalPayload(approvalSignaturePayload(approval)),
      })] };
    }
    if (sql.startsWith("select") && sql.includes('from "agent_runs"')) {
      return { rows: [row(agentRuns, run)] };
    }
    if (sql.startsWith('update "agent_runs"') && sql.includes(" returning ")) {
      if (sql.includes('set "status"')) {
        const lost = params[0] === "running" ? opts.lostDispatch : opts.lostCompletion;
        if (!lost) run.status = String(params[0]);
        return { rows: lost ? [] : [["r"]] };
      }
      if (opts.busy || (params.includes("waiting_approval") && run.status !== "waiting_approval")) return { rows: [] };
      return { rows: [row(agentRuns, { ...run, cancelRequested: !!opts.cancelled })] };
    }
    // A competing decision won the conditional expiry, or a release has no RETURNING clause.
    return { rows: [] };
  });
}

describe("interactive approval races", () => {
  const run = { id: "live", conversationId: "conv", userId: "owner" };
  const input = { toolCallId: "tc", toolName: "exec", args: { command: "ls" } };

  let recordedDecision: Record<string, unknown>;
  beforeEach(() => {
    vi.clearAllMocks();
    recordedDecision = { status: "approved", decidedByUserId: run.userId };
    initApprovalsCluster();
    mocks.query.mockImplementation((sql, params) => {
      if (sql.startsWith('update "agent_runs"')) return { rows: [[run.id]] };
      if (sql.startsWith("select") && sql.includes('from "pending_approvals"')) {
        const recorded = {
          ...input, id: params[0], runId: run.id, requiredApproverUserId: run.userId,
          conversationId: run.conversationId, argumentsJson: input.args, expiresAt: new Date(10_000),
          ...recordedDecision,
        };
        return { rows: [row(pendingApprovals, {
          ...recorded, hmacSignature: signApprovalPayload(approvalSignaturePayload(recorded)),
        })] };
      }
      if (sql.startsWith('insert into "pending_approvals"')) {
        return { rows: [row(pendingApprovals, {
          ...input, id: params[0], runId: run.id, requiredApproverUserId: run.userId,
          conversationId: run.conversationId, argumentsJson: input.args, expiresAt: new Date(10_000),
        })] };
      }
      return { rows: [] };
    });
  });
  afterEach(() => {
    approvalManager.cancelForConversation(run.conversationId, "cleanup");
    eventBus.reset();
  });

  it("can receive a remote decision as soon as the pending row commits", async () => {
    mocks.committed.mockImplementationOnce(async ({ id }) => {
      expect(approvalManager.hasWaiter(id)).toBe(true);
      const result = await sendRpcToChannel(approvalRpcChannel(REPLICA_ID), {
        approvalId: id, decision: { approved: true },
      });
      expect(result).toEqual({ resolved: true });
    });
    await expect(requestRunApproval(run, input, new AbortController().signal)).resolves.toEqual({ approved: true });
    expect(mocks.pushed).not.toHaveBeenCalled();
    expect(eventBus.getSince(run.id).events.map((e) => e.type)).toEqual(["approval_resolved"]);
  });

  it("uses the stored approval when the remote decision notification times out", async () => {
    mocks.committed.mockImplementationOnce(({ id }) => {
      approvalManager.resolve(id, { approved: false, reason: "approval_timeout" });
    });
    expect(await requestRunApproval(run, input, new AbortController().signal)).toEqual({ approved: true });
    expect(eventBus.getSince(run.id).events).toMatchObject([{ type: "approval_resolved", status: "approved" }]);
  });

  it("reads the signed default secret field without sending it through RPC or SSE", async () => {
    const request = { ...input, toolName: "ovo_model_add_credential", args: { label: "Example" }, requiresSecret: true };
    const secretValues = { apiKey: "test-only" };
    recordedDecision = {
      ...recordedDecision, toolName: request.toolName,
      argumentsJson: { ...request.args, requiresSecret: true, secretFields: ["apiKey"] },
      secretValuesEncrypted: encryptAtRest(JSON.stringify(secretValues)),
    };
    mocks.committed.mockImplementationOnce(({ id }) => sendRpcToChannel(approvalRpcChannel(REPLICA_ID), {
      approvalId: id, decision: { approved: true },
    }));
    await expect(requestRunApproval(run, request, new AbortController().signal))
      .resolves.toEqual({ approved: true, secretValues });
    expect(JSON.stringify(eventBus.getSince(run.id).events)).not.toContain(secretValues.apiKey);
  });

  it("never treats an RPC wake-up alone as authorization", async () => {
    for (const row of [
      { status: "approved", decidedByUserId: "someone-else" },
      { status: "rejected", decidedByUserId: run.userId },
      { status: "pending" },
    ]) {
      recordedDecision = row;
      mocks.committed.mockImplementationOnce(({ id }) => {
        approvalManager.resolve(id, { approved: true });
      });
      expect((await requestRunApproval(run, input, new AbortController().signal)).approved).toBe(false);
    }
  });

  it("does not create a pending row for a run that no longer owns its lease", async () => {
    mocks.query.mockReturnValue({ rows: [] });
    const decision = await requestRunApproval(run, input, new AbortController().signal);
    expect(decision).toEqual({ approved: false, reason: "run_cancelled" });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.query.mock.calls[0]?.[0]).toContain('"lease_owner" =');
    expect(approvalManager.cancelForConversation(run.conversationId, "cleanup")).toBe(0);
    expect(eventBus.getSince(run.id).events).toHaveLength(0);
  });

  it("releases the waiter on a failed commit without exposing a request", async () => {
    let id = "";
    mocks.committed.mockImplementationOnce((approval) => {
      id = approval.id;
      expect(approvalManager.hasWaiter(id)).toBe(true);
      throw new Error("commit failed");
    });
    await expect(requestRunApproval(run, input, new AbortController().signal)).rejects.toThrow("commit failed");
    expect(approvalManager.hasWaiter(id)).toBe(false);
    expect(mocks.pushed).not.toHaveBeenCalled();
    expect(eventBus.getSince(run.id).events).toHaveLength(0);
  });

  it("denies an already approved tool if its run was cancelled during the decision", async () => {
    const controller = new AbortController();
    eventBus.subscribe(run.id, (event) => {
      if (event.type !== "approval_required") return;
      approvalManager.resolve(event.approvalId, { approved: true, secretValues: { apiKey: "redacted" } });
      controller.abort();
    });
    const decision = await requestRunApproval(run, { ...input, requiresSecret: true }, controller.signal);
    expect(decision).toEqual({ approved: false, reason: "aborted" });
    expect(mocks.pushed).toHaveBeenCalledTimes(1);
    expect(mocks.query.mock.calls.some(([sql]) => sql.startsWith('update "pending_approvals" set "secret_values_encrypted"'))).toBe(true);
    expect(eventBus.getSince(run.id).events.map((e) => e.type)).toEqual(["approval_required"]);
  });

  it("never resumes a run that lost its lease during an approval", async () => {
    mocks.committed.mockImplementationOnce(({ id }) => {
      approvalManager.resolve(id, { approved: true });
      mocks.query.mockReturnValue({ rows: [] });
    });
    const result = await requestRunApproval(run, input, new AbortController().signal);
    expect(result).toEqual({ approved: false, reason: "run_cancelled" });
    const [sql, params] = mocks.query.mock.calls.at(-1)!;
    expect(sql).toContain('"lease_owner" =');
    expect(sql).toContain('"cancel_requested" =');
    expect(params).toContain(REPLICA_ID);
    expect(eventBus.getSince(run.id).events).toHaveLength(0);
  });
});

describe("durable approval races", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    scenario();
  });
  afterEach(() => { eventBus.reset(); });

  it("refuses old implicit cloud approvals after a restart", async () => {
    scenario({ status: "approved" });
    expect(await processApprovalResume("a")).toBe("rejected");
    expect(mocks.call).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.append.mock.calls)).toContain("ovo_target_device");
    expect(mocks.query.mock.calls.some(([sql, params]) =>
      sql.startsWith('update "agent_runs" set "status"') && params[0] === "running",
    )).toBe(false);
  });

  it("restores the signed cloud destination for dispatch and reconstructed history", async () => {
    scenario({ status: "approved", fileTarget: "cloud" });
    const read = vi.spyOn(workspaceStorage, "read").mockResolvedValue(Buffer.from("example"));
    try {
      expect(await processApprovalResume("a")).toBe("executed");
      expect(read).toHaveBeenCalledExactlyOnceWith("workspaces/ws/.env");
      expect(JSON.stringify(mocks.append.mock.calls)).toContain('"ovo_target_device":"cloud"');
    } finally {
      read.mockRestore();
    }
  });

  it("queues an abandoned wait again after the initial claim hits a live lease", async () => {
    scenario({ busy: true });
    expect(await processApprovalResume("a")).toBe("skipped");
    expect(mocks.workspace).not.toHaveBeenCalled();
    const claim = mocks.query.mock.calls.find(([sql]) => sql.startsWith('update "agent_runs"'));
    expect(claim?.[0]).toContain('"status" =');
    expect(claim?.[1]).toContain("waiting_approval");
    const enqueue = vi.fn(async () => "job");
    await recoverWaitingApprovals(enqueue);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith("a");
    const sweep = mocks.query.mock.calls.at(-1)!;
    expect(sweep[0]).toContain('"lease_expires_at" <');
    expect(sweep[0]).toContain('"expires_at" <');
    expect(sweep[1]).toContain("waiting_approval");
  });

  it("keeps the run open while another tool call still needs its decision", async () => {
    scenario({ sibling: "other" });
    expect(await processApprovalResume("a")).toBe("rejected");
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(eventBus.isDone("r")).toBe(false);
    expect(eventBus.getSince("r").events).toMatchObject([
      { type: "approval_resolved", approvalId: "a", status: "rejected", decidedByUserId: "owner" },
    ]);
    const closed = mocks.query.mock.calls.find(([sql]) => sql.startsWith('update "agent_runs" set "status"'));
    expect(closed?.[1][0]).toBe("waiting_approval");
  });

  it("sends only the signed secret fields and never adds them to conversation history", async () => {
    scenario({ status: "approved", secret: { apiKey: "mock-credential", extra: "ignored" } });
    expect(await processApprovalResume("a")).toBe("executed");
    expect(mocks.call).toHaveBeenCalledExactlyOnceWith(
      "ovo_model_add_credential", { label: "Example" }, undefined, { apiKey: "mock-credential" },
    );
    expect(JSON.stringify(mocks.append.mock.calls)).not.toContain("mock-credential");
    expect(mocks.query.mock.calls.some(([sql]) => sql.startsWith('update "pending_approvals" set "secret_values_encrypted"'))).toBe(true);
  });

  it("does not dispatch twice when an external effect succeeds but result persistence fails", async () => {
    scenario({ status: "approved", secret: { apiKey: "mock" } });
    mocks.append.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(processApprovalResume("a")).rejects.toThrow("storage unavailable");
    expect(mocks.call).toHaveBeenCalledTimes(1);
    expect(await processApprovalResume("a")).toBe("skipped");
    expect(mocks.call).toHaveBeenCalledTimes(1);
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it("does not dispatch when the run changes during workspace lookup", async () => {
    scenario({ status: "approved", secret: { apiKey: "mock" }, lostDispatch: true });
    expect(await processApprovalResume("a")).toBe("cancelled");
    const dispatch = mocks.query.mock.calls.find(([sql]) => sql.startsWith('update "agent_runs" set "status"'));
    expect(dispatch?.[0]).toContain('"lease_owner" =');
    expect(dispatch?.[0]).toContain('"lease_expires_at" >');
    expect(dispatch?.[0]).toContain('"cancel_requested" =');
    expect(dispatch?.[0]).toContain('not exists');
    expect(mocks.call).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it("denies missing secrets and a change of canonical device before dispatch", async () => {
    scenario({ status: "approved", secret: {} });
    expect(await processApprovalResume("a")).toBe("rejected");
    expect(mocks.call).not.toHaveBeenCalled();
    scenario({ status: "approved", secret: { apiKey: "mock" } });
    mocks.resolve.mockResolvedValueOnce({ toolName: "ovo_model_add_credential", targetDevice: "different" });
    expect(await processApprovalResume("a")).toBe("rejected");
    expect(mocks.call).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.append.mock.calls)).toContain("approval_denied");
  });

  it("stops if the approver won the race with expiry", async () => {
    scenario({ status: "pending" });
    expect(await processApprovalResume("a")).toBe("skipped");
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.append).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it("does not open a sandbox if cancellation was requested by the time the lease was claimed", async () => {
    scenario({ status: "approved", cancelled: true });
    expect(await processApprovalResume("a")).toBe("cancelled");
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(mocks.append).toHaveBeenCalledTimes(1);
  });

  it("does not restart a cancelled approval if the run still appears to be waiting", async () => {
    scenario({ status: "cancelled" });
    expect(await processApprovalResume("a")).toBe("cancelled");
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.append).not.toHaveBeenCalled();
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(eventBus.isDone("r")).toBe(false);
  });

  it("requires the designated approver before entering the lease path", async () => {
    scenario({ status: "approved", decidedBy: "another-user" });
    expect(await processApprovalResume("a")).toBe("skipped");
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.workspace).not.toHaveBeenCalled();
  });

  it("does not execute an approved tool again when a prior worker saved its result", async () => {
    scenario({ status: "approved" });
    mocks.loadMessages.mockResolvedValueOnce([
      { role: "tool", partsJson: [{ type: "tool-result", toolCallId: "tc" }] },
    ]);
    expect(await processApprovalResume("a")).toBe("skipped");
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("cannot close another worker's lease or enqueue a follow-up after losing the claim", async () => {
    scenario({ lostCompletion: true });
    expect(await processApprovalResume("a")).toBe("cancelled");
    const update = mocks.query.mock.calls.find(([sql]) => sql.startsWith('update "agent_runs" set "status"'));
    const conditions = update?.[0].split(" where ")[1];
    expect(conditions).toContain('"lease_owner" =');
    expect(conditions).toContain('"cancel_requested" =');
    expect(mocks.append).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(eventBus.getSince("r").events).toHaveLength(0);
    expect(eventBus.isDone("r")).toBe(false);
  });

  it("does not commit a closed rejection when persisting its history fails", async () => {
    mocks.append.mockRejectedValueOnce(new Error("history unavailable"));
    await expect(processApprovalResume("a")).rejects.toThrow("history unavailable");
    expect(mocks.append.mock.calls[0]?.[2]).toBe(db);
    expect(mocks.committed).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(eventBus.isDone("r")).toBe(false);
  });

  it("persists a missing assistant call and its rejection as one batch, then resumes", async () => {
    mocks.resume.mockImplementationOnce(async () => {
      expect(eventBus.isDone("r")).toBe(false);
    });
    expect(await processApprovalResume("a")).toBe("rejected");
    expect(mocks.loadMessages).toHaveBeenCalledTimes(1);
    expect(mocks.append).toHaveBeenCalledExactlyOnceWith("conv", [
      expect.objectContaining({ role: "assistant", partsJson: [expect.objectContaining({ type: "tool-call", toolCallId: "tc" })] }),
      expect.objectContaining({ role: "tool", partsJson: [expect.objectContaining({ type: "tool-result", toolCallId: "tc" })] }),
    ], db);
    expect(mocks.committed).toHaveBeenCalledTimes(1);
    expect(mocks.committed.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.append.mock.invocationCallOrder[0]!);
    expect(mocks.resume).toHaveBeenCalledTimes(1);
    expect(eventBus.getSince("r").events.map(event => event.type)).toEqual(["approval_resolved", "done"]);
    expect(eventBus.isDone("r")).toBe(true);
  });

  it("closes the committed approval stream even if enqueueing the continuation fails", async () => {
    mocks.resume.mockRejectedValueOnce(new Error("enqueue failed"));
    await expect(processApprovalResume("a")).rejects.toThrow("enqueue failed");
    expect(mocks.committed).toHaveBeenCalledOnce();
    expect(eventBus.getSince("r").events.map(event => event.type)).toEqual(["approval_resolved", "done"]);
  });

  it("renews only its own long-lived resume lease and stops after release", async () => {
    vi.useFakeTimers();
    let finish!: (messages: unknown[]) => void;
    mocks.loadMessages.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const result = processApprovalResume("a");
    try {
      await vi.advanceTimersByTimeAsync(105_000);
      const renewal = mocks.query.mock.calls.find(([sql]) => sql.startsWith('update "agent_runs" set "lease_expires_at"'));
      expect(renewal?.[0]).toContain('"lease_owner" =');
      expect(renewal?.[1]).toContainEqual(expect.stringMatching(/^approval_resume:a:/));
      finish([]);
      expect(await result).toBe("rejected");
      const calls = mocks.query.mock.calls.length;
      await vi.advanceTimersByTimeAsync(130_000);
      expect(mocks.query).toHaveBeenCalledTimes(calls);
    } finally {
      finish?.([]);
      await result;
      vi.useRealTimers();
    }
  });

  it("rechecks lease expiry before interrupting a candidate that could have renewed", async () => {
    mocks.query.mockImplementation((sql) => {
      if (sql.startsWith("select") && sql.includes('from "agent_runs"')) {
        return { rows: [row(agentRuns, { id: "r", status: "running" })] };
      }
      return { rows: [] };
    });
    expect(await reapStaleRuns()).toBe(0);
    const update = mocks.query.mock.calls.find(([sql]) => sql.startsWith('update "agent_runs" set "status"'));
    const conditions = update?.[0].split(" where ")[1];
    expect(conditions).toContain('"lease_expires_at" <');
    expect(conditions).toContain('"status" in');
    expect(eventBus.isDone("r")).toBe(false);
  });
});
