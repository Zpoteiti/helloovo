import { and, desc, eq, inArray, lt, ne } from "drizzle-orm";
import { db } from "../db/index.js";
import { backgroundTasks } from "../db/schema.js";

export const MAX_BACKGROUND_TASKS_PER_CONVERSATION = 4;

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

export function hasActiveBackgroundTask(taskId: string): boolean {
  return activeTasks.has(taskId);
}

export function countActiveBackgroundTasks(conversationId: string): number {
  let count = 0;
  for (const handle of activeTasks.values()) {
    if (handle.conversationId === conversationId) count += 1;
  }
  return count;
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
