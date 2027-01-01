import { and, eq } from "drizzle-orm";
import type { ModelRef, PermissionMode } from "@helloovo/shared";
import { db, type DbSession } from "../db/index.js";
import { automationJobs, conversations } from "../db/schema.js";
import { serviceFail, type ServiceFailure } from "../security/access.js";
import { syncCronSchedule, unscheduleCron } from "./boss.js";
import {
  buildCronConfigJsonWithCancelCondition,
  buildCronUpdatePatch,
  computeNextCronRun,
  cronAutomationKey,
  cronConversationTitle,
  decorateCronJobForModel,
  findJobsToCancelOnTaskEvent,
  normalizeTimezone,
  parseCronExpression,
  SchedulerUnavailable,
  type TaskCompletionSignal,
} from "./automation-helpers.js";

export type CronServiceFailure =
  | ServiceFailure
  | { ok: false; status: 503; code: "scheduler_unavailable"; message: string };

// pg-boss and the app share PostgreSQL. Pass the Drizzle transaction through
// to schedule/unschedule so there is no post-commit compensation window.
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function changeCron<T>(work: (tx: Tx) => Promise<T>): Promise<T | CronServiceFailure> {
  try {
    return await db.transaction(work);
  } catch (error) {
    if (!(error instanceof SchedulerUnavailable)) throw error;
    return { ok: false, status: 503, code: "scheduler_unavailable", message: error.message };
  }
}

async function register(tx: Tx, job: typeof automationJobs.$inferSelect, enabled = job.enabled) {
  try {
    const ok = enabled && job.cronExpression
      ? await syncCronSchedule({ jobId: job.id, cronExpression: job.cronExpression, timezone: job.timezone }, tx)
      : await unscheduleCron(job.id, tx);
    if (ok) return;
  } catch (error) {
    console.warn(`[cron] registration failed jobId=${job.id}`, error);
  }
  throw new SchedulerUnavailable();
}

function findOwnedCronForUpdate(tx: DbSession, userId: string, jobId: string) {
  return tx
    .select()
    .from(automationJobs)
    .where(and(eq(automationJobs.id, jobId), eq(automationJobs.userId, userId), eq(automationJobs.kind, "cron")))
    .limit(1)
    .for("update");
}

export async function createCronJob(input: {
  userId: string;
  name?: string | null;
  cronExpression: string;
  timezone?: string;
  prompt: string;
  model?: ModelRef | null;
  permissionMode?: PermissionMode;
  cancelOnTaskId?: string | null;
  allowUnrestricted?: boolean;
}): Promise<{ ok: true; now: string; cron: ReturnType<typeof decorateCronJobForModel> } | CronServiceFailure> {
  const permissionMode = input.permissionMode ?? "plan";
  if (input.allowUnrestricted === false && permissionMode === "unrestricted") {
    return serviceFail(403, "Unattended cron jobs cannot use unrestricted (full access) permission mode");
  }
  const cronExpression = input.cronExpression.trim();
  const parsedCron = parseCronExpression(cronExpression);
  if (!parsedCron.ok) return serviceFail(400, parsedCron.error);
  const tzResult = normalizeTimezone(input.timezone);
  if (!tzResult.ok) return serviceFail(400, tzResult.error);
  const now = new Date();
  const nextRunAt = computeNextCronRun(cronExpression, tzResult.timezone, now);
  if (!nextRunAt) {
    return serviceFail(400, "Cron expression does not produce a valid next run time.");
  }

  return changeCron(async tx => {
    const [row] = await tx.insert(automationJobs).values({
      userId: input.userId, kind: "cron", name: input.name ?? null, cronExpression,
      timezone: tzResult.timezone, prompt: input.prompt, modelJson: input.model, permissionMode, nextRunAt,
      configJson: buildCronConfigJsonWithCancelCondition({}, input.cancelOnTaskId),
    }).returning();
    if (!row) throw new Error("Failed to insert cron job");
    await register(tx, row, true);
    return { ok: true as const, now: now.toISOString(), cron: decorateCronJobForModel(row, now) };
  });
}

export async function updateCronJob(input: {
  userId: string;
  jobId: string;
  rawPatch: Record<string, unknown>;
  allowUnrestricted: boolean;
  allowedFields?: readonly string[];
}): Promise<{ ok: true; now: string; changedFields: string[]; cron: ReturnType<typeof decorateCronJobForModel> } | CronServiceFailure> {
  const now = new Date();
  return changeCron(async tx => {
    const [row] = await findOwnedCronForUpdate(tx, input.userId, input.jobId);
    if (!row) return serviceFail(404, "Cron job not found");
    const patch = buildCronUpdatePatch(row, input.rawPatch, {
      allowUnrestricted: input.allowUnrestricted, allowedFields: input.allowedFields, now,
    });
    if (!patch.ok) return serviceFail(patch.code === "forbidden" ? 403 : 400, patch.message);
    const [updated] = await tx.update(automationJobs).set(patch.updates).where(eq(automationJobs.id, row.id)).returning();
    if (!updated) return serviceFail(404, "Cron job not found");
    if (patch.changedFields.includes("name")) {
      await tx.update(conversations).set({ title: cronConversationTitle(updated.id, updated.name), updatedAt: now })
        .where(and(eq(conversations.ownerUserId, input.userId), eq(conversations.kind, "automation"),
          eq(conversations.automationKey, cronAutomationKey(row.id))));
    }
    if ((patch.effectiveEnabled || row.enabled) &&
        patch.changedFields.some(f => f === "cronExpression" || f === "timezone" || f === "enabled")) {
      await register(tx, updated, patch.effectiveEnabled);
    }
    return { ok: true as const, now: now.toISOString(), changedFields: patch.changedFields, cron: decorateCronJobForModel(updated, now) };
  });
}

export async function deleteCronJob(
  userId: string,
  jobId: string,
): Promise<{ ok: true; deletedId: string } | CronServiceFailure> {
  return changeCron(async tx => {
    const [row] = await findOwnedCronForUpdate(tx, userId, jobId);
    if (!row) return serviceFail(404, "Cron job not found");
    const [deleted] = await tx.delete(automationJobs).where(eq(automationJobs.id, row.id)).returning();
    if (!deleted) return serviceFail(404, "Cron job not found");
    if (deleted.enabled) await register(tx, deleted, false);
    return { ok: true as const, deletedId: deleted.id };
  });
}

export async function cancelCronJobsOnTaskEvent(
  userId: string,
  event: TaskCompletionSignal,
): Promise<{ cancelledIds: string[]; unscheduleFailedIds: string[] }> {
  const hasId =
    (typeof event.taskId === "string" && event.taskId.trim().length > 0) ||
    (typeof event.senderId === "string" && event.senderId.trim().length > 0);
  if (!userId || event.eventType === "progress" || !hasId) {
    return { cancelledIds: [], unscheduleFailedIds: [] };
  }
  const candidates = await db
    .select()
    .from(automationJobs)
    .where(and(eq(automationJobs.userId, userId), eq(automationJobs.kind, "cron"), eq(automationJobs.enabled, true)));
  const matched = findJobsToCancelOnTaskEvent(candidates, event);
  if (matched.length === 0) return { cancelledIds: [], unscheduleFailedIds: [] };

  const now = new Date();
  const signalRef = `userId=${userId} taskId=${event.taskId?.trim() || event.senderId?.trim() || ""} event=${event.eventType ?? ""}`;
  const cancelledIds: string[] = [];
  const unscheduleFailedIds: string[] = [];
  let firstError: unknown;
  let hasError = false;
  for (const candidate of matched) {
    try {
      const outcome = await db.transaction(async (tx) => {
        const [row] = await findOwnedCronForUpdate(tx, userId, candidate.id);
        if (!row || !row.enabled || findJobsToCancelOnTaskEvent([row], event).length === 0) return null;
        const [disabled] = await tx.update(automationJobs)
          .set({ enabled: false, nextRunAt: null, updatedAt: now })
          .where(and(eq(automationJobs.id, row.id), eq(automationJobs.userId, userId), eq(automationJobs.kind, "cron"), eq(automationJobs.enabled, true)))
          .returning({ id: automationJobs.id });
        if (!disabled) return null;
        let unscheduled = false;
        try {
          // Savepoint: a scheduler failure must not roll back the durable disable.
          unscheduled = await tx.transaction(async inner => {
            if (!await unscheduleCron(row.id, inner)) throw new SchedulerUnavailable();
            return true;
          });
        } catch (err) {
          console.warn(`[cron] unschedule threw jobId=${row.id} ${signalRef}`, err);
        }
        return { jobId: row.id, unscheduled };
      });
      if (!outcome) continue;
      cancelledIds.push(outcome.jobId);
      if (!outcome.unscheduled) unscheduleFailedIds.push(outcome.jobId);
    } catch (err) {
      console.error(`[cron] failed to cancel cron on task event jobId=${candidate.id} ${signalRef}`, err);
      if (!hasError) { hasError = true; firstError = err; }
    }
  }
  if (hasError) throw firstError;
  return { cancelledIds, unscheduleFailedIds };
}
