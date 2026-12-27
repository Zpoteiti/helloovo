import { and, count, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { backgroundTasks } from "../db/schema.js";
import type { PermissionMode, TriggerSource } from "@helloovo/shared";

export const MAX_BACKGROUND_TASKS_PER_CONVERSATION = 4;
export const MAX_BACKGROUND_TASKS_PER_USER = 8;
export const MAX_BACKGROUND_WAKEUP_DEPTH = 4;
export const BACKGROUND_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
export const BACKGROUND_EXEC_TIMEOUT_MS = 30 * 60 * 1000;

export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface ActiveBackgroundTaskHandle {
  taskId: string;
  conversationId: string;
  parentRunId: string | null;
  userId: string;
  abort: AbortController;
}

export interface BackgroundTaskNotice {
  taskId: string;
  kind: string;
  role: string;
  modelId?: string | null;
  status: BackgroundTaskStatus;
  steps: number;
  toolCallCount: number;
  summary: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}

const activeTasks = new Map<string, ActiveBackgroundTaskHandle>();
const pendingWakeupsByRun = new Map<string, BackgroundTaskNotice[]>();

export function registerBackgroundTask(handle: ActiveBackgroundTaskHandle): void {
  activeTasks.set(handle.taskId, handle);
}

export function unregisterBackgroundTask(taskId: string): void {
  activeTasks.delete(taskId);
}

export function countActiveBackgroundTasks(conversationId: string): number {
  let count = 0;
  for (const handle of activeTasks.values()) {
    if (handle.conversationId === conversationId) count += 1;
  }
  return count;
}

export async function reserveBackgroundTaskSlot(input: {
  taskId: string;
  conversationId: string;
  parentRunId: string | null;
  userId: string;
  kind: string;
  role: string;
  label: string;
  modelId?: string | null;
  provider?: string | null;
  targetDevice?: string | null;
  commandSummary?: string | null;
  remoteJobId?: string | null;
  permissionMode: PermissionMode;
  triggerSource: TriggerSource;
}): Promise<{ ok: true } | { ok: false; code: "task_limit_reached"; message: string }> {
  return db.transaction(async (tx) => {
    // Lock conversation and user keys in sorted order to avoid deadlocks across
    // parallel tool calls in one step and across multiple server replicas.
    const lockKeys = [
      `bg:conv:${input.conversationId}`,
      `bg:user:${input.userId}`,
    ].sort();
    for (const key of lockKeys) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
    }
    const [convCountRow] = await tx
      .select({ value: count() })
      .from(backgroundTasks)
      .where(
        and(
          eq(backgroundTasks.conversationId, input.conversationId),
          eq(backgroundTasks.status, "running"),
        ),
      );
    const convRunning = Number(convCountRow?.value ?? 0);
    if (convRunning >= MAX_BACKGROUND_TASKS_PER_CONVERSATION) {
      return {
        ok: false,
        code: "task_limit_reached",
        message: `Maximum ${MAX_BACKGROUND_TASKS_PER_CONVERSATION} concurrent background subagents reached for this conversation. Wait for one to finish or kill it via manage_task.`,
      };
    }
    const [userCountRow] = await tx
      .select({ value: count() })
      .from(backgroundTasks)
      .where(
        and(
          eq(backgroundTasks.userId, input.userId),
          eq(backgroundTasks.status, "running"),
        ),
      );
    const userRunning = Number(userCountRow?.value ?? 0);
    if (userRunning >= MAX_BACKGROUND_TASKS_PER_USER) {
      return {
        ok: false,
        code: "task_limit_reached",
        message: `Maximum ${MAX_BACKGROUND_TASKS_PER_USER} concurrent background subagents reached for your account. Wait for one to finish or kill it via manage_task.`,
      };
    }
    await tx.insert(backgroundTasks).values({
      id: input.taskId,
      conversationId: input.conversationId,
      parentRunId: input.parentRunId,
      userId: input.userId,
      kind: input.kind,
      role: input.role,
      label: input.label,
      modelId: input.modelId ?? null,
      provider: input.provider ?? null,
      targetDevice: input.targetDevice ?? null,
      commandSummary: input.commandSummary ?? null,
      remoteJobId: input.remoteJobId ?? null,
      permissionMode: input.permissionMode,
      triggerSource: input.triggerSource,
      status: "running",
    });
    return { ok: true };
  });
}

export async function cancelBackgroundTasksForParentRun(
  parentRunId: string,
  reason = "parent_run_cancelled",
): Promise<number> {
  const now = new Date();
  const updated = await db
    .update(backgroundTasks)
    .set({
      status: "cancelled",
      errorCode: reason,
      errorMessage: "Cancelled because parent run was cancelled",
      wakePending: false,
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(backgroundTasks.parentRunId, parentRunId),
        eq(backgroundTasks.status, "running"),
      ),
    )
    .returning({ id: backgroundTasks.id });
  let aborted = 0;
  for (const [taskId, handle] of [...activeTasks.entries()]) {
    if (handle.parentRunId !== parentRunId) continue;
    handle.abort.abort(new Error(reason));
    activeTasks.delete(taskId);
    aborted += 1;
  }
  return Math.max(updated.length, aborted);
}

/**
 * Pure helper counting consecutive background wakeup divider messages since
 * the most recent user message to bound automatic wakeup chains.
 */
export function countWakeupDepth(
  recentMessages: Array<{ role: string; partsJson?: unknown }>,
): number {
  let depth = 0;
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const msg = recentMessages[i]!;
    if (msg.role === "user") break;
    if (
      msg.role === "system_divider" &&
      Array.isArray(msg.partsJson) &&
      msg.partsJson.some(
        (part) =>
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "background-task-notice",
      )
    ) {
      depth += 1;
    }
  }
  return depth;
}

export function enqueueRunWakeup(runId: string, notice: BackgroundTaskNotice): void {
  const list = pendingWakeupsByRun.get(runId) ?? [];
  if (!list.some((item) => item.taskId === notice.taskId)) {
    list.push(notice);
    pendingWakeupsByRun.set(runId, list);
  }
}

export function drainRunWakeups(runId: string): BackgroundTaskNotice[] {
  const list = pendingWakeupsByRun.get(runId);
  if (!list || list.length === 0) return [];
  pendingWakeupsByRun.delete(runId);
  return list;
}

export function clearRunWakeups(runId: string): void {
  pendingWakeupsByRun.delete(runId);
}

export function formatBackgroundTaskNotice(notice: BackgroundTaskNotice): string {
  const attrs = [
    `id="${notice.taskId}"`,
    `kind="${notice.kind}"`,
    `role="${notice.role.replace(/"/g, "'")}"`,
    `status="${notice.status}"`,
    ...(notice.modelId ? [`model="${notice.modelId.replace(/"/g, "'")}"`] : []),
    `steps="${notice.steps}"`,
    `tool_calls="${notice.toolCallCount}"`,
  ].join(" ");
  const body =
    notice.status === "completed"
      ? notice.summary
      : notice.errorMessage
        ? `${notice.errorCode ? `[${notice.errorCode}] ` : ""}${notice.errorMessage}`
        : notice.summary || `Task ended with status: ${notice.status}`;
  return `<background_task_completed ${attrs}>\n${body}\n</background_task_completed>`;
}

export async function listBackgroundTasksForConversation(
  conversationId: string,
  userId: string,
  limit = 20,
) {
  return db
    .select()
    .from(backgroundTasks)
    .where(
      and(
        eq(backgroundTasks.conversationId, conversationId),
        eq(backgroundTasks.userId, userId),
      ),
    )
    .orderBy(desc(backgroundTasks.startedAt))
    .limit(Math.min(50, Math.max(1, limit)));
}

export async function getBackgroundTaskForUser(taskId: string, userId: string) {
  const [row] = await db
    .select()
    .from(backgroundTasks)
    .where(
      and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.userId, userId)),
    )
    .limit(1);
  return row ?? null;
}

export async function killBackgroundTask(
  taskId: string,
  userId: string,
  conversationId?: string,
): Promise<{
  ok: boolean;
  status?: BackgroundTaskStatus;
  alreadyFinished?: boolean;
  error?: { code: string; message: string };
}> {
  const row = await getBackgroundTaskForUser(taskId, userId);
  if (!row || (conversationId && row.conversationId !== conversationId)) {
    return {
      ok: false,
      error: { code: "not_found", message: `Background task not found: ${taskId}` },
    };
  }
  if (row.status !== "running") {
    return {
      ok: true,
      status: row.status as BackgroundTaskStatus,
      alreadyFinished: true,
    };
  }
  const now = new Date();
  await db
    .update(backgroundTasks)
    .set({
      status: "cancelled",
      errorCode: "cancelled",
      errorMessage: "Cancelled by user or parent agent",
      wakePending: false,
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")),
    );
  const handle = activeTasks.get(taskId);
  if (handle) {
    handle.abort.abort(new Error("cancelled"));
    activeTasks.delete(taskId);
  }
  return { ok: true, status: "cancelled" };
}

/**
 * Mark orphaned `running` background tasks as `interrupted`.
 * Pass `startup: true` on server boot to immediately mark all leftover rows.
 */
export async function reapStaleBackgroundTasks(
  options: { startup?: boolean; maxAgeMs?: number } = {},
): Promise<number> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - (options.maxAgeMs ?? 60_000));
  const conds = [eq(backgroundTasks.status, "running")];
  if (!options.startup) {
    conds.push(lt(backgroundTasks.startedAt, staleBefore));
  }
  const runningIds = [...activeTasks.keys()];
  if (!options.startup && runningIds.length > 0) {
    conds.push(...runningIds.map((id) => ne(backgroundTasks.id, id)));
  }
  const rows = await db
    .select({ id: backgroundTasks.id })
    .from(backgroundTasks)
    .where(and(...conds));
  if (rows.length === 0) return 0;
  const ids = rows.map((row) => row.id);
  const updated = await db
    .update(backgroundTasks)
    .set({
      status: "interrupted",
      errorCode: "reaped",
      errorMessage: "Server restarted while background task was running",
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(inArray(backgroundTasks.id, ids), eq(backgroundTasks.status, "running")),
    )
    .returning({ id: backgroundTasks.id });
  return updated.length;
}
