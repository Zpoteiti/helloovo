import { isDeepStrictEqual } from "node:util";
import type { ModelRef, PermissionMode } from "@helloovo/shared";

/**
 * Pure cron / automation guardrails aligned with OpenCode v2 `automation.ts`:
 * - Explicit empty/unknown/no-op update rejection (never silent success)
 * - UTC `now` + timezone-formatted `nextDueAt` alongside ISO UTC `nextRunAt`
 * - Zero-migration `TimerCondition`-style `cancel_on_task_id` matching helpers
 *
 * Storage note (no DB migration required today):
 * `cancelOnTaskId` is persisted inside `automation_jobs.config_json`
 * (`configJson.cancelOnTaskId`). If SQL-level reverse lookup on task
 * completion becomes hot, add this minimal nullable column + partial index:
 *
 *   ALTER TABLE automation_jobs ADD COLUMN cancel_on_task_id text;
 *   CREATE INDEX automation_jobs_cancel_on_task_idx
 *     ON automation_jobs (cancel_on_task_id)
 *     WHERE cancel_on_task_id IS NOT NULL AND enabled = true;
 */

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

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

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
  values: Set<number>;
  wildcard: boolean;
}

export interface ParsedCronSchedule {
  minute: ParsedField;
  hour: ParsedField;
  dayOfMonth: ParsedField;
  month: ParsedField;
  dayOfWeek: ParsedField;
}

function parseFieldAtom(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  mapSevenToZero = false,
): number | null {
  const token = raw.trim().toUpperCase();
  if (!token) return null;
  let value: number;
  if (names && token in names) {
    value = names[token]!;
  } else if (/^\d+$/.test(token)) {
    value = Number(token);
  } else {
    return null;
  }
  if (!Number.isInteger(value) || value < min || value > max) return null;
  if (mapSevenToZero && value === 7) return 0;
  return value;
}

function parseCronField(
  rawField: string,
  label: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  mapSevenToZero = false,
): { ok: true; field: ParsedField } | { ok: false; error: string } {
  const trimmed = rawField.trim();
  if (!trimmed) {
    return { ok: false, error: `Cron ${label} field is empty.` };
  }
  const values = new Set<number>();
  const parts = trimmed.split(",");
  const wildcard = trimmed === "*";

  for (const part of parts) {
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) {
      return { ok: false, error: `Invalid cron ${label} token "${part}".` };
    }
    const base = stepSplit[0]!;
    const stepStr = stepSplit[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        return { ok: false, error: `Invalid cron ${label} step "${part}".` };
      }
      step = Number(stepStr);
      if (step <= 0) {
        return { ok: false, error: `Cron ${label} step must be > 0 in "${part}".` };
      }
    }

    if (base === "*") {
      const upper = mapSevenToZero ? 6 : max;
      for (let v = min; v <= upper; v += step) {
        values.add(v);
      }
      continue;
    }

    const rangeSplit = base.split("-");
    if (rangeSplit.length > 2) {
      return { ok: false, error: `Invalid cron ${label} range "${part}".` };
    }
    if (rangeSplit.length === 2) {
      const start = parseFieldAtom(rangeSplit[0]!, min, max, names, false);
      const end = parseFieldAtom(rangeSplit[1]!, min, max, names, false);
      if (start === null || end === null || start > end) {
        return { ok: false, error: `Invalid cron ${label} range "${part}".` };
      }
      for (let v = start; v <= end; v += step) {
        values.add(mapSevenToZero && v === 7 ? 0 : v);
      }
      continue;
    }

    const single = parseFieldAtom(base, min, max, names, mapSevenToZero);
    if (single === null) {
      return { ok: false, error: `Invalid cron ${label} value "${part}".` };
    }
    if (stepStr !== undefined) {
      const upper = mapSevenToZero ? 6 : max;
      for (let v = single; v <= upper; v += step) {
        values.add(v);
      }
    } else {
      values.add(single);
    }
  }

  if (values.size === 0) {
    return { ok: false, error: `Cron ${label} field "${rawField}" matched no values.` };
  }
  return { ok: true, field: { values, wildcard } };
}

/**
 * Parse and validate a standard 5-field cron expression:
 * `minute hour day-of-month month day-of-week`.
 */
export function parseCronExpression(
  expression: string,
): { ok: true; schedule: ParsedCronSchedule } | { ok: false; error: string } {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `Expected a 5-field cron expression (minute hour day-of-month month day-of-week), got ${fields.filter(Boolean).length} field(s).`,
    };
  }
  const minute = parseCronField(fields[0]!, "minute", 0, 59);
  if (!minute.ok) return minute;
  const hour = parseCronField(fields[1]!, "hour", 0, 23);
  if (!hour.ok) return hour;
  const dayOfMonth = parseCronField(fields[2]!, "day-of-month", 1, 31);
  if (!dayOfMonth.ok) return dayOfMonth;
  const month = parseCronField(fields[3]!, "month", 1, 12, MONTH_NAMES);
  if (!month.ok) return month;
  const dayOfWeek = parseCronField(fields[4]!, "day-of-week", 0, 7, DOW_NAMES, true);
  if (!dayOfWeek.ok) return dayOfWeek;

  return {
    ok: true,
    schedule: {
      minute: minute.field,
      hour: hour.field,
      dayOfMonth: dayOfMonth.field,
      month: month.field,
      dayOfWeek: dayOfWeek.field,
    },
  };
}

export function isValidTimezone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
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

function matchesDay(schedule: ParsedCronSchedule, p: WallClockParts): boolean {
  const domMatch = schedule.dayOfMonth.values.has(p.day);
  const dowMatch = schedule.dayOfWeek.values.has(p.dayOfWeek);
  // POSIX/Vixie cron semantics: when both DOM and DOW are restricted, either matches.
  if (!schedule.dayOfMonth.wildcard && !schedule.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

const MINUTE_MS = 60_000;
const MAX_SEARCH_YEARS = 5;

/**
 * Compute the next UTC instant strictly after `from` that satisfies a 5-field
 * cron expression in the given IANA timezone. Returns `null` if invalid or no
 * match exists within 5 years.
 */
export function computeNextCronRun(
  cronExpression: string | null | undefined,
  timezone = "UTC",
  from: Date = new Date(),
): Date | null {
  if (!cronExpression) return null;
  const parsed = parseCronExpression(cronExpression);
  if (!parsed.ok) return null;
  if (!isValidTimezone(timezone)) return null;

  const { schedule } = parsed;
  const { formatter } = createWallClockFormatter(timezone);

  // Start at the next whole minute strictly after `from`.
  let cursorMs = (Math.floor(from.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
  const limitMs = cursorMs + MAX_SEARCH_YEARS * 366 * 24 * 60 * MINUTE_MS;

  while (cursorMs <= limitMs) {
    const candidate = new Date(cursorMs);
    const p = getWallClockParts(candidate, formatter);

    if (!schedule.month.values.has(p.month)) {
      // Step in 12h chunks so DST shifts cannot skip the start of the next month.
      cursorMs += 12 * 60 * MINUTE_MS;
      continue;
    }

    if (!matchesDay(schedule, p)) {
      // Jump up to 6h (keeping minute aligned to :00 when possible) without skipping DST transitions.
      const minsToNextHour = 60 - p.minute;
      const minsStep = Math.min(Math.max(minsToNextHour, 1), 30);
      const jumpHours = Math.min(Math.max(23 - p.hour, 0), 6);
      cursorMs += (jumpHours > 0 && p.minute === 0 ? jumpHours * 60 : minsStep) * MINUTE_MS;
      continue;
    }

    if (!schedule.hour.values.has(p.hour)) {
      // Cap at 30 minutes so even half-hour DST transitions are never jumped over.
      const minsToNextHour = 60 - p.minute;
      cursorMs += Math.min(Math.max(minsToNextHour, 1), 30) * MINUTE_MS;
      continue;
    }

    if (!schedule.minute.values.has(p.minute)) {
      cursorMs += MINUTE_MS;
      continue;
    }

    return candidate;
  }

  return null;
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
      : persisted ?? computeNextCronRun(row.cronExpression, timezone, now);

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
  if (
    changedFields.includes("cronExpression") ||
    changedFields.includes("timezone") ||
    changedFields.includes("enabled")
  ) {
    updates.nextRunAt = effectiveEnabled
      ? computeNextCronRun(effectiveCronExpression, effectiveTimezone, now)
      : null;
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
