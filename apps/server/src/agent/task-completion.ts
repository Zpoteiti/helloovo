import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/index.js";
import { backgroundTasks } from "../db/schema.js";
import { cancelCronJobsOnTaskEvent } from "../scheduler/cron-service.js";
import { hasActiveVoiceCallAsync } from "../voice/registry.js";
import { hasActiveRunHandle } from "./active-runs.js";
import {
  enqueueRunWakeup,
  extractUtf8Tail,
  subagentTurnToken,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "./background-tasks.js";

interface TaskOwner {
  conversationId: string;
  runId: string | null;
  turnStartedAt?: Date;
  onBackgroundWakeup?: (conversationId: string) => Promise<void>;
}

export interface TaskOutcome {
  status: "completed" | "failed" | "cancelled";
  errorCode: string | null;
  errorMessage: string | null;
  resultSummary?: string | null;
  logPath?: string | null;
  steps?: number;
  toolCallCount?: number;
}

export interface CommandExit {
  exitCode?: number | null;
  status?: string;
  signal?: string | null;
  timedOut?: boolean;
}

/** A signalled child has a null exit code. Only an explicit zero means success. */
export function commandOutcome({ exitCode, status, signal, timedOut }: CommandExit): TaskOutcome {
  if (timedOut) return { status: "failed", errorCode: "timeout", errorMessage: "Background exec timed out" };
  if (status === "killed") return { status: "cancelled", errorCode: "cancelled", errorMessage: "Background exec was cancelled" };
  if (signal) return { status: "failed", errorCode: "signal", errorMessage: `Command terminated by ${signal}` };
  if (!Number.isInteger(exitCode)) return { status: "failed", errorCode: "missing_exit_code", errorMessage: "Command ended without an exit code" };
  return exitCode === 0
    ? { status: "completed", errorCode: null, errorMessage: null }
    : { status: "failed", errorCode: `exit_${exitCode}`, errorMessage: `Command exited with code ${exitCode}` };
}

/** Only the owner of the still-running turn can settle it and publish its result. */
export async function settleTask(
  owner: TaskOwner,
  taskId: string,
  outcome: TaskOutcome,
  delivery?: Pick<BackgroundTaskNotice, "kind" | "role" | "modelId" | "logTail">,
): Promise<void> {
  const { runId, conversationId, onBackgroundWakeup } = owner;
  const wakePending = Boolean(delivery) && outcome.status !== "cancelled";
  const now = new Date();
  const [settled] = await db
    .update(backgroundTasks)
    .set({ ...outcome, wakePending, notifyAt: null, finishedAt: now, updatedAt: now })
    .where(and(
      eq(backgroundTasks.id, taskId),
      eq(backgroundTasks.conversationId, conversationId),
      runId === null ? isNull(backgroundTasks.parentRunId) : eq(backgroundTasks.parentRunId, runId),
      owner.turnStartedAt && eq(backgroundTasks.startedAt, owner.turnStartedAt),
      eq(backgroundTasks.status, "running"),
    ))
    .returning({ id: backgroundTasks.id, userId: backgroundTasks.userId });
  if (!settled) return;
  await cancelCronJobsOnTaskEvent(settled.userId, {
    taskId: settled.id,
    eventType: outcome.status,
  }).catch((err) => {
    console.warn(`[tasks] cancel-on-task failed task=${settled.id} status=${outcome.status}`, err);
  });
  if (!wakePending || !delivery) return;

  if (runId && hasActiveRunHandle(runId)) {
    enqueueRunWakeup(runId, {
      taskId,
      ...(owner.turnStartedAt ? { turnToken: String(owner.turnStartedAt.getTime()) } : {}),
      ...delivery,
      status: outcome.status,
      steps: outcome.steps ?? 1,
      toolCallCount: outcome.toolCallCount ?? 1,
      summary: outcome.resultSummary ?? "",
      errorCode: outcome.errorCode,
      errorMessage: outcome.errorMessage,
      ...(outcome.logPath !== undefined ? { logPath: outcome.logPath } : {}),
    });
  } else if (onBackgroundWakeup && !(await hasActiveVoiceCallAsync(conversationId))) {
    // An active voice call claims wakePending via /notices instead.
    await onBackgroundWakeup(conversationId).catch((err) =>
      console.warn(`[tasks] wakeup failed task=${taskId}`, err),
    );
  }
}

/** Chat steps and idle wakeups must compete for exactly the same pending rows. */
export function claimTaskCompletions(conversationId: string, userId?: string) {
  return db
    .update(backgroundTasks)
    .set({ wakePending: false, updatedAt: new Date() })
    .where(and(
      eq(backgroundTasks.conversationId, conversationId),
      userId ? eq(backgroundTasks.userId, userId) : undefined,
      eq(backgroundTasks.wakePending, true),
      inArray(backgroundTasks.status, ["completed", "failed", "cancelled", "interrupted"]),
    ))
    .returning();
}

export function taskCompletionNotice(row: typeof backgroundTasks.$inferSelect): BackgroundTaskNotice {
  return {
    taskId: row.id,
    turnToken: subagentTurnToken(row),
    kind: row.kind,
    role: row.role ?? "Subagent",
    modelId: row.modelId,
    status: row.status as BackgroundTaskStatus,
    logPath: row.logPath ?? null,
    logTail: row.resultSummary ? extractUtf8Tail(row.resultSummary) : null,
    steps: row.steps,
    toolCallCount: row.toolCallCount,
    summary: row.resultSummary ?? "",
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
  };
}

/** Memory and storage can deliver the same completion on different steps. */
export function freshTaskNotices(notices: BackgroundTaskNotice[], seen: Set<string>) {
  return notices.filter((notice) => {
    const key = `${notice.taskId}:${notice.turnToken ?? ""}:${notice.noticeKind ?? "completed"}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
