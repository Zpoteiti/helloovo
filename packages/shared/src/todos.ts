export const TODO_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
] as const;

export type TodoStatus = (typeof TODO_STATUSES)[number];

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export interface TodoWriteResult {
  ok: true;
  todos: TodoItem[];
  summary: string;
}

export const MAX_TODO_ITEMS = 30;
export const MAX_TODO_CONTENT_CHARS = 300;

const TODO_STATUS_SET = new Set<string>(TODO_STATUSES);

function isTodoStatus(value: unknown): value is TodoStatus {
  return typeof value === "string" && TODO_STATUS_SET.has(value);
}

/**
 * Validate and normalize an incoming `todowrite` array. Returns `null` if the
 * shape is invalid so callers can surface a clean validation error.
 */
export function normalizeTodoItems(raw: unknown): TodoItem[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_TODO_ITEMS) return null;
  const items: TodoItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.content !== "string" || !isTodoStatus(rec.status)) return null;
    const content = rec.content.trim().slice(0, MAX_TODO_CONTENT_CHARS);
    if (!content) return null;
    items.push({ content, status: rec.status });
  }
  return items;
}

/**
 * Extract validated `todos` from either `{ todos: [...] }`, a persisted AI SDK
 * `{ type: "json", value: { todos: [...] } }`, or a raw array.
 */
export function extractTodosFromPayload(raw: unknown): TodoItem[] | null {
  if (!raw) return null;
  if (Array.isArray(raw)) return normalizeTodoItems(raw);
  if (typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.ok === false) return null;
  if ("todos" in obj) return normalizeTodoItems(obj.todos);
  if (obj.type === "json" && "value" in obj) {
    return extractTodosFromPayload(obj.value);
  }
  return null;
}

function truncateLabel(text: string, maxLen = 60): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 3)}...`;
}

/**
 * Build the ultra-short single-line summary returned to the model via
 * `toModelOutput` — prevents long-horizon drift while saving tokens.
 */
export function formatTodoSummary(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return "Todos cleared (0 items).";
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let cancelled = 0;
  const activeLabels: string[] = [];
  for (const item of todos) {
    if (item.status === "completed") completed += 1;
    else if (item.status === "in_progress") {
      inProgress += 1;
      if (activeLabels.length < 2) activeLabels.push(`"${truncateLabel(item.content)}"`);
    } else if (item.status === "pending") pending += 1;
    else if (item.status === "cancelled") cancelled += 1;
  }
  const counts = [`${completed}/${todos.length} completed`];
  if (inProgress > 0) counts.push(`${inProgress} in progress`);
  if (pending > 0) counts.push(`${pending} pending`);
  if (cancelled > 0) counts.push(`${cancelled} cancelled`);
  const suffix =
    activeLabels.length > 0 ? ` In progress: ${activeLabels.join(", ")}` : "";
  return `Todos updated: ${counts.join(", ")}.${suffix}`;
}

/**
 * Extract the latest successful `todowrite` item list from persisted DB message
 * rows (each with `role` and `partsJson`).
 */
export function extractLatestTodosFromMessages(
  rows: ReadonlyArray<{ role?: string | null; partsJson?: unknown }>,
): TodoItem[] | null {
  let latest: TodoItem[] | null = null;
  for (const row of rows) {
    if (row.role !== "tool") continue;
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const item = part as Record<string, unknown>;
      if (item.type !== "tool-result" || item.toolName !== "todowrite") continue;
      const parsed = extractTodosFromPayload(item.output);
      if (parsed !== null) latest = parsed;
    }
  }
  return latest;
}

/**
 * Format only active (`in_progress` / `pending`) todos for `/compact` summaries
 * so long-running tasks never forget remaining steps after compaction.
 */
export function formatRemainingTodosForCompaction(
  todos: readonly TodoItem[] | null | undefined,
): string | null {
  if (!todos || todos.length === 0) return null;
  const remaining = todos.filter(
    (item) => item.status === "in_progress" || item.status === "pending",
  );
  if (remaining.length === 0) return null;
  const lines = remaining.map((item) => `- [${item.status}] ${item.content}`);
  return `[Active todos preserved across compaction]\n${lines.join("\n")}`;
}
