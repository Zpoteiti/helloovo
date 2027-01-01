import { extractTodosFromPayload } from "@helloovo/shared";
import type {
  AskQuestionOption,
  AskQuestionPrompt,
  AskQuestionStatus,
  AskQuestionSummary,
  ChatAttachment,
  ChatMessage,
  ConversationsResponse,
  TodoItem,
  ToolResultImage,
} from "./types";

export function attachmentRawUrl(storageKey: string): string {
  return `/api/attachments/raw?key=${encodeURIComponent(storageKey)}`;
}

const IMAGE_ATTACHMENT_LINE_RE =
  /^\[Image attachment:\s*([^\]\r\n]+?)(?:\s*\(([^,)]+)(?:,\s*(\d+)\s*bytes)?\))?(?:\s*[—-][^\]]*)?\]$/i;
const FILE_ATTACHMENT_LINE_RE =
  /^\[File attachment:\s*([^\]\r\n]+?)(?:\s*\(([^,)]+)(?:,\s*(\d+)\s*bytes)?\))?\]$/i;

function basenameOfPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").trim();
  const last = normalized.split("/").pop()?.trim();
  return last || "file";
}

function stripUserAttachmentMarkers(
  rawText: string,
  existingAttachments: ChatAttachment[],
): { cleaned: string; fallbackFiles: ChatAttachment[] } {
  const knownNames = new Set(existingAttachments.map((a) => a.filename.toLowerCase()));
  const keptLines: string[] = [];
  const fallbackFiles: ChatAttachment[] = [];
  for (const line of rawText.split("\n")) {
    const trimmed = line.trim();
    const imgMatch = IMAGE_ATTACHMENT_LINE_RE.exec(trimmed);
    if (imgMatch) {
      const filename = basenameOfPath(imgMatch[1] ?? "image");
      const hasImage = existingAttachments.some((a) => a.kind === "image");
      if (!hasImage && !knownNames.has(filename.toLowerCase())) {
        fallbackFiles.push({
          kind: "file",
          url: "",
          filename,
          mimeType: imgMatch[2]?.trim() || "image/*",
          ...(imgMatch[3] ? { sizeBytes: Number(imgMatch[3]) } : {}),
        });
        knownNames.add(filename.toLowerCase());
      }
      continue;
    }
    const fileMatch = FILE_ATTACHMENT_LINE_RE.exec(trimmed);
    if (fileMatch) {
      const filename = basenameOfPath(fileMatch[1] ?? "file");
      const hasMatchingFile = existingAttachments.some(
        (a) =>
          a.kind === "file" &&
          (a.filename.toLowerCase() === filename.toLowerCase() ||
            (a.storageKey ? basenameOfPath(a.storageKey).toLowerCase() === filename.toLowerCase() : false)),
      );
      if (!hasMatchingFile && !knownNames.has(filename.toLowerCase())) {
        fallbackFiles.push({
          kind: "file",
          url: "",
          filename,
          mimeType: fileMatch[2]?.trim() || "application/octet-stream",
          ...(fileMatch[3] ? { sizeBytes: Number(fileMatch[3]) } : {}),
        });
        knownNames.add(filename.toLowerCase());
      }
      continue;
    }
    keptLines.push(line);
  }
  return { cleaned: keptLines.join("\n").trim(), fallbackFiles };
}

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

export function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message || fallback;
  if (error instanceof Error) return error.message || fallback;
  return fallback;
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

export async function fetchResponse(path: string, options: RequestOptions = {}): Promise<Response> {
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
  return res;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const res = await fetchResponse(path, options);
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

export async function getList<T>(path: string, keys: readonly string[], signal?: AbortSignal): Promise<T[]> {
  const raw = await request<unknown>(path, { signal });
  if (Array.isArray(raw)) return raw as T[];
  const obj = (raw ?? {}) as Record<string, unknown>;
  for (const key of keys) {
    if (key in obj) return asArray<T>(obj[key]);
  }
  return [];
}

export function normalizeConversation(raw: unknown): ConversationsResponse["main"] {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string") return null;
  return obj as unknown as NonNullable<ConversationsResponse["main"]>;
}

function extractParts(
  partsRaw: unknown,
  role?: string,
): {
  text: string;
  thinking: string | null;
  toolCalls: ChatMessage["toolCalls"];
  attachments: ChatAttachment[] | undefined;
} {
  if (!Array.isArray(partsRaw)) {
    return { text: "", thinking: null, toolCalls: undefined, attachments: undefined };
  }
  const texts: string[] = [];
  const thoughts: string[] = [];
  const calls: NonNullable<ChatMessage["toolCalls"]> = [];
  const attachments: ChatAttachment[] = [];
  for (const part of partsRaw) {
    if (!part || typeof part !== "object") continue;
    const item = part as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    } else if (item.type === "image-ref" && typeof item.storageKey === "string") {
      attachments.push({
        kind: "image",
        url: attachmentRawUrl(item.storageKey),
        filename: typeof item.filename === "string" && item.filename ? item.filename : basenameOfPath(item.storageKey),
        mimeType: typeof item.mimeType === "string" && item.mimeType ? item.mimeType : "image/*",
        ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
        storageKey: item.storageKey,
      });
    } else if (item.type === "file-ref" && typeof item.storageKey === "string") {
      attachments.push({
        kind: "file",
        url: attachmentRawUrl(item.storageKey),
        filename: typeof item.filename === "string" && item.filename ? item.filename : basenameOfPath(item.storageKey),
        mimeType:
          typeof item.mimeType === "string" && item.mimeType
            ? item.mimeType
            : "application/octet-stream",
        ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
        storageKey: item.storageKey,
      });
    } else if (item.type === "background-task-notice") {
      const noticeRole = typeof item.role === "string" ? item.role : "Subagent";
      const status = typeof item.status === "string" ? item.status : "completed";
      const model = typeof item.modelId === "string" && item.modelId ? ` · ${item.modelId}` : "";
      const summary =
        typeof item.errorMessage === "string" && item.errorMessage
          ? item.errorMessage
          : typeof item.summary === "string"
            ? item.summary.replace(/\s+/g, " ").trim().slice(0, 100)
            : "";
      texts.push(`${noticeRole}${model} · ${status}${summary ? ` — ${summary}` : ""}`);
    } else if (item.type === "reasoning" && typeof item.text === "string") {
      thoughts.push(item.text);
    } else if (item.type === "tool-call" && typeof item.toolCallId === "string") {
      const argsObj =
        item.input && typeof item.input === "object"
          ? (item.input as Record<string, unknown>)
          : undefined;
      calls.push({
        toolCallId: item.toolCallId,
        toolName: String(item.toolName ?? "tool"),
        targetDevice:
          argsObj && typeof argsObj.ovo_target_device === "string"
            ? argsObj.ovo_target_device
            : null,
        args: item.input,
        status: "ok",
      });
    }
  }
  let joinedText = texts.join("\n");
  if (role === "user" && joinedText) {
    const stripped = stripUserAttachmentMarkers(joinedText, attachments);
    joinedText = stripped.cleaned;
    if (stripped.fallbackFiles.length > 0) {
      attachments.push(...stripped.fallbackFiles);
    }
  }
  return {
    text: joinedText,
    thinking: thoughts.length > 0 ? thoughts.join("\n") : null,
    toolCalls: calls.length > 0 ? calls : undefined,
    attachments: attachments.length > 0 ? attachments : undefined,
  };
}

const SAFE_TOOL_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function extractSafeToolImages(rawValue: unknown): ToolResultImage[] | undefined {
  if (!rawValue || typeof rawValue !== "object") return undefined;
  const candidate = (rawValue as Record<string, unknown>).images;
  if (!Array.isArray(candidate)) return undefined;
  const images: ToolResultImage[] = [];
  for (const item of candidate) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.url !== "string" || typeof rec.mime !== "string") continue;
    if (!rec.url.startsWith("/api/workspaces/") || rec.url.startsWith("//")) continue;
    const mime = rec.mime.toLowerCase();
    if (!SAFE_TOOL_IMAGE_MIMES.has(mime)) continue;
    images.push({
      url: rec.url,
      mime,
      ...(typeof rec.name === "string" ? { name: rec.name } : {}),
      ...(typeof rec.width === "number" ? { width: rec.width } : {}),
      ...(typeof rec.height === "number" ? { height: rec.height } : {}),
    });
  }
  return images.length > 0 ? images : undefined;
}

const ASK_QUESTION_STATUSES = new Set<string>([
  "answered",
  "dismissed",
  "expired",
  "cancelled",
]);

function normalizeAskQuestionPrompts(raw: unknown): AskQuestionPrompt[] {
  if (!Array.isArray(raw)) return [];
  const prompts: AskQuestionPrompt[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const header = typeof rec.header === "string" ? rec.header.trim() : "";
    const question = typeof rec.question === "string" ? rec.question.trim() : "";
    if (!header && !question) continue;
    const options: AskQuestionOption[] = [];
    if (Array.isArray(rec.options)) {
      for (const opt of rec.options) {
        if (!opt || typeof opt !== "object") continue;
        const o = opt as Record<string, unknown>;
        if (typeof o.label !== "string" || !o.label.trim()) continue;
        const description =
          typeof o.description === "string" && o.description.trim()
            ? o.description.trim()
            : undefined;
        options.push(
          description !== undefined ? { label: o.label.trim(), description } : { label: o.label.trim() },
        );
      }
    }
    prompts.push({
      header: header || question.slice(0, 30),
      question: question || header,
      options,
      ...(rec.multiple ? { multiple: true } : { multiple: false }),
    });
  }
  return prompts;
}

function normalizeAskQuestionAnswers(raw: unknown): string[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((group) =>
    Array.isArray(group)
      ? group.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      : [],
  );
}

export function extractAskQuestionSummary(
  rawValue: unknown,
  fallbackArgs?: unknown,
): AskQuestionSummary | undefined {
  if (!rawValue || typeof rawValue !== "object") return undefined;
  const rec = rawValue as Record<string, unknown>;
  const errorObj =
    rec.error && typeof rec.error === "object"
      ? (rec.error as Record<string, unknown>)
      : null;
  const errorCode = typeof errorObj?.code === "string" ? errorObj.code : null;
  const errorMessage = typeof errorObj?.message === "string" ? errorObj.message : null;
  const argObj =
    fallbackArgs && typeof fallbackArgs === "object"
      ? (fallbackArgs as Record<string, unknown>)
      : null;
  const questions = normalizeAskQuestionPrompts(rec.questions ?? argObj?.questions);
  if (typeof rec.status === "string" && ASK_QUESTION_STATUSES.has(rec.status)) {
    const status = rec.status as AskQuestionStatus;
    const answers = normalizeAskQuestionAnswers(rec.answers);
    return {
      ...(typeof rec.questionId === "string" ? { questionId: rec.questionId } : {}),
      status,
      questions,
      ...(answers ? { answers } : {}),
      ...(typeof rec.reason === "string" ? { reason: rec.reason } : rec.reason === null ? { reason: null } : {}),
      ...(errorMessage ? { message: errorMessage } : {}),
    };
  }
  if (errorCode === "question_unavailable_unattended") {
    return {
      status: "unavailable",
      questions,
      ...(errorMessage ? { message: errorMessage } : {}),
    };
  }
  return undefined;
}

function formatToolOutput(
  output: unknown,
  toolName?: string,
): {
  ok: boolean;
  summary: string;
  images?: ToolResultImage[];
  todos?: TodoItem[];
  askQuestion?: AskQuestionSummary;
} {
  if (!output || typeof output !== "object") {
    const text = output == null ? "" : String(output);
    return { ok: true, summary: text.slice(0, 2000) };
  }
  const obj = output as Record<string, unknown>;
  if (obj.type === "error-text") {
    return { ok: false, summary: String(obj.value ?? "Error").slice(0, 2000) };
  }
  const rawValue = "value" in obj ? obj.value : obj;
  const images = extractSafeToolImages(rawValue);
  const todos = extractTodosFromPayload(rawValue) ?? undefined;
  const askQuestion =
    toolName === "ask_question" ? extractAskQuestionSummary(rawValue) : undefined;
  let ok = true;
  if (rawValue && typeof rawValue === "object") {
    const rec = rawValue as Record<string, unknown>;
    if (rec.ok === false || rec.error) ok = false;
  }
  let text: string;
  try {
    text =
      typeof rawValue === "string"
        ? rawValue
        : JSON.stringify(rawValue ?? null, null, 2);
  } catch {
    text = String(rawValue);
  }
  if (text.length > 2000) text = `${text.slice(0, 2000)}\n…`;
  return {
    ok,
    summary: text,
    ...(images ? { images } : {}),
    ...(todos ? { todos } : {}),
    ...(askQuestion ? { askQuestion } : {}),
  };
}

/**
 * Merge persisted `role: "tool"` message `tool-result` parts back onto the
 * matching assistant `toolCalls` so reloaded messages display full responses
 * and pass/fail checkmarks in WorkTraceCard.
 */
export function normalizeMessagesWithToolResults(rawMessages: unknown[]): ChatMessage[] {
  const resultMap = new Map<
    string,
    {
      ok: boolean;
      summary: string;
      images?: ToolResultImage[];
      todos?: TodoItem[];
      askQuestion?: AskQuestionSummary;
    }
  >();
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    if (msg.role !== "tool") continue;
    const parts = msg.partsJson ?? msg.parts_json;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const item = part as Record<string, unknown>;
      if (item.type === "tool-result" && typeof item.toolCallId === "string") {
        resultMap.set(
          item.toolCallId,
          formatToolOutput(
            item.output,
            typeof item.toolName === "string" ? item.toolName : undefined,
          ),
        );
      }
    }
  }
  return rawMessages.map((raw) => {
    const normalized = normalizeMessage(raw);
    if (!normalized.toolCalls || normalized.toolCalls.length === 0) return normalized;
    return {
      ...normalized,
      toolCalls: normalized.toolCalls.map((call) => {
        const res = resultMap.get(call.toolCallId);
        if (!res) return call;
        let askQuestion = call.askQuestion ?? res.askQuestion;
        if (!askQuestion && call.toolName === "ask_question" && res.summary) {
          try {
            askQuestion = extractAskQuestionSummary(JSON.parse(res.summary), call.args);
          } catch {
            // Non-JSON summary falls back cleanly.
          }
        }
        if (
          askQuestion &&
          askQuestion.questions.length === 0 &&
          call.args &&
          typeof call.args === "object"
        ) {
          const fallbackQuestions = normalizeAskQuestionPrompts(
            (call.args as Record<string, unknown>).questions,
          );
          if (fallbackQuestions.length > 0) {
            askQuestion = { ...askQuestion, questions: fallbackQuestions };
          }
        }
        return {
          ...call,
          ok: res.ok,
          status: res.ok ? "ok" : "error",
          summary: call.summary ?? res.summary,
          ...(call.images?.length ? {} : res.images ? { images: res.images } : {}),
          ...(call.todos ? {} : res.todos ? { todos: res.todos } : {}),
          ...(askQuestion ? { askQuestion } : {}),
        };
      }),
    };
  });
}

export function normalizeMessage(raw: unknown): ChatMessage {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const role = String(obj.role ?? "assistant");
  const rawParts = obj.partsJson ?? obj.parts_json;
  const extracted = extractParts(rawParts, role);
  const directContent = obj.content ?? obj.text;
  let content =
    typeof directContent === "string" && directContent.length > 0
      ? directContent
      : extracted.text;
  let attachments = extracted.attachments;
  if (role === "user" && typeof directContent === "string" && directContent.length > 0) {
    const stripped = stripUserAttachmentMarkers(content, attachments ?? []);
    content = stripped.cleaned;
    if (stripped.fallbackFiles.length > 0) {
      attachments = [...(attachments ?? []), ...stripped.fallbackFiles];
    }
  }
  const directThinking = obj.thinking ?? obj.reasoning;
  const thinking =
    typeof directThinking === "string" && directThinking.length > 0
      ? directThinking
      : extracted.thinking;
  const toolCallsRaw = obj.toolCalls ?? obj.tool_calls;
  const toolCalls = Array.isArray(toolCallsRaw)
    ? (toolCallsRaw as ChatMessage["toolCalls"])
    : extracted.toolCalls;
  let source: ChatMessage["source"] = obj.source === "voice" ? "voice" : undefined;
  let voiceCallId: string | null | undefined =
    typeof obj.voiceCallId === "string"
      ? obj.voiceCallId
      : typeof obj.voice_call_id === "string"
        ? obj.voice_call_id
        : undefined;
  if (Array.isArray(rawParts)) {
    for (const part of rawParts) {
      if (!part || typeof part !== "object") continue;
      const item = part as Record<string, unknown>;
      if (item.type === "voice-meta") {
        source = "voice";
        voiceCallId = typeof item.voiceCallId === "string" ? item.voiceCallId : null;
        break;
      }
    }
  }
  return {
    id: String(obj.id ?? crypto.randomUUID()),
    role,
    content: content ?? "",
    createdAt: (obj.createdAt ?? obj.created_at ?? null) as string | null,
    authorName: (obj.authorName ?? obj.author_name ?? null) as string | null,
    userId: (obj.userId ?? obj.user_id ?? null) as string | null,
    thinking,
    toolCalls,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    error: (obj.error ?? null) as ChatMessage["error"],
    runId: (obj.runId ?? obj.run_id ?? null) as string | null,
    status: (obj.status ?? null) as string | null,
    model: (obj.model ?? null) as string | null,
    ...(source ? { source } : {}),
    ...(voiceCallId !== undefined ? { voiceCallId } : source ? { voiceCallId: null } : {}),
  };
}
