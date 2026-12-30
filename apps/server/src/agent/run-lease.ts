import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/index.js";
import { agentRuns } from "../db/schema.js";
import { REPLICA_ID } from "../infra/redis.js";

const LEASE_MS = 60_000;
type TerminalStatus = "completed" | "failed" | "cancelled" | "interrupted";

/** Only enqueueRun creates a queued row. Reaping or cancellation wins over a late startup. */
export async function claimQueuedRun(id: string) {
  const now = new Date();
  const [run] = await db.update(agentRuns)
    .set({
      status: "running", leaseOwner: REPLICA_ID, leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
      startedAt: now, updatedAt: now,
    })
    .where(and(
      eq(agentRuns.id, id), eq(agentRuns.status, "queued"),
      isNull(agentRuns.leaseOwner), eq(agentRuns.cancelRequested, false),
    ))
    .returning();
  return run;
}

function ownedRun(id: string) {
  return and(
    eq(agentRuns.id, id), eq(agentRuns.leaseOwner, REPLICA_ID),
    inArray(agentRuns.status, ["running", "waiting_approval"]),
  );
}

export async function renewRunLease(id: string) {
  const [run] = await db.update(agentRuns)
    .set({ leaseExpiresAt: new Date(Date.now() + LEASE_MS), updatedAt: new Date() })
    .where(ownedRun(id)).returning({ cancelRequested: agentRuns.cancelRequested });
  return run;
}

/** A requested cancellation wins over a concurrent model response. A lost lease emits nothing. */
export async function finishOwnedRun(id: string, status: TerminalStatus, error?: { code: string; message: string }) {
  const now = new Date();
  const [finished] = await db.update(agentRuns)
    .set({
      status, leaseOwner: null, leaseExpiresAt: null, finishedAt: now, updatedAt: now,
      errorCode: error?.code ?? null, errorMessage: error?.message ?? null,
    })
    .where(and(ownedRun(id), status === "cancelled" ? undefined : eq(agentRuns.cancelRequested, false)))
    .returning({ id: agentRuns.id });
  if (finished) return status;
  if (status !== "cancelled") {
    const [cancelled] = await db.update(agentRuns)
      .set({ status: "cancelled", leaseOwner: null, leaseExpiresAt: null, finishedAt: now, updatedAt: now })
      .where(and(ownedRun(id), eq(agentRuns.cancelRequested, true)))
      .returning({ id: agentRuns.id });
    if (cancelled) return "cancelled";
  }
}
