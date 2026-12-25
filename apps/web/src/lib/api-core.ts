import type { ChatMessage, ConversationsResponse } from "./types";

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  rawBody?: BodyInit | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export async function parseError(res: Response): Promise<ApiError> {
  let code = `http_${res.status}`;
  let message = res.statusText || "Request failed";
  let details: unknown;
  try {
    const data = (await res.json()) as {
      error?: { code?: string; message?: string; details?: unknown } | string;
      message?: string;
      code?: string;
    };
    if (data && typeof data === "object") {
      if (data.error && typeof data.error === "object") {
        code = data.error.code || code;
        message = data.error.message || message;
        details = data.error.details;
      } else if (typeof data.error === "string") {
        message = data.error;
      } else if (data.message) {
        message = data.message;
      }
      if (data.code) code = data.code;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return new ApiError(res.status, code, message, details);
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: BodyInit | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody ?? undefined;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  let res: Response;
  try {
    res = await fetch(path, {
      method: options.method ?? "GET",
      credentials: "include",
      headers,
      body,
      signal: options.signal,
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    throw new ApiError(0, "network_error", (error as Error).message || "Network error");
  }
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }
  const text = await res.text();
  return text as unknown as T;
}

export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function normalizeConversation(raw: unknown): ConversationsResponse["main"] {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string") return null;
  return obj as unknown as NonNullable<ConversationsResponse["main"]>;
}

export function normalizeMessage(raw: unknown): ChatMessage {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const toolCallsRaw = obj.toolCalls ?? obj.tool_calls;
  return {
    id: String(obj.id ?? crypto.randomUUID()),
    role: String(obj.role ?? "assistant"),
    content: (obj.content ?? obj.text ?? "") as string | null,
    createdAt: (obj.createdAt ?? obj.created_at ?? null) as string | null,
    authorName: (obj.authorName ?? obj.author_name ?? null) as string | null,
    userId: (obj.userId ?? obj.user_id ?? null) as string | null,
    thinking: (obj.thinking ?? obj.reasoning ?? null) as string | null,
    toolCalls: Array.isArray(toolCallsRaw) ? (toolCallsRaw as ChatMessage["toolCalls"]) : undefined,
    error: (obj.error ?? null) as ChatMessage["error"],
    runId: (obj.runId ?? obj.run_id ?? null) as string | null,
    status: (obj.status ?? null) as string | null,
    model: (obj.model ?? null) as string | null,
  };
}
