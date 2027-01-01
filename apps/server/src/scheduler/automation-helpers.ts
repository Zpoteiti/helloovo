import { isDeepStrictEqual } from "node:util";
import { CronExpressionParser, type CronExpression } from "cron-parser";
import type { ModelRef, PermissionMode } from "@helloovo/shared";

/** Cron previews use the same parser as pg-boss. Cancellation is a property
 * of the job and refers to the owner's background task ID or "any". */
export const CRON_UPDATABLE_FIELDS = [
  "name",
  "cronExpression",
  "timezone",
  "prompt",
  "model",
  "permissionMode",
  "enabled",
  "cancelOnTaskId",
] as const;

export const CRON_SELF_TOOL_UPDATABLE_FIELDS = [
  "name",
  "cronExpression",
  "timezone",
  "prompt",
  "permissionMode",
  "enabled",
  "cancelOnTaskId",
] as const;

export const WEBHOOK_UPDATABLE_FIELDS = [
  "name",
  "prompt",
  "model",
  "permissionMode",
  "enabled",
] as const;

const CRON_UPDATABLE_FIELD_SET = new Set<string>(CRON_UPDATABLE_FIELDS);
const WEBHOOK_UPDATABLE_FIELD_SET = new Set<string>(WEBHOOK_UPDATABLE_FIELDS);

export class SchedulerUnavailable extends Error {
  constructor() { super("The scheduler could not save this change. Try again later."); }
}

export const HEARTBEAT_AUTOMATION_KEY = "heartbeat";
export const DREAM_AUTOMATION_KEY = "dream";

export function cronAutomationKey(jobId: string): string {
  return `cron:${jobId}`;
}

export function webhookAutomationKey(webhookId: string): string {
  return `webhook:${webhookId}`;
}

export function cronConversationTitle(jobId: string, name?: string | null): string {
  const trimmed = name?.trim();
  return trimmed ? trimmed : `Cron ${jobId.slice(0, 8)}`;
}

export function webhookConversationTitle(name: string): string {
  return `Webhook ${name}`;
}

const SHORT_WEEKDAY_TO_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

interface ParsedField {
  values: Set<number | string>;
  wildcard: boolean;
}

export interface ParsedCronSchedule {
  minute: ParsedField;
  hour: ParsedField;
  dayOfMonth: ParsedField;
  month: ParsedField;
  dayOfWeek: ParsedField;
}

function parseFiveFieldCron(
  expression: string,
  tz: string,
  currentDate?: Date,
): { ok: true; expression: CronExpression } | { ok: false; error: string } {
  const trimmed = expression.trim();
  const fields = trimmed ? trimmed.split(/\s+/) : [];
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `Expected a 5-field cron expression (minute hour day-of-month month day-of-week), got ${fields.length} field(s).`,
    };
  }
  try {
    const parsed = CronExpressionParser.parse(trimmed, {
      tz,
      strict: false,
      ...(currentDate ? { currentDate } : {}),
    });
    return { ok: true, expression: parsed };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Invalid cron expression.",
    };
  }
}

/**
 * Parse and validate a standard 5-field cron expression using `cron-parser`
 * (matching pg-boss's scheduler semantics):
 * `minute hour day-of-month month day-of-week`.
 */
export function parseCronExpression(
  expression: string,
): { ok: true; schedule: ParsedCronSchedule } | { ok: false; error: string } {
  if (typeof expression !== "string") {
    return {
      ok: false,
      error: "Expected a 5-field cron expression (minute hour day-of-month month day-of-week).",
    };
  }
  const parsed = parseFiveFieldCron(expression, "UTC");
  if (!parsed.ok) return parsed;
  const { fields } = parsed.expression;

  return {
    ok: true,
    schedule: {
      minute: { values: new Set(fields.minute.values), wildcard: fields.minute.isWildcard },
      hour: { values: new Set(fields.hour.values), wildcard: fields.hour.isWildcard },
      dayOfMonth: { values: new Set(fields.dayOfMonth.values), wildcard: fields.dayOfMonth.isWildcard },
      month: { values: new Set(fields.month.values), wildcard: fields.month.isWildcard },
      dayOfWeek: {
        values: new Set(fields.dayOfWeek.values.map((v) => (v === 7 ? 0 : v))),
        wildcard: fields.dayOfWeek.isWildcard,
      },
    },
  };
}

export function isValidTimezone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (!trimmed) return false;
  try {
    CronExpressionParser.parse("* * * * *", {
      tz: trimmed,
      strict: false,
      currentDate: new Date(),
    });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(
  timezone: string | undefined,
): { ok: true; timezone: string } | { ok: false; error: string } {
  if (timezone === undefined) return { ok: true, timezone: "UTC" };
  const trimmed = timezone.trim();
  if (!isValidTimezone(trimmed)) {
    return { ok: false, error: `Invalid IANA timezone "${timezone}". Use e.g. "UTC" or "Asia/Shanghai".` };
  }
  return { ok: true, timezone: trimmed };
}

interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dayOfWeek: number;
  offsetLabel: string;
}

function getWallClockParts(date: Date, formatter: Intl.DateTimeFormat): WallClockParts {
  const parts = formatter.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = "";
  let offsetLabel = "";
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      case "weekday":
        weekday = part.value;
        break;
      case "timeZoneName":
        offsetLabel = part.value;
        break;
    }
  }
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dayOfWeek: SHORT_WEEKDAY_TO_INDEX[weekday] ?? 0,
    offsetLabel,
  };
}

function createWallClockFormatter(timezone: string): {
  formatter: Intl.DateTimeFormat;
  resolvedTimezone: string;
} {
  const resolvedTimezone = isValidTimezone(timezone) ? timezone.trim() : "UTC";
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23",
    timeZoneName: "shortOffset",
  });
  return { formatter, resolvedTimezone };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Format an instant in an IANA timezone so models never do offset math:
 * e.g. `"2026-12-29 09:00:00 GMT+8 (Asia/Shanghai)"`.
 */
export function formatDateTimeInTimezone(date: Date, timezone = "UTC"): string {
  const { formatter, resolvedTimezone } = createWallClockFormatter(timezone);
  const p = getWallClockParts(date, formatter);
  const datePart = `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
  const timePart = `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
  const offset = p.offsetLabel || "UTC";
  return `${datePart} ${timePart} ${offset} (${resolvedTimezone})`;
}

/**
 * Compute the next UTC instant strictly after `from` that satisfies a 5-field
 * cron expression in the given IANA timezone using `cron-parser` (pg-boss's parser).
 * Returns `null` if invalid or no occurrence can be computed.
 */
export function computeNextCronRun(
  cronExpression: string | null | undefined,
  timezone = "UTC",
  from: Date = new Date(),
): Date | null {
  if (!cronExpression || typeof cronExpression !== "string") return null;
  if (!(from instanceof Date) || Number.isNaN(from.getTime())) return null;
  const tz = typeof timezone === "string" ? timezone.trim() : "";
  if (!tz) return null;
  const parsed = parseFiveFieldCron(cronExpression, tz, from);
  if (!parsed.ok) return null;
  try {
    return parsed.expression.next().toDate();
  } catch (err) {
    console.warn(`[cron] failed to compute next run expr="${cronExpression}" tz="${tz}"`, err);
    return null;
  }
}

/* ── cancel_on_task_id (TimerCondition-style early cancellation) ─────── */

export interface TaskCompletionSignal {
  taskId?: string | null;
  senderId?: string | null;
  eventType?: "completed" | "failed" | "cancelled" | "progress" | "message";
}

export interface CancelableAutomationJob {
  id: string;
  enabled?: boolean;
  configJson?: Record<string, unknown> | null;
}

/**
 * Normalize an optional `cancel_on_task_id` / `TimerCondition` value.
 * Empty strings and `"never"` clear the condition (`null`).
 */
export function normalizeCancelOnTaskId(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "never") return null;
  return trimmed;
}

export function extractCancelOnTaskId(
  configJson: Record<string, unknown> | null | undefined,
): string | null {
  if (!configJson || typeof configJson !== "object") return null;
  const raw =
    typeof configJson.cancelOnTaskId === "string"
      ? configJson.cancelOnTaskId
      : typeof configJson.cancel_on_task_id === "string"
        ? configJson.cancel_on_task_id
        : null;
  return normalizeCancelOnTaskId(raw);
}

/**
 * Return `true` when an incoming task/agent event should cancel a one-shot
 * scheduled job early (`TimerCondition`-style semantics):
 * - `null` / `""` / `"never"` -> never cancels
 * - `"progress"` events -> never cancel early
 * - `"any"` -> cancels on any non-progress event carrying a `taskId` or `senderId`
 * - exact task/sender ID -> cancels only on exact trimmed match
 */
export function shouldCancelOnTaskEvent(
  cancelOnTaskId: string | null | undefined,
  event: TaskCompletionSignal,
): boolean {
  const condition = normalizeCancelOnTaskId(cancelOnTaskId);
  if (!condition) return false;
  if (event.eventType === "progress") return false;
  const taskId = typeof event.taskId === "string" ? event.taskId.trim() : "";
  const senderId = typeof event.senderId === "string" ? event.senderId.trim() : "";
  if (!taskId && !senderId) return false;
  if (condition.toLowerCase() === "any") return true;
  return condition === taskId || condition === senderId;
}

export function findJobsToCancelOnTaskEvent<T extends CancelableAutomationJob>(
  jobs: readonly T[],
  event: TaskCompletionSignal,
): T[] {
  return jobs.filter((job) => {
    if (job.enabled === false) return false;
    return shouldCancelOnTaskEvent(extractCancelOnTaskId(job.configJson), event);
  });
}

/* ── List decoration (UTC now + ISO nextRunAt + tz-formatted nextDueAt) ─ */

export interface CronRowLike {
  cronExpression?: string | null;
  timezone?: string | null;
  enabled?: boolean;
  nextRunAt?: Date | string | null;
  configJson?: Record<string, unknown> | null;
}

export type DecoratedCronJob<T extends CronRowLike> = Omit<T, "nextRunAt"> & {
  /** ISO UTC timestamp (safe for `new Date(...)` in web UI). */
  nextRunAt: string | null;
  /** Timezone-formatted next run string so models never compute offsets. */
  nextDueAt: string | null;
  /** Optional `TimerCondition`-style task ID extracted from `configJson`. */
  cancelOnTaskId: string | null;
};

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function decorateCronJobForModel<T extends CronRowLike>(
  row: T,
  now: Date = new Date(),
): DecoratedCronJob<T> {
  const timezone = row.timezone && isValidTimezone(row.timezone) ? row.timezone.trim() : "UTC";
  const persisted = toValidDate(row.nextRunAt);
  const nextDate =
    row.enabled === false
      ? null
      : row.cronExpression ? computeNextCronRun(row.cronExpression, timezone, now) : persisted;

  return {
    ...row,
    nextRunAt: nextDate ? nextDate.toISOString() : null,
    nextDueAt: nextDate ? formatDateTimeInTimezone(nextDate, timezone) : null,
    cancelOnTaskId: extractCancelOnTaskId(row.configJson),
  };
}

export function decorateCronJobsForModel<T extends CronRowLike>(
  rows: readonly T[],
  now: Date = new Date(),
): { now: string; crons: DecoratedCronJob<T>[] } {
  return {
    now: now.toISOString(),
    crons: rows.map((row) => decorateCronJobForModel(row, now)),
  };
}

/* ── Strict non-empty / effective update builders ─────────────────────── */

export interface CronUpdateExisting {
  name: string | null;
  cronExpression: string | null;
  timezone: string;
  prompt: string;
  modelJson: ModelRef | null;
  permissionMode: PermissionMode;
  enabled: boolean;
  configJson: Record<string, unknown> | null;
}

export type CronUpdatePatchResult =
  | {
      ok: true;
      updates: Record<string, unknown>;
      changedFields: string[];
      effectiveCronExpression: string | null;
      effectiveTimezone: string;
      effectiveEnabled: boolean;
    }
  | { ok: false; code: "validation_error" | "forbidden"; message: string };

export function buildCronConfigJsonWithCancelCondition(
  baseConfig: Record<string, unknown> | null | undefined,
  cancelOnTaskId: string | null | undefined,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(baseConfig ?? {}) };
  delete next.cancel_on_task_id;
  const normalized = normalizeCancelOnTaskId(cancelOnTaskId);
  if (normalized) {
    next.cancelOnTaskId = normalized;
  } else {
    delete next.cancelOnTaskId;
  }
  return next;
}

export function buildCronUpdatePatch(
  existing: CronUpdateExisting,
  rawPatch: Record<string, unknown>,
  options: {
    allowUnrestricted?: boolean;
    allowedFields?: readonly string[];
    now?: Date;
  } = {},
): CronUpdatePatchResult {
  const keys = Object.keys(rawPatch);
  const allowedSet = options.allowedFields
    ? new Set<string>(options.allowedFields)
    : CRON_UPDATABLE_FIELD_SET;
  const validList = (options.allowedFields ?? CRON_UPDATABLE_FIELDS).join(", ");

  const unknownKeys = keys.filter((key) => !allowedSet.has(key));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      code: "validation_error",
      message: `Unrecognized field(s): ${unknownKeys.join(", ")}. Valid updatable fields: ${validList}.`,
    };
  }

  const providedKeys = keys.filter((key) => rawPatch[key] !== undefined);
  if (providedKeys.length === 0) {
    return {
      ok: false,
      code: "validation_error",
      message: `No updatable fields provided. Provide at least one of: ${validList}.`,
    };
  }

  const updates: Record<string, unknown> = {};
  const changedFields: string[] = [];

  if (rawPatch.name !== undefined) {
    const nextName = rawPatch.name === null ? null : String(rawPatch.name);
    if (nextName !== existing.name) {
      updates.name = nextName;
      changedFields.push("name");
    }
  }

  let effectiveCronExpression = existing.cronExpression;
  if (rawPatch.cronExpression !== undefined) {
    if (typeof rawPatch.cronExpression !== "string") {
      return {
        ok: false,
        code: "validation_error",
        message: "cronExpression must be a 5-field cron string.",
      };
    }
    const cron = rawPatch.cronExpression.trim();
    const parsed = parseCronExpression(cron);
    if (!parsed.ok) {
      return { ok: false, code: "validation_error", message: parsed.error };
    }
    effectiveCronExpression = cron;
    if (cron !== existing.cronExpression) {
      updates.cronExpression = cron;
      changedFields.push("cronExpression");
    }
  }

  let effectiveTimezone = existing.timezone;
  if (rawPatch.timezone !== undefined) {
    if (typeof rawPatch.timezone !== "string") {
      return {
        ok: false,
        code: "validation_error",
        message: "timezone must be a valid IANA timezone string.",
      };
    }
    const tz = normalizeTimezone(rawPatch.timezone);
    if (!tz.ok) {
      return { ok: false, code: "validation_error", message: tz.error };
    }
    effectiveTimezone = tz.timezone;
    if (tz.timezone !== existing.timezone) {
      updates.timezone = tz.timezone;
      changedFields.push("timezone");
    }
  }

  if (rawPatch.prompt !== undefined) {
    if (typeof rawPatch.prompt !== "string" || rawPatch.prompt.trim().length === 0) {
      return {
        ok: false,
        code: "validation_error",
        message: "prompt must be a non-empty string.",
      };
    }
    const prompt = rawPatch.prompt;
    if (prompt !== existing.prompt) {
      updates.prompt = prompt;
      changedFields.push("prompt");
    }
  }

  if (rawPatch.model !== undefined && !isDeepStrictEqual(rawPatch.model, existing.modelJson)) {
    updates.modelJson = rawPatch.model;
    changedFields.push("model");
  }

  if (rawPatch.permissionMode !== undefined) {
    const mode = rawPatch.permissionMode as PermissionMode;
    if (mode === "unrestricted" && !options.allowUnrestricted) {
      return {
        ok: false,
        code: "forbidden",
        message: "Unattended cron jobs cannot use unrestricted (full access) permission mode",
      };
    }
    if (mode !== existing.permissionMode) {
      updates.permissionMode = mode;
      changedFields.push("permissionMode");
    }
  }

  let effectiveEnabled = existing.enabled;
  if (rawPatch.enabled !== undefined) {
    const enabled = Boolean(rawPatch.enabled);
    effectiveEnabled = enabled;
    if (enabled !== existing.enabled) {
      updates.enabled = enabled;
      changedFields.push("enabled");
    }
  }

  if (rawPatch.cancelOnTaskId !== undefined) {
    const existingCond = extractCancelOnTaskId(existing.configJson);
    const nextCond =
      rawPatch.cancelOnTaskId === null
        ? null
        : typeof rawPatch.cancelOnTaskId === "string"
          ? normalizeCancelOnTaskId(rawPatch.cancelOnTaskId)
          : undefined;
    if (nextCond === undefined) {
      return {
        ok: false,
        code: "validation_error",
        message: "cancelOnTaskId must be a string or null.",
      };
    }
    if (nextCond !== existingCond) {
      updates.configJson = buildCronConfigJsonWithCancelCondition(
        existing.configJson,
        nextCond,
      );
      changedFields.push("cancelOnTaskId");
    }
  }

  if (changedFields.length === 0) {
    return {
      ok: false,
      code: "validation_error",
      message: `No effective changes: supplied values already match the existing cron job. Valid updatable fields: ${validList}.`,
    };
  }

  const now = options.now ?? new Date();
  const scheduleChanged =
    changedFields.includes("cronExpression") ||
    changedFields.includes("timezone") ||
    changedFields.includes("enabled");
  if (effectiveEnabled && scheduleChanged) {
    if (!effectiveCronExpression || !parseCronExpression(effectiveCronExpression).ok) {
      return {
        ok: false,
        code: "validation_error",
        message: "Cannot enable a cron job without a valid 5-field cronExpression.",
      };
    }
    if (!isValidTimezone(effectiveTimezone)) {
      return {
        ok: false,
        code: "validation_error",
        message: `Cannot enable a cron job with invalid timezone "${effectiveTimezone}".`,
      };
    }
    const nextRunAt = computeNextCronRun(effectiveCronExpression, effectiveTimezone, now);
    if (!nextRunAt) {
      return {
        ok: false,
        code: "validation_error",
        message: "Cron expression does not produce a valid next run time.",
      };
    }
    updates.nextRunAt = nextRunAt;
  } else if (scheduleChanged) {
    updates.nextRunAt = null;
  }
  updates.updatedAt = now;

  return {
    ok: true,
    updates,
    changedFields,
    effectiveCronExpression,
    effectiveTimezone,
    effectiveEnabled,
  };
}

export interface WebhookUpdateExisting {
  name: string;
  prompt: string;
  modelJson: ModelRef | null;
  permissionMode: PermissionMode;
  enabled: boolean;
}

export type WebhookUpdatePatchResult =
  | { ok: true; updates: Record<string, unknown>; changedFields: string[] }
  | { ok: false; code: "validation_error"; message: string };

export function buildWebhookUpdatePatch(
  existing: WebhookUpdateExisting,
  rawPatch: Record<string, unknown>,
  now: Date = new Date(),
): WebhookUpdatePatchResult {
  const keys = Object.keys(rawPatch);
  const validList = WEBHOOK_UPDATABLE_FIELDS.join(", ");

  const unknownKeys = keys.filter((key) => !WEBHOOK_UPDATABLE_FIELD_SET.has(key));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      code: "validation_error",
      message: `Unrecognized field(s): ${unknownKeys.join(", ")}. Valid updatable fields: ${validList}.`,
    };
  }

  const providedKeys = keys.filter((key) => rawPatch[key] !== undefined);
  if (providedKeys.length === 0) {
    return {
      ok: false,
      code: "validation_error",
      message: `No updatable fields provided. Provide at least one of: ${validList}.`,
    };
  }

  const updates: Record<string, unknown> = {};
  const changedFields: string[] = [];

  if (rawPatch.name !== undefined && rawPatch.name !== existing.name) {
    updates.name = rawPatch.name;
    changedFields.push("name");
  }
  if (rawPatch.prompt !== undefined && rawPatch.prompt !== existing.prompt) {
    updates.prompt = rawPatch.prompt;
    changedFields.push("prompt");
  }
  if (rawPatch.model !== undefined && !isDeepStrictEqual(rawPatch.model, existing.modelJson)) {
    updates.modelJson = rawPatch.model;
    changedFields.push("model");
  }
  if (
    rawPatch.permissionMode !== undefined &&
    rawPatch.permissionMode !== existing.permissionMode
  ) {
    updates.permissionMode = rawPatch.permissionMode;
    changedFields.push("permissionMode");
  }
  if (rawPatch.enabled !== undefined && rawPatch.enabled !== existing.enabled) {
    updates.enabled = rawPatch.enabled;
    changedFields.push("enabled");
  }

  if (changedFields.length === 0) {
    return {
      ok: false,
      code: "validation_error",
      message: `No effective changes: supplied values already match the existing webhook. Valid updatable fields: ${validList}.`,
    };
  }

  updates.updatedAt = now;
  return { ok: true, updates, changedFields };
}
