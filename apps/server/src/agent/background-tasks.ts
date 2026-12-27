import { and, count, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { backgroundTasks } from "../db/schema.js";
import {
  REDIS_CHANNELS,
  getRedisClient,
  isRedisEnabled,
  publishJson,
  registerHeartbeatCallback,
  subscribeJson,
} from "../infra/redis.js";
import type { PermissionMode, TriggerSource } from "@helloovo/shared";

export const MAX_BACKGROUND_TASKS_PER_CONVERSATION = 4;
export const MAX_BACKGROUND_TASKS_PER_USER = 8;
export const MAX_BACKGROUND_WAKEUP_DEPTH = 4;
export const BACKGROUND_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
export const BACKGROUND_EXEC_TIMEOUT_MS = 30 * 60 * 1000;
const TASK_ALIVE_TTL_SECONDS = 45;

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
const pendingSteersByTask = new Map<string, string[]>();
let unregisterTaskHeartbeat: (() => void) | null = null;
let unsubscribeKillTask: (() => void) | null = null;
let unsubscribeSteerTask: (() => void) | null = null;

function taskAliveKey(taskId: string): string {
  return `ovo:task:${taskId}:alive`;
}

async function mirrorTaskAliveToRedis(taskId: string): Promise<void> {
  const cmd = getRedisClient();
  if (!cmd) return;
  try {
    await cmd.set(taskAliveKey(taskId), String(Date.now()), "EX", TASK_ALIVE_TTL_SECONDS);
  } catch {
    // Best-effort heartbeat; next tick retries.
  }
}

async function removeTaskAliveFromRedis(taskId: string): Promise<void> {
  const cmd = getRedisClient();
  if (!cmd) return;
  try {
    await cmd.del(taskAliveKey(taskId));
  } catch {
    // Best-effort cleanup; TTL expires orphaned keys.
  }
}

export function initBackgroundTasksCluster(): void {
  unregisterTaskHeartbeat?.();
  unsubscribeKillTask?.();
  unsubscribeSteerTask?.();

  unregisterTaskHeartbeat = registerHeartbeatCallback(async () => {
    if (!isRedisEnabled()) return;
    await Promise.all([...activeTasks.keys()].map((id) => mirrorTaskAliveToRedis(id)));
  });

  unsubscribeKillTask = subscribeJson(REDIS_CHANNELS.CTRL_KILL_TASK, (payload) => {
    const taskId = (payload as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId !== "string" || !taskId) return;
    const handle = activeTasks.get(taskId);
    if (!handle) return;
    handle.abort.abort(new Error("cancelled"));
    activeTasks.delete(taskId);
    void removeTaskAliveFromRedis(taskId);
  });

  unsubscribeSteerTask = subscribeJson(REDIS_CHANNELS.CTRL_STEER_TASK, (payload) => {
    const msg = payload as { taskId?: unknown; message?: unknown } | null;
    if (!msg || typeof msg.taskId !== "string" || typeof msg.message !== "string") return;
    if (!activeTasks.has(msg.taskId)) return;
    enqueueSubagentSteer(msg.taskId, msg.message);
  });
}

export function enqueueSubagentSteer(taskId: string, message: string): number {
  const trimmed = message.trim();
  if (!trimmed) return pendingSteersByTask.get(taskId)?.length ?? 0;
  const list = pendingSteersByTask.get(taskId) ?? [];
  list.push(trimmed);
  pendingSteersByTask.set(taskId, list);
  return list.length;
}

export function drainSubagentSteers(taskId: string): string[] {
  const list = pendingSteersByTask.get(taskId);
  if (!list || list.length === 0) return [];
  pendingSteersByTask.delete(taskId);
  return list;
}

export function clearSubagentSteers(taskId: string): void {
  pendingSteersByTask.delete(taskId);
}

export function countSubagentSteers(taskId: string): number {
  return pendingSteersByTask.get(taskId)?.length ?? 0;
}

export function registerBackgroundTask(handle: ActiveBackgroundTaskHandle): void {
  activeTasks.set(handle.taskId, handle);
  if (isRedisEnabled()) {
    void mirrorTaskAliveToRedis(handle.taskId);
  }
}

export function unregisterBackgroundTask(taskId: string): void {
  activeTasks.delete(taskId);
  pendingSteersByTask.delete(taskId);
  if (isRedisEnabled()) {
    void removeTaskAliveFromRedis(taskId);
  }
}

export function hasActiveBackgroundTask(taskId: string): boolean {
  return activeTasks.has(taskId);
}

export async function hasActiveBackgroundTaskAsync(taskId: string): Promise<boolean> {
  if (activeTasks.has(taskId)) return true;
  const cmd = getRedisClient();
  if (!cmd) return false;
  try {
    return (await cmd.exists(taskAliveKey(taskId))) > 0;
  } catch {
    return false;
  }
}

export async function sendSteerToBackgroundTaskAsync(
  taskId: string,
  message: string,
): Promise<number> {
  if (activeTasks.has(taskId)) {
    return enqueueSubagentSteer(taskId, message);
  }
  const trimmed = message.trim();
  if (!trimmed || !isRedisEnabled()) return 0;
  await publishJson(REDIS_CHANNELS.CTRL_STEER_TASK, { taskId, message: trimmed });
  return 1;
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
  subagentConversationId?: string | null;
  credentialId?: string | null;
  reasoning?: string | null;
  systemInstructions?: string | null;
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
      subagentConversationId: input.subagentConversationId ?? null,
      credentialId: input.credentialId ?? null,
      reasoning: input.reasoning ?? null,
      systemInstructions: input.systemInstructions ?? null,
      permissionMode: input.permissionMode,
      triggerSource: input.triggerSource,
      status: "running",
    });
    return { ok: true };
  });
}

export type ResumeSlotResult =
  | { ok: true; task: typeof backgroundTasks.$inferSelect }
  | {
      ok: false;
      code:
        | "not_found"
        | "invalid_kind"
        | "already_running"
        | "no_session"
        | "task_limit_reached";
      message: string;
    };

/**
 * Atomically claim a finished subagent task slot and transition the SAME
 * `taskId` back to `running`, guarded by the same advisory locks and
 * concurrency limits as `reserveBackgroundTaskSlot`.
 */
export async function reserveSubagentResumeSlot(
  input: {
    taskId: string;
    userId: string;
    conversationId: string;
    parentRunId: string | null;
    permissionMode: PermissionMode;
    triggerSource: TriggerSource;
    modelId?: string | null;
    provider?: string | null;
    credentialId?: string | null;
    reasoning?: string | null;
  },
  database: Pick<typeof db, "transaction"> = db,
): Promise<ResumeSlotResult> {
  return database.transaction(async (tx) => {
    const lockKeys = [
      `bg:conv:${input.conversationId}`,
      `bg:user:${input.userId}`,
    ].sort();
    for (const key of lockKeys) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
    }
    const [existing] = await tx
      .select()
      .from(backgroundTasks)
      .where(
        and(
          eq(backgroundTasks.id, input.taskId),
          eq(backgroundTasks.userId, input.userId),
          eq(backgroundTasks.conversationId, input.conversationId),
        ),
      )
      .limit(1);
    if (!existing) {
      return {
        ok: false,
        code: "not_found",
        message: `Background task not found: ${input.taskId}`,
      };
    }
    if (existing.kind !== "subagent") {
      return {
        ok: false,
        code: "invalid_kind",
        message: `Task ${input.taskId} is not a resumable subagent`,
      };
    }
    if (existing.status === "running") {
      return {
        ok: false,
        code: "already_running",
        message: `Subagent ${input.taskId} is currently running`,
      };
    }
    if (!existing.subagentConversationId) {
      return {
        ok: false,
        code: "no_session",
        message: `Subagent ${input.taskId} has no saved session history to resume`,
      };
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
    if (Number(convCountRow?.value ?? 0) >= MAX_BACKGROUND_TASKS_PER_CONVERSATION) {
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
    if (Number(userCountRow?.value ?? 0) >= MAX_BACKGROUND_TASKS_PER_USER) {
      return {
        ok: false,
        code: "task_limit_reached",
        message: `Maximum ${MAX_BACKGROUND_TASKS_PER_USER} concurrent background subagents reached for your account. Wait for one to finish or kill it via manage_task.`,
      };
    }
    const now = new Date();
    const [updated] = await tx
      .update(backgroundTasks)
      .set({
        parentRunId: input.parentRunId,
        permissionMode: input.permissionMode,
        triggerSource: input.triggerSource,
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
        ...(input.provider !== undefined ? { provider: input.provider } : {}),
        ...(input.credentialId !== undefined ? { credentialId: input.credentialId } : {}),
        ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
        status: "running",
        errorCode: null,
        errorMessage: null,
        wakePending: false,
        finishedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(backgroundTasks.id, input.taskId),
          ne(backgroundTasks.status, "running"),
        ),
      )
      .returning();
    if (!updated) {
      return {
        ok: false,
        code: "already_running",
        message: `Subagent ${input.taskId} is currently running`,
      };
    }
    return { ok: true, task: updated };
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
  const abortedLocalIds = new Set<string>();
  for (const [taskId, handle] of [...activeTasks.entries()]) {
    if (handle.parentRunId !== parentRunId) continue;
    handle.abort.abort(new Error(reason));
    activeTasks.delete(taskId);
    abortedLocalIds.add(taskId);
    if (isRedisEnabled()) {
      void removeTaskAliveFromRedis(taskId);
    }
    aborted += 1;
  }
  if (isRedisEnabled()) {
    for (const row of updated) {
      if (!abortedLocalIds.has(row.id)) {
        void publishJson(REDIS_CHANNELS.CTRL_KILL_TASK, { taskId: row.id });
      }
    }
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
    if (isRedisEnabled()) {
      void removeTaskAliveFromRedis(taskId);
    }
  } else if (isRedisEnabled()) {
    await publishJson(REDIS_CHANNELS.CTRL_KILL_TASK, { taskId });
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
  let ids = rows.map((row) => row.id);
  const cmd = !options.startup ? getRedisClient() : null;
  if (cmd && ids.length > 0) {
    try {
      const aliveValues = await cmd.mget(...ids.map(taskAliveKey));
      ids = ids.filter((_, idx) => aliveValues[idx] === null || aliveValues[idx] === undefined);
    } catch {
      // Transient Redis error: skip reaping so healthy remote tasks are not interrupted.
      return 0;
    }
    if (ids.length === 0) return 0;
  }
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
