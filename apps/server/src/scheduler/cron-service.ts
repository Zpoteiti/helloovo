import { and, eq } from "drizzle-orm";
import type { ModelRef, PermissionMode } from "@helloovo/shared";
import { db } from "../db/index.js";
import { automationJobs } from "../db/schema.js";
import { syncCronSchedule, unscheduleCron } from "./boss.js";
import {
  buildCronConfigJsonWithCancelCondition,
  buildCronUpdatePatch,
  computeNextCronRun,
  decorateCronJobForModel,
  normalizeTimezone,
  parseCronExpression,
} from "./automation-helpers.js";

export type CronServiceError = {
  ok: false;
  status: 400 | 403 | 404;
  code: "validation_error" | "forbidden" | "not_found";
  message: string;
};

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
}): Promise<
  | { ok: true; now: string; cron: ReturnType<typeof decorateCronJobForModel> }
  | CronServiceError
> {
  const permissionMode = input.permissionMode ?? "plan";
  if (input.allowUnrestricted === false && permissionMode === "unrestricted") {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: "Unattended cron jobs cannot use unrestricted (full access) permission mode",
    };
  }
  const cronExpression = input.cronExpression.trim();
  const parsedCron = parseCronExpression(cronExpression);
  if (!parsedCron.ok) {
    return { ok: false, status: 400, code: "validation_error", message: parsedCron.error };
  }
  const tzResult = normalizeTimezone(input.timezone);
  if (!tzResult.ok) {
    return { ok: false, status: 400, code: "validation_error", message: tzResult.error };
  }
  const now = new Date();
  const nextRunAt = computeNextCronRun(cronExpression, tzResult.timezone, now);
  const configJson = buildCronConfigJsonWithCancelCondition({}, input.cancelOnTaskId);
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
      nextRunAt,
      configJson,
    })
    .returning();
  if (created) {
    await syncCronSchedule({
      jobId: created.id,
      cronExpression: created.cronExpression ?? cronExpression,
      timezone: created.timezone,
    });
  }
  return {
    ok: true,
    now: now.toISOString(),
    cron: decorateCronJobForModel(created!, now),
  };
}

export async function updateCronJob(input: {
  userId: string;
  jobId: string;
  rawPatch: Record<string, unknown>;
  allowUnrestricted: boolean;
  allowedFields?: readonly string[];
}): Promise<
  | {
      ok: true;
      now: string;
      changedFields: string[];
      cron: ReturnType<typeof decorateCronJobForModel>;
    }
  | CronServiceError
> {
  const [row] = await db
    .select()
    .from(automationJobs)
    .where(
      and(
        eq(automationJobs.id, input.jobId),
        eq(automationJobs.userId, input.userId),
        eq(automationJobs.kind, "cron"),
      ),
    )
    .limit(1);
  if (!row) {
    return { ok: false, status: 404, code: "not_found", message: "Cron job not found" };
  }
  const now = new Date();
  const patch = buildCronUpdatePatch(row, input.rawPatch, {
    allowUnrestricted: input.allowUnrestricted,
    allowedFields: input.allowedFields,
    now,
  });
  if (!patch.ok) {
    return {
      ok: false,
      status: patch.code === "forbidden" ? 403 : 400,
      code: patch.code,
      message: patch.message,
    };
  }
  const [updated] = await db
    .update(automationJobs)
    .set(patch.updates)
    .where(eq(automationJobs.id, row.id))
    .returning();
  if (
    patch.changedFields.includes("cronExpression") ||
    patch.changedFields.includes("timezone") ||
    patch.changedFields.includes("enabled")
  ) {
    if (!patch.effectiveEnabled) {
      await unscheduleCron(row.id);
    } else if (patch.effectiveCronExpression) {
      await syncCronSchedule({
        jobId: row.id,
        cronExpression: patch.effectiveCronExpression,
        timezone: patch.effectiveTimezone,
      });
    }
  }
  return {
    ok: true,
    now: now.toISOString(),
    changedFields: patch.changedFields,
    cron: decorateCronJobForModel(updated!, now),
  };
}

export async function deleteCronJob(
  userId: string,
  jobId: string,
): Promise<{ ok: true; deletedId: string } | CronServiceError> {
  const [row] = await db
    .select({ id: automationJobs.id })
    .from(automationJobs)
    .where(
      and(
        eq(automationJobs.id, jobId),
        eq(automationJobs.userId, userId),
        eq(automationJobs.kind, "cron"),
      ),
    )
    .limit(1);
  if (!row) {
    return { ok: false, status: 404, code: "not_found", message: "Cron job not found" };
  }
  await db.delete(automationJobs).where(eq(automationJobs.id, row.id));
  await unscheduleCron(row.id);
  return { ok: true, deletedId: row.id };
}
