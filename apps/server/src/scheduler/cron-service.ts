import { and, eq } from "drizzle-orm";
import type { ModelRef, PermissionMode } from "@helloovo/shared";
import { db } from "../db/index.js";
import { automationJobs } from "../db/schema.js";
import { serviceFail, type ServiceFailure } from "../security/access.js";
import { syncCronSchedule, unscheduleCron } from "./boss.js";
import {
  buildCronConfigJsonWithCancelCondition,
  buildCronUpdatePatch,
  computeNextCronRun,
  decorateCronJobForModel,
  normalizeTimezone,
  parseCronExpression,
} from "./automation-helpers.js";

function findOwnedCron(userId: string, jobId: string) {
  return db
    .select()
    .from(automationJobs)
    .where(and(eq(automationJobs.id, jobId), eq(automationJobs.userId, userId), eq(automationJobs.kind, "cron")))
    .limit(1);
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
}): Promise<{ ok: true; now: string; cron: ReturnType<typeof decorateCronJobForModel> } | ServiceFailure> {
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
  const [created] = await db
    .insert(automationJobs)
    .values({
      userId: input.userId,
      kind: "cron",
      name: input.name ?? null,
      cronExpression,
      timezone: tzResult.timezone,
      prompt: input.prompt,
      ...(input.model !== undefined ? { modelJson: input.model } : {}),
      permissionMode,
      nextRunAt: computeNextCronRun(cronExpression, tzResult.timezone, now),
      configJson: buildCronConfigJsonWithCancelCondition({}, input.cancelOnTaskId),
    })
    .returning();
  if (created) {
    await syncCronSchedule({ jobId: created.id, cronExpression: created.cronExpression ?? cronExpression, timezone: created.timezone });
  }
  return { ok: true, now: now.toISOString(), cron: decorateCronJobForModel(created!, now) };
}

export async function updateCronJob(input: {
  userId: string;
  jobId: string;
  rawPatch: Record<string, unknown>;
  allowUnrestricted: boolean;
  allowedFields?: readonly string[];
}): Promise<{ ok: true; now: string; changedFields: string[]; cron: ReturnType<typeof decorateCronJobForModel> } | ServiceFailure> {
  const [row] = await findOwnedCron(input.userId, input.jobId);
  if (!row) return serviceFail(404, "Cron job not found");
  const now = new Date();
  const patch = buildCronUpdatePatch(row, input.rawPatch, {
    allowUnrestricted: input.allowUnrestricted,
    allowedFields: input.allowedFields,
    now,
  });
  if (!patch.ok) return serviceFail(patch.code === "forbidden" ? 403 : 400, patch.message);
  const [updated] = await db.update(automationJobs).set(patch.updates).where(eq(automationJobs.id, row.id)).returning();
  if (patch.changedFields.some((f) => f === "cronExpression" || f === "timezone" || f === "enabled")) {
    if (!patch.effectiveEnabled) {
      await unscheduleCron(row.id);
    } else if (patch.effectiveCronExpression) {
      await syncCronSchedule({ jobId: row.id, cronExpression: patch.effectiveCronExpression, timezone: patch.effectiveTimezone });
    }
  }
  return { ok: true, now: now.toISOString(), changedFields: patch.changedFields, cron: decorateCronJobForModel(updated!, now) };
}

export async function deleteCronJob(
  userId: string,
  jobId: string,
): Promise<{ ok: true; deletedId: string } | ServiceFailure> {
  const [row] = await findOwnedCron(userId, jobId);
  if (!row) return serviceFail(404, "Cron job not found");
  await db.delete(automationJobs).where(eq(automationJobs.id, row.id));
  await unscheduleCron(row.id);
  return { ok: true, deletedId: row.id };
}
