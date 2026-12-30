import { and, eq, isNotNull, or } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { DreamConfigSchema, HeartbeatConfigSchema, type HeartbeatInterval } from "@helloovo/shared";
import { config } from "../config.js";
import { db, pool } from "../db/index.js";
import { automationJobs, userPreferences } from "../db/schema.js";
import {
  runCronTask,
  runDreamTask,
  runHeartbeatTask,
  runReaperTask,
  runWebhookTask,
} from "./tasks.js";
import {
  processApprovalResume,
  queueApprovalResume,
  recoverWaitingApprovals,
} from "../agent/approval-resume.js";

export const QUEUE_REAPER = "ovo.reaper";
export const QUEUE_HEARTBEAT = "ovo.heartbeat";
export const QUEUE_DREAM = "ovo.dream";
export const QUEUE_CRON = "ovo.cron";
export const QUEUE_WEBHOOK = "ovo.webhook";
export const QUEUE_APPROVAL_RESUME = "ovo.approval_resume";

let boss: PgBoss | null = null;
let starting: Promise<{ started: boolean; reason?: string }> | null = null;

const HEARTBEAT_CRON: Record<Exclude<HeartbeatInterval, "off">, string> = {
  "30m": "*/30 * * * *",
  "1h": "0 * * * *",
  "2h": "0 */2 * * *",
  "6h": "0 */6 * * *",
};

// pg-boss rejects ":" in schedule keys (only [a-zA-Z0-9_.-/] allowed).
export function heartbeatScheduleKey(userId: string): string {
  return `heartbeat-${userId}`;
}

export function dreamScheduleKey(userId: string): string {
  return `dream-${userId}`;
}

export function cronScheduleKey(jobId: string): string {
  return `cron-${jobId}`;
}

async function resyncSchedules(): Promise<void> {
  const prefs = await db
    .select({
      userId: userPreferences.userId,
      timezone: userPreferences.timezone,
      heartbeatJson: userPreferences.heartbeatJson,
      dreamJson: userPreferences.dreamJson,
    })
    .from(userPreferences)
    .where(or(isNotNull(userPreferences.heartbeatJson), isNotNull(userPreferences.dreamJson)));

  for (const pref of prefs) {
    const hbParsed = HeartbeatConfigSchema.safeParse(pref.heartbeatJson);
    if (hbParsed.success && hbParsed.data.interval !== "off") {
      await syncHeartbeatSchedule(pref.userId, hbParsed.data.interval).catch((err) => {
        console.warn(`[scheduler] resync heartbeat failed user=${pref.userId}`, err);
      });
    }
    const dreamParsed = DreamConfigSchema.safeParse(pref.dreamJson);
    if (dreamParsed.success && dreamParsed.data.enabled) {
      await syncDreamSchedule(pref.userId, {
        ...dreamParsed.data,
        timezone: pref.timezone ?? "UTC",
      }).catch((err) => {
        console.warn(`[scheduler] resync dream failed user=${pref.userId}`, err);
      });
    }
  }

  const crons = await db
    .select({
      id: automationJobs.id,
      cronExpression: automationJobs.cronExpression,
      timezone: automationJobs.timezone,
    })
    .from(automationJobs)
    .where(and(eq(automationJobs.kind, "cron"), eq(automationJobs.enabled, true)));

  for (const cron of crons) {
    if (!cron.cronExpression) continue;
    await syncCronSchedule({
      jobId: cron.id,
      cronExpression: cron.cronExpression,
      timezone: cron.timezone,
    });
  }
}

async function ensureQueues(instance: PgBoss): Promise<void> {
  for (const name of [
    QUEUE_REAPER,
    QUEUE_HEARTBEAT,
    QUEUE_DREAM,
    QUEUE_CRON,
    QUEUE_WEBHOOK,
    QUEUE_APPROVAL_RESUME,
  ]) {
    try {
      await instance.createQueue(name, {
        retryLimit:
          name === QUEUE_WEBHOOK || name === QUEUE_APPROVAL_RESUME ? 2 : 0,
        expireInSeconds: 300,
      });
    } catch {
      // Queue may already exist.
    }
  }
}

export async function startScheduler(): Promise<{ started: boolean; reason?: string }> {
  if (boss) return { started: true };
  if (starting) return starting;
  starting = (async () => {
    try {
      await pool.query("select 1");
    } catch (error) {
      return {
        started: false,
        reason: error instanceof Error ? error.message : "database unavailable",
      };
    }
    try {
      const instance = new PgBoss({
        connectionString: config.databaseUrl,
        schema: "pgboss",
      });
      instance.on("error", (error: Error) => {
        console.error("[pg-boss] error", error);
      });
      await instance.start();
      await ensureQueues(instance);

      await instance.work<Record<string, unknown>>(QUEUE_REAPER, async (jobs) => {
        for (const _job of jobs) {
          await runReaperTask();
          await recoverWaitingApprovals(enqueueApprovalResume);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_HEARTBEAT, async (jobs) => {
        for (const job of jobs) {
          const data = (job.data ?? {}) as { userId?: string };
          if (data.userId) await runHeartbeatTask(data.userId);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_DREAM, async (jobs) => {
        for (const job of jobs) {
          const data = (job.data ?? {}) as { userId?: string };
          if (data.userId) await runDreamTask(data.userId);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_CRON, async (jobs) => {
        for (const job of jobs) {
          const data = (job.data ?? {}) as { jobId?: string };
          if (data.jobId) await runCronTask(data.jobId);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_WEBHOOK, async (jobs) => {
        for (const job of jobs) {
          const data = (job.data ?? {}) as { webhookId?: string; payload?: unknown };
          if (data.webhookId) await runWebhookTask(data.webhookId, data.payload);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_APPROVAL_RESUME, async (jobs) => {
        for (const job of jobs) {
          const data = (job.data ?? {}) as { approvalId?: string };
          if (data.approvalId) await processApprovalResume(data.approvalId);
        }
      });

      await instance.schedule(QUEUE_REAPER, "* * * * *");
      boss = instance;
      await resyncSchedules().catch((err) => {
        console.warn("[scheduler] startup resync failed", err);
      });
      return { started: true };
    } catch (error) {
      return {
        started: false,
        reason: error instanceof Error ? error.message : "pg-boss failed to start",
      };
    } finally {
      starting = null;
    }
  })();
  return starting;
}

export async function stopScheduler(): Promise<void> {
  if (!boss) return;
  const instance = boss;
  boss = null;
  try {
    await instance.stop({ graceful: true, timeout: 5000 });
  } catch (error) {
    console.warn("[pg-boss] stop error", error);
  }
}

export async function syncHeartbeatSchedule(
  userId: string,
  interval: HeartbeatInterval,
): Promise<void> {
  const instance = boss;
  if (!instance) return;
  const key = heartbeatScheduleKey(userId);
  if (interval === "off") {
    await instance.unschedule(QUEUE_HEARTBEAT, key).catch((err) => {
      console.warn(`[scheduler] unschedule heartbeat failed key=${key}`, err);
    });
    return;
  }
  await instance.schedule(
    QUEUE_HEARTBEAT,
    HEARTBEAT_CRON[interval],
    { userId },
    { key },
  );
}

export async function syncDreamSchedule(
  userId: string,
  input: { enabled: boolean; timeOfDay: string; timezone?: string },
): Promise<void> {
  const instance = boss;
  if (!instance) return;
  const key = dreamScheduleKey(userId);
  if (!input.enabled) {
    await instance.unschedule(QUEUE_DREAM, key).catch((err) => {
      console.warn(`[scheduler] unschedule dream failed key=${key}`, err);
    });
    return;
  }
  const [hourRaw, minuteRaw] = input.timeOfDay.split(":");
  const parsedHour = Number(hourRaw ?? 3);
  const parsedMinute = Number(minuteRaw ?? 0);
  const hour = Number.isFinite(parsedHour) ? Math.min(23, Math.max(0, parsedHour)) : 3;
  const minute = Number.isFinite(parsedMinute) ? Math.min(59, Math.max(0, parsedMinute)) : 0;
  await instance.schedule(
    QUEUE_DREAM,
    `${minute} ${hour} * * *`,
    { userId },
    { key, tz: input.timezone || "UTC" },
  );
}

export async function syncCronSchedule(input: {
  jobId: string;
  cronExpression: string;
  timezone?: string;
}): Promise<boolean> {
  const instance = boss;
  if (!instance) return false;
  const key = cronScheduleKey(input.jobId);
  try {
    await instance.schedule(
      QUEUE_CRON,
      input.cronExpression,
      { jobId: input.jobId },
      { key, tz: input.timezone ?? "UTC" },
    );
    return true;
  } catch (err) {
    console.warn(`[scheduler] schedule cron failed key=${key} expr=${input.cronExpression}`, err);
    return false;
  }
}

export async function unscheduleCron(jobId: string): Promise<void> {
  const instance = boss;
  if (!instance) return;
  const key = cronScheduleKey(jobId);
  await instance.unschedule(QUEUE_CRON, key).catch((err) => {
    console.warn(`[scheduler] unschedule cron failed key=${key}`, err);
  });
}

export async function resyncDreamForUserTimezone(
  userId: string,
  timezone: string,
): Promise<void> {
  const [pref] = await db
    .select({ dreamJson: userPreferences.dreamJson })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .limit(1);
  const parsed = DreamConfigSchema.safeParse(pref?.dreamJson);
  if (!parsed.success || !parsed.data.enabled) return;
  await syncDreamSchedule(userId, { ...parsed.data, timezone });
}

export async function enqueueWebhookRun(
  webhookId: string,
  payload: unknown,
): Promise<string | null> {
  const instance = boss;
  if (!instance) {
    // Fallback for single-node without queue: fire-and-forget.
    void runWebhookTask(webhookId, payload).catch(() => undefined);
    return null;
  }
  return instance.send(QUEUE_WEBHOOK, { webhookId, payload });
}

export async function enqueueApprovalResume(
  approvalId: string,
): Promise<string | null> {
  const instance = boss;
  let jobId: string | null = null;
  await queueApprovalResume(
    approvalId,
    async (id) => {
      if (!instance) return null;
      jobId = await instance.send(QUEUE_APPROVAL_RESUME, { approvalId: id });
      return jobId;
    },
    processApprovalResume,
  );
  return jobId;
}
