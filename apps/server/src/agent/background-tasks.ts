import { and, count, desc, eq, inArray, lt, lte, ne, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { backgroundTasks } from "../db/schema.js";
import {
  REDIS_CHANNELS,
  getRedisClient,
  publishJson,
  registerHeartbeatCallback,
  subscribeJson,
} from "../infra/redis.js";
import { hasActiveRunHandle } from "./active-runs.js";
import { SANDBOX_DEFAULT_MOUNT_PATH } from "./sandbox-sync.js";
import type { PermissionMode, TriggerSource } from "@helloovo/shared";

export const MAX_BACKGROUND_TASKS_PER_CONVERSATION = 4;
export const MAX_BACKGROUND_TASKS_PER_USER = 8;
export const MAX_BACKGROUND_WAKEUP_DEPTH = 4;
export const BACKGROUND_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
export const BACKGROUND_EXEC_TIMEOUT_MS = 30 * 60 * 1000;
export const MIN_NOTIFY_AFTER_SECONDS = 10;
export const MAX_NOTIFY_AFTER_SECONDS = 3600;
export const BG_EXEC_LOG_PREVIEW_BYTES = 8000;
export const BG_EXEC_LOG_TAIL_BYTES = 1000;
const BG_EXEC_LOG_TAIL_ATTR_BYTES = 400;
const TASK_ALIVE_TTL_SECONDS = 45;

export function clampNotifyAfterSeconds(seconds?: number | null): number | null {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  return Math.min(
    MAX_NOTIFY_AFTER_SECONDS,
    Math.max(MIN_NOTIFY_AFTER_SECONDS, Math.round(seconds)),
  );
}

export function backgroundExecLogRelPath(taskId: string): string {
  return `.offload/bg-${taskId}.log`;
}

export function backgroundExecWorkspaceLogPath(taskId: string): string {
  return `${SANDBOX_DEFAULT_MOUNT_PATH}/${backgroundExecLogRelPath(taskId)}`;
}

/**
 * Return a UTF-8-safe tail snippet capped at `maxBytes`, advancing past any
 * leading continuation bytes and snapping to a newline when near the start.
 */
export function extractUtf8Tail(text: string, maxBytes = BG_EXEC_LOG_TAIL_BYTES): string {
  if (!text) return "";
  const limit = Math.max(1, maxBytes);
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= limit) return text;
  let start = buf.byteLength - limit;
  while (start < buf.byteLength && (buf[start]! & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  const nextLine = buf.indexOf(10, start);
  if (
    nextLine !== -1 &&
    nextLine + 1 < buf.byteLength &&
    nextLine + 1 - start < (buf.byteLength - start) / 2
  ) {
    start = nextLine + 1;
  }
  return buf.subarray(start).toString("utf8");
}

function sanitizeXmlAttr(value: string, maxBytes?: number): string {
  const collapsed = value.replace(/"/g, "'").replace(/\r?\n/g, "\\n");
  if (maxBytes && Buffer.byteLength(collapsed, "utf8") > maxBytes) {
    return extractUtf8Tail(collapsed, maxBytes);
  }
  return collapsed;
}

export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type BackgroundTaskNoticeKind = "completed" | "progress";

export type KillTaskOutcome = "cancelled" | "already_finished" | "not_found";

export interface KillBackgroundTaskResult {
  ok: boolean;
  outcome: KillTaskOutcome;
  status?: BackgroundTaskStatus;
  alreadyFinished?: boolean;
  quiet?: boolean;
  error?: { code: string; message: string };
}

export interface ActiveBackgroundTaskHandle {
  taskId: string;
  conversationId: string;
  parentRunId: string | null;
  userId: string;
  abort: AbortController;
  getLogTail?: () => string | null | undefined;
  notifyTimer?: ReturnType<typeof setTimeout> | null;
}

export interface BackgroundTaskNotice {
  taskId: string;
  kind: string;
  role: string;
  modelId?: string | null;
  status: BackgroundTaskStatus;
  noticeKind?: BackgroundTaskNoticeKind;
  elapsedSeconds?: number;
  logPath?: string | null;
  logTail?: string | null;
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

export function taskTailKey(taskId: string): string {
  return `ovo:task:${taskId}:tail`;
}

async function mirrorTaskAliveToRedis(taskId: string): Promise<void> {
  try {
    const client = getRedisClient();
    await client.set(taskAliveKey(taskId), String(Date.now()), "EX", TASK_ALIVE_TTL_SECONDS);
    const tail = getActiveBackgroundTaskLogTail(taskId);
    if (tail) {
      await client.set(
        taskTailKey(taskId),
        extractUtf8Tail(tail, 2000),
        "EX",
        TASK_ALIVE_TTL_SECONDS,
      );
    }
  } catch {
    // Best-effort heartbeat; next tick retries.
  }
}

async function removeTaskAliveFromRedis(taskId: string): Promise<void> {
  try {
    await getRedisClient().del(taskAliveKey(taskId), taskTailKey(taskId));
  } catch {
    // Best-effort cleanup; TTL expires orphaned keys.
  }
}

export function initBackgroundTasksCluster(): void {
  unregisterTaskHeartbeat?.();
  unsubscribeKillTask?.();
  unsubscribeSteerTask?.();

  unregisterTaskHeartbeat = registerHeartbeatCallback(async () => {
    await Promise.all([...activeTasks.keys()].map((id) => mirrorTaskAliveToRedis(id)));
    await checkDueBackgroundTaskNotifications().catch((err) => { console.warn("[tasks] due notification check failed", err); return 0; });
  });

  unsubscribeKillTask = subscribeJson(REDIS_CHANNELS.CTRL_KILL_TASK, (payload) => {
    const taskId = (payload as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId !== "string" || !taskId) return;
    const handle = activeTasks.get(taskId);
    if (!handle) return;
    if (handle.notifyTimer) {
      clearTimeout(handle.notifyTimer);
      handle.notifyTimer = null;
    }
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
  void mirrorTaskAliveToRedis(handle.taskId);
}

export function setBackgroundTaskNotifyTimer(
  taskId: string,
  timer: ReturnType<typeof setTimeout> | null,
): void {
  const handle = activeTasks.get(taskId);
  if (!handle) {
    if (timer) clearTimeout(timer);
    return;
  }
  if (handle.notifyTimer) clearTimeout(handle.notifyTimer);
  handle.notifyTimer = timer;
}

export function getActiveBackgroundTaskLogTail(taskId: string): string | null {
  const handle = activeTasks.get(taskId);
  if (!handle?.getLogTail) return null;
  try {
    const tail = handle.getLogTail();
    return typeof tail === "string" && tail.length > 0 ? tail : null;
  } catch {
    return null;
  }
}

export async function getActiveBackgroundTaskLogTailAsync(taskId: string): Promise<string | null> {
  const local = getActiveBackgroundTaskLogTail(taskId);
  if (local) return local;
  try {
    const remote = await getRedisClient().get(taskTailKey(taskId));
    return typeof remote === "string" && remote.length > 0 ? remote : null;
  } catch {
    return null;
  }
}

export function unregisterBackgroundTask(taskId: string): void {
  const handle = activeTasks.get(taskId);
  if (handle?.notifyTimer) {
    clearTimeout(handle.notifyTimer);
    handle.notifyTimer = null;
  }
  activeTasks.delete(taskId);
  pendingSteersByTask.delete(taskId);
  void removeTaskAliveFromRedis(taskId);
}

export function hasActiveBackgroundTask(taskId: string): boolean {
  return activeTasks.has(taskId);
}

export async function hasActiveBackgroundTaskAsync(taskId: string): Promise<boolean> {
  if (activeTasks.has(taskId)) return true;
  try {
    return (await getRedisClient().exists(taskAliveKey(taskId))) > 0;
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
  if (!trimmed) return 0;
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

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockTaskSlots(
  tx: DbTransaction,
  conversationId: string,
  userId: string,
): Promise<void> {
  // Lock conversation and user keys in sorted order to avoid deadlocks across
  // parallel tool calls in one step and across multiple server replicas.
  const lockKeys = [`bg:conv:${conversationId}`, `bg:user:${userId}`].sort();
  for (const key of lockKeys) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
  }
}

async function checkTaskSlotLimits(
  tx: DbTransaction,
  conversationId: string,
  userId: string,
): Promise<{ ok: true } | { ok: false; code: "task_limit_reached"; message: string }> {
  const [convCountRow] = await tx
    .select({ value: count() })
    .from(backgroundTasks)
    .where(
      and(
        eq(backgroundTasks.conversationId, conversationId),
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
        eq(backgroundTasks.userId, userId),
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
  return { ok: true };
}

async function lockAndCheckTaskSlots(
  tx: DbTransaction,
  conversationId: string,
  userId: string,
): Promise<{ ok: true } | { ok: false; code: "task_limit_reached"; message: string }> {
  await lockTaskSlots(tx, conversationId, userId);
  return checkTaskSlotLimits(tx, conversationId, userId);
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
  logPath?: string | null;
  notifyAt?: Date | null;
  permissionMode: PermissionMode;
  triggerSource: TriggerSource;
}): Promise<{ ok: true } | { ok: false; code: "task_limit_reached"; message: string }> {
  return db.transaction(async (tx) => {
    const slot = await lockAndCheckTaskSlots(tx, input.conversationId, input.userId);
    if (!slot.ok) return slot;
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
      logPath: input.logPath ?? null,
      notifyAt: input.notifyAt ?? null,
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
    await lockTaskSlots(tx, input.conversationId, input.userId);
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
    const slot = await checkTaskSlotLimits(tx, input.conversationId, input.userId);
    if (!slot.ok) return slot;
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
        notifyAt: null,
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
      notifyAt: null,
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
    if (handle.notifyTimer) {
      clearTimeout(handle.notifyTimer);
      handle.notifyTimer = null;
    }
    handle.abort.abort(new Error(reason));
    activeTasks.delete(taskId);
    abortedLocalIds.add(taskId);
    removeTaskWakeupsEverywhere(taskId);
    void removeTaskAliveFromRedis(taskId);
    aborted += 1;
  }
  for (const row of updated) {
    removeTaskWakeupsEverywhere(row.id);
    if (!abortedLocalIds.has(row.id)) {
      void publishJson(REDIS_CHANNELS.CTRL_KILL_TASK, { taskId: row.id });
    }
  }
  return Math.max(updated.length, aborted);
}

/**
 * Pure helper counting active `system_divider` messages matching `partType`
 * since the most recent active user message (bounds wakeup/restart loops).
 */
export function countDividerSinceLastUser(
  recentMessages: ReadonlyArray<{
    role: string;
    partsJson?: unknown;
    supersededBySeq?: number | null;
  }>,
  partType: string,
): number {
  let depth = 0;
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const msg = recentMessages[i]!;
    if (msg.supersededBySeq !== null && msg.supersededBySeq !== undefined) continue;
    if (msg.role === "user") break;
    if (
      msg.role === "system_divider" &&
      Array.isArray(msg.partsJson) &&
      msg.partsJson.some(
        (part) =>
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === partType,
      )
    ) {
      depth += 1;
    }
  }
  return depth;
}

export function countWakeupDepth(
  recentMessages: Array<{ role: string; partsJson?: unknown; supersededBySeq?: number | null }>,
): number {
  return countDividerSinceLastUser(recentMessages, "background-task-notice");
}

export function buildBackgroundTaskNoticeParts(
  notices: ReadonlyArray<BackgroundTaskNotice>,
) {
  return notices.map((item) => ({
    type: "background-task-notice",
    noticeKind: item.noticeKind ?? "completed",
    taskId: item.taskId,
    kind: item.kind,
    role: item.role,
    modelId: item.modelId ?? null,
    status: item.status,
    elapsedSeconds: item.elapsedSeconds ?? null,
    logPath: item.logPath ?? null,
    logTail: item.logTail ?? null,
    steps: item.steps,
    toolCallCount: item.toolCallCount,
    summary: item.summary.slice(0, 300),
    errorMessage: item.errorMessage ?? null,
    text: formatBackgroundTaskNotice(item),
  }));
}

export function enqueueRunWakeup(runId: string, notice: BackgroundTaskNotice): void {
  const incomingKind = notice.noticeKind ?? "completed";
  const list = pendingWakeupsByRun.get(runId) ?? [];
  if (incomingKind === "completed") {
    const filtered = list.filter(
      (item) => !(item.taskId === notice.taskId && (item.noticeKind ?? "completed") === "progress"),
    );
    if (!filtered.some((item) => item.taskId === notice.taskId && (item.noticeKind ?? "completed") === "completed")) {
      filtered.push(notice);
    }
    pendingWakeupsByRun.set(runId, filtered);
    return;
  }
  if (list.some((item) => item.taskId === notice.taskId)) {
    return;
  }
  list.push(notice);
  pendingWakeupsByRun.set(runId, list);
}

export function removeTaskWakeupsEverywhere(taskId: string): number {
  let removed = 0;
  for (const [runId, list] of [...pendingWakeupsByRun.entries()]) {
    const next = list.filter((item) => item.taskId !== taskId);
    removed += list.length - next.length;
    if (next.length === 0) {
      pendingWakeupsByRun.delete(runId);
    } else if (next.length !== list.length) {
      pendingWakeupsByRun.set(runId, next);
    }
  }
  return removed;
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

export function formatBackgroundTaskProgressNotice(
  notice: BackgroundTaskNotice,
): string {
  const elapsed =
    typeof notice.elapsedSeconds === "number"
      ? Math.max(0, Math.round(notice.elapsedSeconds))
      : undefined;
  const tail = notice.logTail ? extractUtf8Tail(notice.logTail, BG_EXEC_LOG_TAIL_BYTES) : "";
  const attrs = [
    `task_id="${sanitizeXmlAttr(notice.taskId)}"`,
    `kind="${sanitizeXmlAttr(notice.kind)}"`,
    ...(elapsed !== undefined ? [`elapsed_seconds="${elapsed}"`] : []),
    ...(notice.logPath ? [`log_path="${sanitizeXmlAttr(notice.logPath)}"`] : []),
    `log_tail="${sanitizeXmlAttr(tail, BG_EXEC_LOG_TAIL_ATTR_BYTES)}"`,
  ].join(" ");
  const bodyLines = [
    `Task is still running${elapsed !== undefined ? ` (${elapsed}s elapsed)` : ""}.`,
    ...(notice.logPath ? [`Log: ${notice.logPath}`] : []),
    ...(tail ? [`Recent output:\n${tail}`] : []),
  ];
  return `<background_task_progress ${attrs}>\n${bodyLines.join("\n")}\n</background_task_progress>`;
}

export function formatBackgroundTaskNotice(notice: BackgroundTaskNotice): string {
  if (notice.noticeKind === "progress") {
    return formatBackgroundTaskProgressNotice(notice);
  }
  const attrs = [
    `id="${notice.taskId}"`,
    `kind="${notice.kind}"`,
    `role="${notice.role.replace(/"/g, "'")}"`,
    `status="${notice.status}"`,
    ...(notice.modelId ? [`model="${notice.modelId.replace(/"/g, "'")}"`] : []),
    ...(notice.logPath ? [`log_path="${sanitizeXmlAttr(notice.logPath)}"`] : []),
    `steps="${notice.steps}"`,
    `tool_calls="${notice.toolCallCount}"`,
  ].join(" ");
  const tail = notice.logTail ? extractUtf8Tail(notice.logTail, BG_EXEC_LOG_TAIL_BYTES) : "";
  let body =
    notice.status === "completed"
      ? notice.summary
      : notice.errorMessage
        ? `${notice.errorCode ? `[${notice.errorCode}] ` : ""}${notice.errorMessage}`
        : notice.summary || `Task ended with status: ${notice.status}`;
  if (notice.status !== "completed" && tail && !body.includes(tail)) {
    body = `${body}\n${tail}`;
  }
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

export async function checkDueBackgroundTaskNotifications(
  options: {
    taskId?: string;
    now?: Date;
    database?: Pick<typeof db, "update">;
    hasActiveRun?: (runId: string) => boolean;
    enqueueWakeup?: (runId: string, notice: BackgroundTaskNotice) => void;
    onProgressWakeup?: (conversationId: string, notice: BackgroundTaskNotice) => Promise<void>;
  } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const database = options.database ?? db;
  const hasActiveRun = options.hasActiveRun ?? hasActiveRunHandle;
  const enqueueWakeup = options.enqueueWakeup ?? enqueueRunWakeup;
  const conds = [
    eq(backgroundTasks.status, "running"),
    lte(backgroundTasks.notifyAt, now),
  ];
  if (options.taskId) {
    conds.push(eq(backgroundTasks.id, options.taskId));
  }
  // Single-shot atomic CAS: clears notify_at while leaving status='running'
  // so only one replica/timer emits a progress notice and the command keeps running.
  const due = await database
    .update(backgroundTasks)
    .set({ notifyAt: null, updatedAt: now })
    .where(and(...conds))
    .returning();
  if (due.length === 0) return 0;

  for (const row of due) {
    const elapsedSeconds = Math.max(
      0,
      Math.round((now.getTime() - row.startedAt.getTime()) / 1000),
    );
    const liveTail = await getActiveBackgroundTaskLogTailAsync(row.id);
    const rawTail = liveTail ?? row.resultSummary ?? "";
    const logTail = rawTail ? extractUtf8Tail(rawTail, BG_EXEC_LOG_TAIL_BYTES) : "";
    const notice: BackgroundTaskNotice = {
      taskId: row.id,
      kind: row.kind,
      role: row.role ?? (row.kind === "exec" ? `exec (${row.targetDevice ?? "server"})` : "Subagent"),
      modelId: row.modelId,
      status: "running",
      noticeKind: "progress",
      elapsedSeconds,
      logPath: row.logPath ?? null,
      logTail,
      steps: row.steps,
      toolCallCount: row.toolCallCount,
      summary: "",
    };
    if (row.parentRunId && hasActiveRun(row.parentRunId)) {
      enqueueWakeup(row.parentRunId, notice);
    } else if (options.onProgressWakeup) {
      await options.onProgressWakeup(row.conversationId, notice).catch((err) => {
        console.warn("[tasks] progress wakeup failed", err);
      });
    } else {
      const { triggerBackgroundProgressWakeup } = await import("./runtime.js");
      await triggerBackgroundProgressWakeup(row.conversationId, notice).catch((err) => {
        console.warn("[tasks] progress wakeup failed", err);
      });
    }
  }
  return due.length;
}

export async function killBackgroundTask(
  taskId: string,
  userId: string,
  conversationId?: string,
  options: { quiet?: boolean } = {},
): Promise<KillBackgroundTaskResult> {
  const quiet = options.quiet ?? true;
  const row = await getBackgroundTaskForUser(taskId, userId);
  if (!row || (conversationId && row.conversationId !== conversationId)) {
    return {
      ok: false,
      outcome: "not_found",
      error: { code: "not_found", message: `Background task not found: ${taskId}` },
    };
  }
  if (row.status !== "running") {
    return {
      ok: true,
      outcome: "already_finished",
      status: row.status as BackgroundTaskStatus,
      alreadyFinished: true,
      quiet,
    };
  }
  const now = new Date();
  const [updated] = await db
    .update(backgroundTasks)
    .set({
      status: "cancelled",
      errorCode: "cancelled",
      errorMessage: "Cancelled by user or parent agent",
      wakePending: !quiet,
      notifyAt: null,
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")),
    )
    .returning();
  if (!updated) {
    const latest = await getBackgroundTaskForUser(taskId, userId);
    if (!latest || (conversationId && latest.conversationId !== conversationId)) {
      return {
        ok: false,
        outcome: "not_found",
        error: { code: "not_found", message: `Background task not found: ${taskId}` },
      };
    }
    return {
      ok: true,
      outcome: "already_finished",
      status: latest.status as BackgroundTaskStatus,
      alreadyFinished: true,
      quiet,
    };
  }
  const handle = activeTasks.get(taskId);
  if (handle) {
    if (handle.notifyTimer) {
      clearTimeout(handle.notifyTimer);
      handle.notifyTimer = null;
    }
    handle.abort.abort(new Error("cancelled"));
    activeTasks.delete(taskId);
    void removeTaskAliveFromRedis(taskId);
  } else {
    await publishJson(REDIS_CHANNELS.CTRL_KILL_TASK, { taskId });
  }
  if (quiet) {
    removeTaskWakeupsEverywhere(taskId);
  } else {
    const notice: BackgroundTaskNotice = {
      taskId,
      kind: updated.kind,
      role: updated.role ?? "Subagent",
      modelId: updated.modelId,
      status: "cancelled",
      steps: updated.steps,
      toolCallCount: updated.toolCallCount,
      summary: updated.resultSummary ?? "Cancelled by user or parent agent",
      errorCode: "cancelled",
      errorMessage: "Cancelled by user or parent agent",
      logPath: updated.logPath ?? null,
    };
    if (updated.parentRunId && hasActiveRunHandle(updated.parentRunId)) {
      enqueueRunWakeup(updated.parentRunId, notice);
    } else {
      const { triggerBackgroundWakeupRun } = await import("./runtime.js");
      await triggerBackgroundWakeupRun(updated.conversationId).catch((err) => console.warn(`[tasks] cancel wakeup run failed conv=${updated.conversationId}`, err));
    }
  }
  return {
    ok: true,
    outcome: "cancelled",
    status: "cancelled",
    alreadyFinished: false,
    quiet,
  };
}

/**
 * Mark orphaned `running` background tasks as `interrupted`.
 * Pass `startup: true` on server boot to immediately mark all leftover rows.
 */
export async function reapStaleBackgroundTasks(
  options: { startup?: boolean; maxAgeMs?: number } = {},
): Promise<number> {
  if (!options.startup) {
    await checkDueBackgroundTaskNotifications().catch((err) => { console.warn("[tasks] due notification check failed", err); return 0; });
  }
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
  if (!options.startup && ids.length > 0) {
    try {
      const aliveValues = await getRedisClient().mget(...ids.map(taskAliveKey));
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
      notifyAt: null,
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(inArray(backgroundTasks.id, ids), eq(backgroundTasks.status, "running")),
    )
    .returning({ id: backgroundTasks.id });
  return updated.length;
}
