import { z } from "zod";
import type { PermissionMode, ProviderKind, TriggerSource } from "@helloovo/shared";
import { db } from "../db/index.js";
import { backgroundTasks, providerCredentials } from "../db/schema.js";
import { and, eq } from "drizzle-orm";
import { decryptAtRest } from "../lib/crypto.js";
import { assertSafeOutboundUrl, safeFetch } from "../lib/safe-fetch.js";
import { isSystemFreeCredentialId } from "../models/system-free.js";
import {
  canAccessModelCredential,
  listAccessibleProviderCredentials,
} from "../security/access.js";
import { sanitizeStorageKey, type WorkspaceStorage } from "../storage/index.js";
import { assertWorkspaceQuota } from "../storage/quota.js";
import { invalidateWorkspaceArchive } from "./workspace-archive-cache.js";
import { hasActiveRunHandle } from "./active-runs.js";
import {
  enqueueRunWakeup,
  registerBackgroundTask,
  reserveBackgroundTaskSlot,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
} from "./background-tasks.js";

export const MEDIA_GEN_TOOL_NAMES = [
  "generate_image",
  "generate_video",
] as const;

export const MEDIA_GENERATED_DIR = ".generated";
export const MEDIA_MAX_PROMPT_CHARS = 4000;
export const MEDIA_MAX_REFERENCE_IMAGES = 4;
export const MEDIA_MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
export const MEDIA_MAX_IMAGE_OUTPUT_BYTES = 20 * 1024 * 1024;
export const MEDIA_MAX_VIDEO_OUTPUT_BYTES = 100 * 1024 * 1024;
export const MEDIA_FETCH_TIMEOUT_MS = 120_000;
export const VIDEO_FETCH_TIMEOUT_MS = 180_000;
export const DEFAULT_OPENAI_IMAGE_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_IMAGE_MODEL = "gpt-image-1";

export const MEDIA_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
] as const;
export type MediaImageAspectRatio = (typeof MEDIA_IMAGE_ASPECT_RATIOS)[number];

export const MEDIA_VIDEO_ASPECT_RATIOS = [
  "16:9",
  "9:16",
  "1:1",
  "4:3",
  "3:4",
] as const;
export type MediaVideoAspectRatio = (typeof MEDIA_VIDEO_ASPECT_RATIOS)[number];

export const MEDIA_VIDEO_MIN_DURATION_SECONDS = 2;
export const MEDIA_VIDEO_MAX_DURATION_SECONDS = 15;
export const MEDIA_VIDEO_DEFAULT_DURATION_SECONDS = 5;

const ALLOWED_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"] as const;
const ALLOWED_VIDEO_EXTENSIONS = ["mp4", "webm"] as const;
const IMAGE_MODEL_HINT_RE =
  /(gpt-image|dall-e|imagen|flux|sdxl|stable-diffusion|ideogram|recraft|seedream|kolors|qwen-image)/i;
const VIDEO_MODEL_HINT_RE =
  /(sora|veo|kling|runway|gen-3|gen-4|pika|minimax.*video|hailuo|wan.*video|luma|seedance)/i;

function emptyToUndefined(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const optionalTrimmedString = (max: number) =>
  z.preprocess(emptyToUndefined, z.string().max(max).optional());

export const GenerateImageInputSchema = z
  .object({
    prompt: z.string().trim().min(1, "prompt is required").max(MEDIA_MAX_PROMPT_CHARS),
    model: optionalTrimmedString(200),
    credential_id: optionalTrimmedString(200),
    aspect_ratio: z.preprocess(
      emptyToUndefined,
      z.enum(MEDIA_IMAGE_ASPECT_RATIOS).optional(),
    ),
    reference_paths: z
      .array(z.string().trim().min(1).max(512))
      .max(MEDIA_MAX_REFERENCE_IMAGES)
      .optional(),
    output_path: optionalTrimmedString(512),
    background: z.boolean().optional(),
  })
  .strict();
export type GenerateImageInput = z.output<typeof GenerateImageInputSchema>;

export const GenerateVideoInputSchema = z
  .object({
    prompt: z.string().trim().min(1, "prompt is required").max(MEDIA_MAX_PROMPT_CHARS),
    model: optionalTrimmedString(200),
    credential_id: optionalTrimmedString(200),
    duration_seconds: z
      .number()
      .finite()
      .int()
      .min(MEDIA_VIDEO_MIN_DURATION_SECONDS)
      .max(MEDIA_VIDEO_MAX_DURATION_SECONDS)
      .optional(),
    aspect_ratio: z.preprocess(
      emptyToUndefined,
      z.enum(MEDIA_VIDEO_ASPECT_RATIOS).optional(),
    ),
    start_image_path: optionalTrimmedString(512),
    output_path: optionalTrimmedString(512),
    background: z.boolean().optional(),
  })
  .strict();
export type GenerateVideoInput = z.output<typeof GenerateVideoInputSchema>;

export interface MediaGenError {
  code: string;
  message: string;
}

export interface MediaGenSuccess {
  ok: true;
  path: string;
  relativePath: string;
  mime: string;
  sizeBytes: number;
  provider: string;
  model: string;
  revisedPrompt?: string;
  durationSeconds?: number;
}

export interface MediaGenBackgroundStarted {
  ok: true;
  taskId: string;
  status: "running";
  outputPath?: string;
  note: string;
}

export type MediaGenResult =
  | MediaGenSuccess
  | MediaGenBackgroundStarted
  | { ok: false; error: MediaGenError };

export type MediaCredentialRow = typeof providerCredentials.$inferSelect;

export interface VideoGenerationRequest {
  prompt: string;
  model: string;
  credential: MediaCredentialRow;
  apiKey: string;
  durationSeconds: number;
  aspectRatio: MediaVideoAspectRatio;
  startImage?: {
    buffer: Buffer;
    mime: string;
    relativePath: string;
  };
  fetchFn: typeof safeFetch;
  abortSignal?: AbortSignal;
}

export interface VideoGenerationOutput {
  bytes: Buffer;
  mime?: string;
  durationSeconds?: number;
}

export interface VideoProviderAdapter {
  readonly id: string;
  supports(credential: MediaCredentialRow, modelId: string): boolean;
  generate(request: VideoGenerationRequest): Promise<VideoGenerationOutput>;
}

export const DEFAULT_VIDEO_ADAPTERS: readonly VideoProviderAdapter[] = [];

export interface MediaGenBackgroundContext {
  conversationId: string;
  parentRunId: string | null;
  permissionMode: PermissionMode;
  triggerSource: TriggerSource;
  onBackgroundWakeup?: (conversationId: string) => Promise<void>;
}

export interface MediaGenDeps {
  userId: string;
  workspacePrefix: string;
  storage: Pick<WorkspaceStorage, "read" | "write" | "list">;
  fetchFn?: typeof safeFetch;
  listCredentials?: (userId: string) => Promise<MediaCredentialRow[]>;
  getCredentialById?: (credentialId: string) => Promise<MediaCredentialRow | null>;
  canAccessCredential?: (userId: string, cred: MediaCredentialRow) => Promise<boolean>;
  decryptApiKey?: (encryptedApiKey: string) => string;
  assertQuota?: (input: {
    ownerUserId: string;
    storage: Pick<WorkspaceStorage, "list">;
    newBytes: number;
    existingKey?: string;
  }) => Promise<number>;
  videoAdapters?: readonly VideoProviderAdapter[];
  background?: MediaGenBackgroundContext;
  abortSignal?: AbortSignal;
  quotaBytes?: number;
}

export interface MediaSelfToolSpec {
  name: (typeof MEDIA_GEN_TOOL_NAMES)[number];
  description: string;
  schema: z.ZodTypeAny;
  run: (ctx: { userId: string }, args: Record<string, unknown>) => Promise<unknown>;
}

function fail(code: string, message: string): { ok: false; error: MediaGenError } {
  return { ok: false, error: { code, message } };
}

/**
 * Redact API keys, Bearer tokens, and long base64 payloads before returning
 * upstream error text to callers or logs.
 */
export function sanitizeUpstreamError(status: number, bodyText: string): string {
  const redacted = bodyText
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted-key]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-key]")
    .replace(/[A-Za-z0-9+/]{120,}={0,2}/g, "[redacted-blob]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return redacted
    ? `Upstream media API error (HTTP ${status}): ${redacted}`
    : `Upstream media API error (HTTP ${status})`;
}

/**
 * Validate and normalize a workspace-relative media file path.
 * Strips an optional `/workspace/` prefix and enforces allowed extensions.
 */
export function sanitizeMediaRelativePath(
  rawPath: string,
  allowedExtensions: readonly string[],
): string {
  const stripped = rawPath.trim().replace(/\\/g, "/").replace(/^\/workspace\//, "");
  if (!stripped || stripped.startsWith("/")) {
    throw Object.assign(
      new Error(`Path must be relative to the workspace: ${rawPath}`),
      { code: "invalid_media_path" },
    );
  }
  const clean = sanitizeStorageKey(stripped);
  const dotIdx = clean.lastIndexOf(".");
  const ext = dotIdx >= 0 ? clean.slice(dotIdx + 1).toLowerCase() : "";
  if (!ext || !allowedExtensions.includes(ext)) {
    throw Object.assign(
      new Error(
        `Unsupported file extension ".${ext || "(none)"}" — expected one of: ${allowedExtensions.map((e) => `.${e}`).join(", ")}`,
      ),
      { code: "invalid_media_extension" },
    );
  }
  return clean;
}

export function detectImageMimeAndExt(
  buffer: Buffer,
): { mime: string; ext: "png" | "jpg" | "webp" } | null {
  if (buffer.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return { mime: "image/png", ext: "png" };
    }
  }
  if (buffer.length >= 3) {
    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return { mime: "image/jpeg", ext: "jpg" };
    }
  }
  if (buffer.length >= 12) {
    // WebP: RIFF....WEBP
    if (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return { mime: "image/webp", ext: "webp" };
    }
  }
  return null;
}

export function detectVideoMimeAndExt(
  buffer: Buffer,
): { mime: string; ext: "mp4" | "webm" } | null {
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    return { mime: "video/mp4", ext: "mp4" };
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return { mime: "video/webm", ext: "webm" };
  }
  return null;
}

export function mapAspectRatioToOpenAiSize(
  aspectRatio: MediaImageAspectRatio | undefined,
  modelId: string,
): string {
  const ratio = aspectRatio ?? "1:1";
  const isDalle3 = modelId.toLowerCase().includes("dall-e-3");
  const isDalle2 = modelId.toLowerCase().includes("dall-e-2");
  if (isDalle2) return "1024x1024";
  switch (ratio) {
    case "16:9":
    case "3:2":
    case "4:3":
      return isDalle3 ? "1792x1024" : "1536x1024";
    case "9:16":
    case "2:3":
    case "3:4":
      return isDalle3 ? "1024x1792" : "1024x1536";
    case "1:1":
    default:
      return "1024x1024";
  }
}

export function buildOpenAiImageEndpointUrl(
  baseUrl: string | null | undefined,
  endpoint: "generations" | "edits",
): string {
  const rawBase = (baseUrl?.trim() || DEFAULT_OPENAI_IMAGE_BASE_URL).replace(/\/+$/, "");
  const normalizedBase = /\/images\/(generations|edits)$/i.test(rawBase)
    ? rawBase.replace(/\/images\/(generations|edits)$/i, "")
    : rawBase;
  return `${normalizedBase}/images/${endpoint}`;
}

export function splitCredentialModelSpec(
  rawModel: string | undefined,
  explicitCredentialId: string | undefined,
  knownCredentialIds: ReadonlySet<string>,
): { credentialId?: string; modelId?: string } {
  const credOverride = explicitCredentialId?.trim() || undefined;
  const trimmedModel = rawModel?.trim() || undefined;
  if (!trimmedModel) {
    return { credentialId: credOverride, modelId: undefined };
  }
  const colonIdx = trimmedModel.indexOf(":");
  if (colonIdx > 0) {
    const maybeCredId = trimmedModel.slice(0, colonIdx).trim();
    const maybeModelId = trimmedModel.slice(colonIdx + 1).trim();
    if (maybeModelId && (knownCredentialIds.has(maybeCredId) || credOverride === maybeCredId)) {
      return { credentialId: credOverride ?? maybeCredId, modelId: maybeModelId };
    }
  }
  return { credentialId: credOverride, modelId: trimmedModel };
}

export async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number,
  label = "media response",
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw Object.assign(
        new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`),
        { code: "media_too_large" },
      );
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw Object.assign(
        new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`),
        { code: "media_too_large" },
      );
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw Object.assign(
          new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`),
          { code: "media_too_large" },
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function estimateBase64DecodedBytes(b64: string): number {
  const cleaned = b64.replace(/\s+/g, "");
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

async function resolveAccessibleMediaCredentials(deps: MediaGenDeps): Promise<MediaCredentialRow[]> {
  if (deps.listCredentials) {
    return deps.listCredentials(deps.userId);
  }
  const accessible = await listAccessibleProviderCredentials(deps.userId, {
    includeShared: true,
    includeGlobal: true,
  });
  return accessible.all;
}

async function resolveMediaCredentialAndModel(input: {
  deps: MediaGenDeps;
  kind: "image" | "video";
  requestedModel?: string;
  explicitCredentialId?: string;
}): Promise<
  | { ok: true; credential: MediaCredentialRow; modelId: string }
  | { ok: false; error: MediaGenError }
> {
  const { deps, kind } = input;
  const creds = await resolveAccessibleMediaCredentials(deps);
  const knownIds = new Set(creds.map((c) => c.id));
  const split = splitCredentialModelSpec(
    input.requestedModel,
    input.explicitCredentialId,
    knownIds,
  );

  if (split.credentialId) {
    let target = creds.find((c) => c.id === split.credentialId) ?? null;
    if (!target && deps.getCredentialById) {
      target = await deps.getCredentialById(split.credentialId);
    } else if (!target) {
      const [row] = await db
        .select()
        .from(providerCredentials)
        .where(eq(providerCredentials.id, split.credentialId))
        .limit(1);
      target = row ?? null;
    }
    if (!target) {
      return fail("credential_not_found", `Provider credential not found: ${split.credentialId}`);
    }
    const canAccess = deps.canAccessCredential
      ? await deps.canAccessCredential(deps.userId, target)
      : await canAccessModelCredential(deps.userId, target);
    if (!canAccess) {
      return fail("forbidden", `Provider credential is not accessible: ${split.credentialId}`);
    }
    const modelId =
      split.modelId ??
      target.modelIdsJson?.find((m) =>
        kind === "image" ? IMAGE_MODEL_HINT_RE.test(m) : VIDEO_MODEL_HINT_RE.test(m),
      ) ??
      (kind === "image" && target.provider === "openai"
        ? DEFAULT_OPENAI_IMAGE_MODEL
        : target.modelIdsJson?.[0]?.trim());
    if (!modelId) {
      return fail(
        "model_required",
        `Specify "model" when using credential "${target.label || target.id}" for ${kind} generation.`,
      );
    }
    return { ok: true, credential: target, modelId };
  }

  // Implicit lookup skips the promotional free chat node unless explicitly targeted.
  const candidates = creds.filter((c) => !isSystemFreeCredentialId(c.id));
  const hintRe = kind === "image" ? IMAGE_MODEL_HINT_RE : VIDEO_MODEL_HINT_RE;

  if (split.modelId) {
    const needle = split.modelId.toLowerCase();
    const explicitMatch = candidates.find((c) =>
      (c.modelIdsJson ?? []).some((m) => m.trim().toLowerCase() === needle),
    );
    if (explicitMatch) {
      return { ok: true, credential: explicitMatch, modelId: split.modelId };
    }
  }

  const hinted = candidates.find((c) =>
    (c.modelIdsJson ?? []).some((m) => hintRe.test(m)),
  );
  if (hinted) {
    const modelId =
      split.modelId ??
      (hinted.modelIdsJson ?? []).find((m) => hintRe.test(m))!.trim();
    return { ok: true, credential: hinted, modelId };
  }

  if (kind === "image") {
    const openAiCred = candidates.find((c) => c.provider === "openai");
    if (openAiCred) {
      return {
        ok: true,
        credential: openAiCred,
        modelId: split.modelId ?? DEFAULT_OPENAI_IMAGE_MODEL,
      };
    }
    const compatCred = candidates.find(
      (c) => c.provider === "openai_compatible" && Boolean(c.baseUrl?.trim()),
    );
    if (compatCred && split.modelId) {
      return { ok: true, credential: compatCred, modelId: split.modelId };
    }
    if (candidates.length === 0) {
      return fail(
        "provider_not_configured",
        "No image-capable provider credential is configured. Add an OpenAI or OpenAI-compatible image credential in Settings -> Models.",
      );
    }
    return fail(
      "unsupported_media_provider",
      "No accessible OpenAI or OpenAI-compatible image credential was found. Add an OpenAI credential or pass credential_id and model for a compatible image endpoint.",
    );
  }

  if (candidates.length === 0) {
    return fail(
      "provider_not_configured",
      "No video-capable provider credential is configured. Add a supported video API credential in Settings -> Models.",
    );
  }
  const first = candidates[0]!;
  return {
    ok: true,
    credential: first,
    modelId: split.modelId ?? first.modelIdsJson?.[0]?.trim() ?? "video-default",
  };
}

function isOpenAiImageProvider(provider: ProviderKind): boolean {
  return provider === "openai" || provider === "openai_compatible";
}

function resolveApiKey(deps: MediaGenDeps, cred: MediaCredentialRow): string {
  const decrypt = deps.decryptApiKey ?? decryptAtRest;
  return decrypt(cred.encryptedApiKey);
}

async function runWithOptionalBackground(input: {
  deps: MediaGenDeps;
  kind: "image_gen" | "video_gen";
  role: string;
  label: string;
  modelId: string;
  provider: string;
  credentialId: string;
  background?: boolean;
  outputHint?: string;
  execute: (abortSignal: AbortSignal) => Promise<MediaGenSuccess | { ok: false; error: MediaGenError }>;
}): Promise<MediaGenResult> {
  if (!input.background) {
    const controller = new AbortController();
    const extSignal = input.deps.abortSignal;
    const onAbort = () => controller.abort(extSignal?.reason);
    if (extSignal) {
      if (extSignal.aborted) controller.abort(extSignal.reason);
      else extSignal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      return await input.execute(controller.signal);
    } finally {
      extSignal?.removeEventListener("abort", onAbort);
    }
  }

  const bg = input.deps.background;
  if (!bg) {
    return fail(
      "background_unavailable",
      "Background media generation is unavailable in this context; retry with background: false.",
    );
  }

  const taskId = crypto.randomUUID();
  const reserved = await reserveBackgroundTaskSlot({
    taskId,
    conversationId: bg.conversationId,
    parentRunId: bg.parentRunId,
    userId: input.deps.userId,
    kind: input.kind,
    role: input.role,
    label: input.label.slice(0, 140),
    modelId: input.modelId,
    provider: input.provider,
    credentialId: input.credentialId,
    permissionMode: bg.permissionMode,
    triggerSource: bg.triggerSource,
  });
  if (!reserved.ok) {
    return fail(reserved.code, reserved.message);
  }

  const taskAbort = new AbortController();
  registerBackgroundTask({
    taskId,
    conversationId: bg.conversationId,
    parentRunId: bg.parentRunId,
    userId: input.deps.userId,
    abort: taskAbort,
  });

  void (async () => {
    try {
      const outcome = await input.execute(taskAbort.signal);
      unregisterBackgroundTask(taskId);
      const status = taskAbort.signal.aborted
        ? "cancelled"
        : outcome.ok
          ? "completed"
          : "failed";
      const summary = outcome.ok
        ? `Generated ${outcome.mime} saved to ${outcome.path} (${outcome.sizeBytes} bytes)`
        : outcome.error.message;
      const [settled] = await db
        .update(backgroundTasks)
        .set({
          status,
          resultSummary: status === "cancelled" ? null : summary,
          logPath: outcome.ok ? outcome.path : null,
          errorCode: outcome.ok ? null : outcome.error.code,
          errorMessage: outcome.ok ? null : outcome.error.message,
          notifyAt: null,
          wakePending: status !== "cancelled",
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")))
        .returning({ id: backgroundTasks.id });
      if (!settled || status === "cancelled") return;
      const notice: BackgroundTaskNotice = {
        taskId,
        kind: input.kind,
        role: input.role,
        modelId: input.modelId,
        status,
        logPath: outcome.ok ? outcome.path : null,
        steps: 1,
        toolCallCount: 1,
        summary,
        errorCode: outcome.ok ? null : outcome.error.code,
        errorMessage: outcome.ok ? null : outcome.error.message,
      };
      if (bg.parentRunId && hasActiveRunHandle(bg.parentRunId)) {
        enqueueRunWakeup(bg.parentRunId, notice);
      } else if (bg.onBackgroundWakeup) {
        await bg.onBackgroundWakeup(bg.conversationId).catch(() => undefined);
      }
    } catch (error) {
      unregisterBackgroundTask(taskId);
      const message = error instanceof Error ? error.message : String(error);
      await db
        .update(backgroundTasks)
        .set({
          status: taskAbort.signal.aborted ? "cancelled" : "failed",
          errorCode: taskAbort.signal.aborted ? "cancelled" : "media_gen_error",
          errorMessage: message.slice(0, 300),
          notifyAt: null,
          wakePending: false,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")))
        .catch(() => undefined);
    }
  })();

  return {
    ok: true,
    taskId,
    status: "running",
    ...(input.outputHint ? { outputPath: input.outputHint } : {}),
    note: `${input.role} launched in background. Continue with other work; you will be automatically notified when it finishes.`,
  };
}

async function readReferenceImage(
  deps: MediaGenDeps,
  rawPath: string,
): Promise<{ buffer: Buffer; mime: string; relativePath: string }> {
  const relPath = sanitizeMediaRelativePath(rawPath, ALLOWED_IMAGE_EXTENSIONS);
  const key = `${deps.workspacePrefix}/${relPath}`;
  const data = await deps.storage.read(key);
  if (!data) {
    throw Object.assign(new Error(`Reference image not found: /workspace/${relPath}`), {
      code: "reference_not_found",
    });
  }
  if (data.byteLength > MEDIA_MAX_REFERENCE_BYTES) {
    throw Object.assign(
      new Error(
        `Reference image exceeds ${Math.round(MEDIA_MAX_REFERENCE_BYTES / (1024 * 1024))} MB limit: /workspace/${relPath}`,
      ),
      { code: "reference_too_large" },
    );
  }
  const detected = detectImageMimeAndExt(data);
  if (!detected) {
    throw Object.assign(
      new Error(`Reference file is not a valid PNG, JPEG, or WebP image: /workspace/${relPath}`),
      { code: "invalid_reference_image" },
    );
  }
  return { buffer: data, mime: detected.mime, relativePath: relPath };
}

function errorFromUnknown(error: unknown, fallbackCode: string): { ok: false; error: MediaGenError } {
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : fallbackCode;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted-key]")
    .replace(/[A-Za-z0-9+/]{120,}={0,2}/g, "[redacted-blob]")
    .slice(0, 400);
  return fail(code, message);
}

/**
 * Generate or edit an image via an accessible cloud OpenAI / OpenAI-compatible
 * image API (`safeFetch` SSRF-guarded, quota-checked, magic-byte verified).
 * Never logs API keys or base64 blobs.
 */
export async function executeGenerateImage(
  rawInput: unknown,
  deps: MediaGenDeps,
): Promise<MediaGenResult> {
  const parsed = GenerateImageInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return fail(
      "validation_error",
      parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
    );
  }
  const input = parsed.data;
  const fetchFn = deps.fetchFn ?? safeFetch;
  const quotaCheck = deps.assertQuota ?? assertWorkspaceQuota;

  const resolved = await resolveMediaCredentialAndModel({
    deps,
    kind: "image",
    requestedModel: input.model,
    explicitCredentialId: input.credential_id,
  });
  if (!resolved.ok) return resolved;

  const { credential, modelId } = resolved;
  if (!isOpenAiImageProvider(credential.provider)) {
    return fail(
      "unsupported_media_provider",
      `Provider "${credential.provider}" is not yet supported for image generation. Configure an OpenAI or OpenAI-compatible image credential.`,
    );
  }
  if (credential.provider === "openai_compatible" && !credential.baseUrl?.trim()) {
    return fail(
      "invalid_provider_config",
      "openai_compatible credentials require a baseUrl for image generation.",
    );
  }

  let outputRelOverride: string | undefined;
  if (input.output_path) {
    try {
      outputRelOverride = sanitizeMediaRelativePath(
        input.output_path,
        ALLOWED_IMAGE_EXTENSIONS,
      );
    } catch (error) {
      return errorFromUnknown(error, "invalid_media_path");
    }
  }

  return runWithOptionalBackground({
    deps,
    kind: "image_gen",
    role: "Image Generation",
    label: input.prompt,
    modelId,
    provider: credential.provider,
    credentialId: credential.id,
    background: input.background,
    outputHint: outputRelOverride ? `/workspace/${outputRelOverride}` : undefined,
    execute: async (signal) => {
      try {
        const apiKey = resolveApiKey(deps, credential);
        const size = mapAspectRatioToOpenAiSize(input.aspect_ratio, modelId);
        const referencePaths = input.reference_paths ?? [];
        let response: Response;

        if (referencePaths.length > 0) {
          const refs = [];
          for (const refPath of referencePaths) {
            refs.push(await readReferenceImage(deps, refPath));
          }
          const url = buildOpenAiImageEndpointUrl(credential.baseUrl, "edits");
          assertSafeOutboundUrl(url);
          const form = new FormData();
          form.append("model", modelId);
          form.append("prompt", input.prompt);
          form.append("size", size);
          for (const ref of refs) {
            const filename = ref.relativePath.split("/").pop() || "reference.png";
            const blob = new Blob([new Uint8Array(ref.buffer)], { type: ref.mime });
            form.append(refs.length > 1 ? "image[]" : "image", blob, filename);
          }
          response = await fetchFn(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
            },
            body: form,
            timeoutMs: MEDIA_FETCH_TIMEOUT_MS,
            signal,
          });
        } else {
          const url = buildOpenAiImageEndpointUrl(credential.baseUrl, "generations");
          assertSafeOutboundUrl(url);
          const body: Record<string, unknown> = {
            model: modelId,
            prompt: input.prompt,
            size,
            n: 1,
          };
          if (!modelId.toLowerCase().startsWith("gpt-image")) {
            body.response_format = "b64_json";
          }
          response = await fetchFn(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            timeoutMs: MEDIA_FETCH_TIMEOUT_MS,
            signal,
          });
        }

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          return fail("image_api_error", sanitizeUpstreamError(response.status, errText));
        }

        const payload = (await response.json()) as {
          data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
        };
        const item = payload?.data?.[0];
        if (!item) {
          return fail("empty_media_response", "Image API returned no image data.");
        }

        let imageBytes: Buffer;
        if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
          const estimated = estimateBase64DecodedBytes(item.b64_json);
          if (estimated > MEDIA_MAX_IMAGE_OUTPUT_BYTES) {
            return fail(
              "media_too_large",
              `Generated image exceeds maximum allowed size (${MEDIA_MAX_IMAGE_OUTPUT_BYTES} bytes).`,
            );
          }
          imageBytes = Buffer.from(item.b64_json, "base64");
          if (imageBytes.byteLength > MEDIA_MAX_IMAGE_OUTPUT_BYTES) {
            return fail(
              "media_too_large",
              `Generated image exceeds maximum allowed size (${MEDIA_MAX_IMAGE_OUTPUT_BYTES} bytes).`,
            );
          }
        } else if (typeof item.url === "string" && item.url.trim()) {
          assertSafeOutboundUrl(item.url.trim());
          const downloadRes = await fetchFn(item.url.trim(), {
            method: "GET",
            timeoutMs: MEDIA_FETCH_TIMEOUT_MS,
            signal,
          });
          if (!downloadRes.ok) {
            return fail(
              "image_download_failed",
              sanitizeUpstreamError(downloadRes.status, ""),
            );
          }
          imageBytes = await readResponseBytesWithLimit(
            downloadRes,
            MEDIA_MAX_IMAGE_OUTPUT_BYTES,
            "Generated image",
          );
        } else {
          return fail("empty_media_response", "Image API returned neither b64_json nor url.");
        }

        const detected = detectImageMimeAndExt(imageBytes);
        if (!detected) {
          return fail(
            "invalid_media_output",
            "Image API returned data that is not a valid PNG, JPEG, or WebP image.",
          );
        }

        const relPath =
          outputRelOverride ??
          `${MEDIA_GENERATED_DIR}/${crypto.randomUUID()}.${detected.ext}`;
        const storageKey = `${deps.workspacePrefix}/${relPath}`;
        await quotaCheck({
          ownerUserId: deps.userId,
          storage: deps.storage,
          newBytes: imageBytes.byteLength,
          existingKey: storageKey,
          ...(deps.quotaBytes !== undefined ? { quotaBytes: deps.quotaBytes } : {}),
        });
        await deps.storage.write(storageKey, imageBytes, detected.mime);
        await invalidateWorkspaceArchive(deps.workspacePrefix).catch(() => undefined);

        return {
          ok: true,
          path: `/workspace/${relPath}`,
          relativePath: relPath,
          mime: detected.mime,
          sizeBytes: imageBytes.byteLength,
          provider: credential.provider,
          model: modelId,
          ...(typeof item.revised_prompt === "string" && item.revised_prompt.trim()
            ? { revisedPrompt: item.revised_prompt.trim().slice(0, 1000) }
            : {}),
        };
      } catch (error) {
        return errorFromUnknown(error, "image_gen_error");
      }
    },
  });
}

/**
 * Generate a video via a registered cloud `VideoProviderAdapter`.
 * Returns explicit `provider_not_configured` / `unsupported_media_provider` when
 * no video-capable credential or adapter is registered (never fakes success).
 */
export async function executeGenerateVideo(
  rawInput: unknown,
  deps: MediaGenDeps,
): Promise<MediaGenResult> {
  const parsed = GenerateVideoInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return fail(
      "validation_error",
      parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
    );
  }
  const input = parsed.data;
  const fetchFn = deps.fetchFn ?? safeFetch;
  const quotaCheck = deps.assertQuota ?? assertWorkspaceQuota;
  const adapters = deps.videoAdapters ?? DEFAULT_VIDEO_ADAPTERS;

  const resolved = await resolveMediaCredentialAndModel({
    deps,
    kind: "video",
    requestedModel: input.model,
    explicitCredentialId: input.credential_id,
  });
  if (!resolved.ok) return resolved;

  const { credential, modelId } = resolved;
  const adapter = adapters.find((entry) => entry.supports(credential, modelId));
  if (!adapter) {
    return fail(
      "unsupported_media_provider",
      `No video generation adapter is configured for provider "${credential.provider}" and model "${modelId}". Configure a supported video provider adapter before calling generate_video.`,
    );
  }

  let outputRelOverride: string | undefined;
  if (input.output_path) {
    try {
      outputRelOverride = sanitizeMediaRelativePath(
        input.output_path,
        ALLOWED_VIDEO_EXTENSIONS,
      );
    } catch (error) {
      return errorFromUnknown(error, "invalid_media_path");
    }
  }

  const durationSeconds =
    input.duration_seconds ?? MEDIA_VIDEO_DEFAULT_DURATION_SECONDS;
  const aspectRatio = input.aspect_ratio ?? "16:9";

  return runWithOptionalBackground({
    deps,
    kind: "video_gen",
    role: "Video Generation",
    label: input.prompt,
    modelId,
    provider: credential.provider,
    credentialId: credential.id,
    background: input.background,
    outputHint: outputRelOverride ? `/workspace/${outputRelOverride}` : undefined,
    execute: async (signal) => {
      try {
        const startImage = input.start_image_path
          ? await readReferenceImage(deps, input.start_image_path)
          : undefined;
        const apiKey = resolveApiKey(deps, credential);
        const generated = await adapter.generate({
          prompt: input.prompt,
          model: modelId,
          credential,
          apiKey,
          durationSeconds,
          aspectRatio,
          startImage,
          fetchFn,
          abortSignal: signal,
        });
        if (generated.bytes.byteLength > MEDIA_MAX_VIDEO_OUTPUT_BYTES) {
          return fail(
            "media_too_large",
            `Generated video exceeds maximum allowed size (${MEDIA_MAX_VIDEO_OUTPUT_BYTES} bytes).`,
          );
        }
        const detected = detectVideoMimeAndExt(generated.bytes);
        if (!detected) {
          return fail(
            "invalid_media_output",
            "Video adapter returned data that is not a valid MP4 or WebM video.",
          );
        }
        const relPath =
          outputRelOverride ??
          `${MEDIA_GENERATED_DIR}/${crypto.randomUUID()}.${detected.ext}`;
        const storageKey = `${deps.workspacePrefix}/${relPath}`;
        await quotaCheck({
          ownerUserId: deps.userId,
          storage: deps.storage,
          newBytes: generated.bytes.byteLength,
          existingKey: storageKey,
          ...(deps.quotaBytes !== undefined ? { quotaBytes: deps.quotaBytes } : {}),
        });
        await deps.storage.write(storageKey, generated.bytes, detected.mime);
        await invalidateWorkspaceArchive(deps.workspacePrefix).catch(() => undefined);

        return {
          ok: true,
          path: `/workspace/${relPath}`,
          relativePath: relPath,
          mime: detected.mime,
          sizeBytes: generated.bytes.byteLength,
          provider: credential.provider,
          model: modelId,
          durationSeconds: generated.durationSeconds ?? durationSeconds,
        };
      } catch (error) {
        return errorFromUnknown(error, "video_gen_error");
      }
    },
  });
}

/**
 * Factory returning `SELF_TOOL_REGISTRY`-compatible deferred tool specs for
 * `generate_image` and `generate_video` (zero Step 0 token tax when placed
 * behind `tool_search`).
 */
export function createMediaGenSelfTools(
  resolveDeps: (userId: string) => Promise<MediaGenDeps>,
): MediaSelfToolSpec[] {
  return [
    {
      name: "generate_image",
      description:
        "Generate or edit an image using an accessible cloud OpenAI or OpenAI-compatible image API credential and save the PNG/JPEG/WebP result to the workspace (default .generated/<id>.<ext>). Never uses local GPU inference.",
      schema: GenerateImageInputSchema,
      run: async (ctx, args) => executeGenerateImage(args, await resolveDeps(ctx.userId)),
    },
    {
      name: "generate_video",
      description:
        "Generate a short video clip (MP4/WebM) using a configured cloud video provider adapter and save it to the workspace. Returns provider_not_configured or unsupported_media_provider if no supported video adapter/credential is configured.",
      schema: GenerateVideoInputSchema,
      run: async (ctx, args) => executeGenerateVideo(args, await resolveDeps(ctx.userId)),
    },
  ];
}
