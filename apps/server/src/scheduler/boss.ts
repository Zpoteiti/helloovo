import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { PgBoss, fromDrizzle } from "pg-boss";
import { DreamConfigSchema, HeartbeatConfigSchema, type DreamConfig, type HeartbeatConfig, type HeartbeatInterval } from "@helloovo/shared";
import { config } from "../config.js";
import { db, pool, type DbSession } from "../db/index.js";
import { SchedulerUnavailable } from "./automation-helpers.js";
import { automationJobs, userPreferences } from "../db/schema.js";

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
    if (hbParsed.success) {
      await syncHeartbeatSchedule(pref.userId, hbParsed.data.interval).catch((err) => {
        console.warn(`[scheduler] resync heartbeat failed user=${pref.userId}`, err);
      });
    }
    const dreamParsed = DreamConfigSchema.safeParse(pref.dreamJson);
    if (dreamParsed.success) {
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
      enabled: automationJobs.enabled,
      cronExpression: automationJobs.cronExpression,
      timezone: automationJobs.timezone,
    })
    .from(automationJobs)
    .where(eq(automationJobs.kind, "cron"));

  for (const cron of crons) {
    if (!cron.enabled || !cron.cronExpression) {
      const removed = await unscheduleCron(cron.id);
      if (!removed) {
        console.warn(`[scheduler] resync unschedule disabled cron failed jobId=${cron.id}`);
      }
      continue;
    }
    const synced = await syncCronSchedule({
      jobId: cron.id,
      cronExpression: cron.cronExpression,
      timezone: cron.timezone,
    });
    if (!synced) {
      console.warn(`[scheduler] resync cron failed jobId=${cron.id}`);
    }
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
        if (jobs.length === 0) return;
        const [{ runReaperTask }, { recoverWaitingApprovals }] = await Promise.all([
          import("./tasks.js"),
          import("../agent/approval-resume.js"),
        ]);
        for (const _job of jobs) {
          await runReaperTask();
          await recoverWaitingApprovals(enqueueApprovalResume);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_HEARTBEAT, async (jobs) => {
        if (jobs.length === 0) return;
        const { runHeartbeatTask } = await import("./tasks.js");
        for (const job of jobs) {
          const data = (job.data ?? {}) as { userId?: string };
          if (data.userId) await runHeartbeatTask(data.userId);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_DREAM, async (jobs) => {
        if (jobs.length === 0) return;
        const { runDreamTask } = await import("./tasks.js");
        for (const job of jobs) {
          const data = (job.data ?? {}) as { userId?: string };
          if (data.userId) await runDreamTask(data.userId);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_CRON, async (jobs) => {
        if (jobs.length === 0) return;
        const { runCronTask } = await import("./tasks.js");
        for (const job of jobs) {
          const data = (job.data ?? {}) as { jobId?: string };
          if (data.jobId) await runCronTask(data.jobId);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_WEBHOOK, async (jobs) => {
        if (jobs.length === 0) return;
        const { runWebhookTask } = await import("./tasks.js");
        for (const job of jobs) {
          const data = (job.data ?? {}) as { webhookId?: string; payload?: unknown };
          if (data.webhookId) await runWebhookTask(data.webhookId, data.payload);
        }
      });
      await instance.work<Record<string, unknown>>(QUEUE_APPROVAL_RESUME, async (jobs) => {
        if (jobs.length === 0) return;
        const { processApprovalResume } = await import("../agent/approval-resume.js");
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

async function personalSchedule(
  name: string, key: string, userId: string, cron?: string, timezone?: string, tx?: DbSession,
) {
  if (!boss) throw new SchedulerUnavailable();
  const connection = tx ? { db: fromDrizzle(tx, sql) } : undefined;
  try {
    if (cron) await boss.schedule(name, cron, { userId }, { key, ...(timezone && { tz: timezone }), ...connection });
    else if (connection) await boss.unschedule(name, key, connection);
    else await boss.unschedule(name, key);
  } catch (cause) {
    console.warn("[scheduler] could not synchronize " + name, cause);
    throw new SchedulerUnavailable();
  }
}

export function syncHeartbeatSchedule(userId: string, interval: HeartbeatInterval, tx?: DbSession) {
  return personalSchedule(QUEUE_HEARTBEAT, heartbeatScheduleKey(userId), userId,
    interval === "off" ? undefined : HEARTBEAT_CRON[interval], undefined, tx);
}

export function syncDreamSchedule(
  userId: string, input: { enabled: boolean; timeOfDay: string; timezone?: string }, tx?: DbSession,
) {
  const [hour, minute] = input.timeOfDay.split(":").map(Number);
  return personalSchedule(QUEUE_DREAM, dreamScheduleKey(userId), userId,
    input.enabled ? `${minute} ${hour} * * *` : undefined, input.timezone || "UTC", tx);
}

export async function setPersonalSchedule(userId: string, config: HeartbeatConfig | DreamConfig) {
  await db.transaction(async tx => {
    const value = "interval" in config ? { heartbeatJson: config } : { dreamJson: config };
    const [pref] = await tx.insert(userPreferences).values({ userId, ...value })
      .onConflictDoUpdate({ target: userPreferences.userId, set: { ...value, updatedAt: new Date() } })
      .returning({ timezone: userPreferences.timezone });
    if ("interval" in config) await syncHeartbeatSchedule(userId, config.interval, tx);
    else await syncDreamSchedule(userId, { ...config, timezone: pref?.timezone ?? "UTC" }, tx);
  });
}

export async function syncCronSchedule(input: {
  jobId: string;
  cronExpression: string;
  timezone?: string;
}, tx?: DbSession): Promise<boolean> {
  const instance = boss;
  const key = cronScheduleKey(input.jobId);
  if (!instance) {
    console.warn(`[scheduler] scheduler unavailable; cannot schedule cron key=${key}`);
    return false;
  }
  try {
    await instance.schedule(
      QUEUE_CRON,
      input.cronExpression,
      { jobId: input.jobId },
      { key, tz: input.timezone ?? "UTC", ...(tx && { db: fromDrizzle(tx, sql) }) },
    );
    return true;
  } catch (err) {
    console.warn(`[scheduler] schedule cron failed key=${key} expr=${input.cronExpression}`, err);
    return false;
  }
}

export async function unscheduleCron(jobId: string, tx?: DbSession): Promise<boolean> {
  const instance = boss;
  const key = cronScheduleKey(jobId);
  if (!instance) {
    console.warn(`[scheduler] scheduler unavailable; cannot unschedule cron key=${key}`);
    return false;
  }
  try {
    if (tx) await instance.unschedule(QUEUE_CRON, key, { db: fromDrizzle(tx, sql) });
    else await instance.unschedule(QUEUE_CRON, key);
    return true;
  } catch (err) {
    console.warn(`[scheduler] unschedule cron failed key=${key}`, err);
    return false;
  }
}

export async function resyncDreamForUserTimezone(
  userId: string,
  timezone: string,
  tx: DbSession,
): Promise<void> {
  const [pref] = await tx
    .select({ dreamJson: userPreferences.dreamJson })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .limit(1);
  const parsed = DreamConfigSchema.safeParse(pref?.dreamJson);
  if (!parsed.success || !parsed.data.enabled) return;
  await syncDreamSchedule(userId, { ...parsed.data, timezone }, tx);
}

export async function enqueueWebhookRun(
  webhookId: string,
  payload: unknown,
): Promise<string | null> {
  const instance = boss;
  if (!instance) {
    console.warn(`[scheduler] webhook rejected; scheduler unavailable webhookId=${webhookId}`);
    return null;
  }
  return instance.send(QUEUE_WEBHOOK, { webhookId, payload });
}

export async function enqueueApprovalResume(
  approvalId: string,
): Promise<string | null> {
  const { processApprovalResume, queueApprovalResume } = await import(
    "../agent/approval-resume.js"
  );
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
