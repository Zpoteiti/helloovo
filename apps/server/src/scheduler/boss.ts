import { PgBoss } from "pg-boss";
import type { HeartbeatInterval } from "@helloovo/shared";
import { config } from "../config.js";
import { pool } from "../db/index.js";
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
} from "../agent/approval-resume.js";

export const QUEUE_REAPER = "ovo.reaper";
export const QUEUE_HEARTBEAT = "ovo.heartbeat";
export const QUEUE_DREAM = "ovo.dream";
export const QUEUE_CRON = "ovo.cron";
export const QUEUE_WEBHOOK = "ovo.webhook";
export const QUEUE_APPROVAL_RESUME = "ovo.approval_resume";

let boss: PgBoss | null = null;
let starting: Promise<{ started: boolean; reason?: string }> | null = null;

export function getBoss(): PgBoss | null {
  return boss;
}

export function isSchedulerStarted(): boolean {
  return boss !== null;
}

const HEARTBEAT_CRON: Record<Exclude<HeartbeatInterval, "off">, string> = {
  "30m": "*/30 * * * *",
  "1h": "0 * * * *",
  "2h": "0 */2 * * *",
  "6h": "0 */6 * * *",
};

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
  const key = `heartbeat:${userId}`;
  if (interval === "off") {
    await instance.unschedule(QUEUE_HEARTBEAT, key).catch(() => undefined);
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
  const key = `dream:${userId}`;
  if (!input.enabled) {
    await instance.unschedule(QUEUE_DREAM, key).catch(() => undefined);
    return;
  }
  const [hourRaw, minuteRaw] = input.timeOfDay.split(":");
  const hour = Math.min(23, Math.max(0, Number(hourRaw ?? 3)));
  const minute = Math.min(59, Math.max(0, Number(minuteRaw ?? 0)));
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
  try {
    await instance.schedule(
      QUEUE_CRON,
      input.cronExpression,
      { jobId: input.jobId },
      { key: `cron:${input.jobId}`, tz: input.timezone ?? "UTC" },
    );
    return true;
  } catch {
    return false;
  }
}

export async function unscheduleCron(jobId: string): Promise<void> {
  const instance = boss;
  if (!instance) return;
  await instance.unschedule(QUEUE_CRON, `cron:${jobId}`).catch(() => undefined);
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
