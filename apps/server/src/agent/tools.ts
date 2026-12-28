import { isUtf8 } from "node:buffer";
import path from "node:path";
import { jsonSchema, tool, type ToolSet } from "ai";
import { applySmartEdit, withFileMutationLock } from "./edit-format.js";
import { formatKeepEndsPreview } from "./tool-output-persistence.js";
import { globToRegExp } from "../lib/glob.js";
import {
  DOC_EXTENSIONS,
  MAX_READ_IMAGE_BYTES,
  MAX_READ_PDF_BYTES,
  detectImageMime,
  extractReadImage,
  extractReadPdf,
  findSimilarNames,
  formatDirectoryPage,
  formatTextPage,
  isBinaryBuffer,
  isPdfEncrypted,
} from "./read-format.js";
import {
  MAX_TODO_ITEMS,
  OVO_TARGET_DEVICE_PARAM,
  extractOvoTargetDevice,
  formatTodoSummary,
  isNoActionChannel,
  isReservedCloudTarget,
  normalizeTodoItems,
  stripOvoTargetDevice,
  type PermissionMode,
  type RunStreamEvent,
  type ToolResultImage,
  type TriggerSource,
} from "@helloovo/shared";
import { permissionEngine, type PolicyRule, type SavedApproval } from "../security/permission-engine.js";
import type { SandboxExecResult } from "./sandbox.js";
import type { WorkspaceStorage } from "../storage/index.js";

export const EXEC_AUTO_BACKGROUND_MS = 30_000;
import {
  WorkspaceQuotaExceededError,
  assertWorkspaceQuota,
} from "../storage/quota.js";
import { fetchWebPage, searxngSearch, type SearchResult } from "./search.js";
import type { SandboxInstance, SandboxProvider } from "./sandbox.js";
import type { RunEventInput } from "./event-bus.js";
import {
  appendToMemory,
  getMemorySoftLimitWarning,
  searchMemoryChunks,
  updateMemoryDocument,
} from "../memory/service.js";
import {
  invalidateSkillsIndex,
  shouldInvalidateSkillsForPath,
} from "../skills/registry.js";
import { invalidateWorkspaceArchive } from "./workspace-archive-cache.js";
import {
  executeFileTransfer,
  type FileTransferInput,
  type FileTransferResult,
} from "./file-transfer.js";
import { getSelfConfigSecretFields } from "./self-tools.js";
import { asRecord } from "../lib/value.js";

export { READ_CHANNEL_ATTACHMENT_TOOL } from "../channels/attachments.js";

export const OFFLOAD_THRESHOLD_BYTES = 48 * 1024;

export const FROZEN_TOOL_NAMES = [
  "read_file",
  "write_file",
  "edit_file",
  "file_transfer",
  "glob",
  "grep",
  "exec",
  "web_search",
  "web_fetch",
  "message",
  "memory_search",
  "memory_save",
  "memory_update_doc",
  "delegate_subagent",
  "manage_task",
  "todowrite",
  "tool_search",
  "call_tool",
] as const;

export const SUBAGENT_TOOL_NAMES = [
  "read_file",
  "write_file",
  "edit_file",
  "file_transfer",
  "glob",
  "grep",
  "exec",
  "web_search",
  "web_fetch",
  "memory_search",
] as const;

export const VOICE_TOOL_NAMES = [
  "delegate_subagent",
  "manage_task",
  "web_search",
] as const;

export interface ToolContext {
  runId: string;
  conversationId: string;
  userId: string;
  permissionMode: PermissionMode;
  unattended: boolean;
  triggerSource: TriggerSource;
  workspaceId?: string;
  workspacePrefix: string;
  storage: WorkspaceStorage;
  sandboxProvider: SandboxProvider;
  getSandbox: () => Promise<SandboxInstance>;
  onCloudFileWrite?: (relPath: string, data: string | Buffer) => Promise<void>;
  afterSandboxExec?: () => Promise<void>;
  emit: (payload: RunEventInput) => RunStreamEvent;
  recordToolImages?: (toolCallId: string, images: ToolResultImage[]) => void;
  requestApproval: (input: {
    toolCallId: string;
    toolName: string;
    targetDevice?: string | null;
    args: Record<string, unknown>;
    requiresSecret?: boolean;
    secretFields?: string[];
  }) => Promise<{
    approved: boolean;
    reason?: string;
    secretValues?: Record<string, string>;
  }>;
  managedRules?: PolicyRule[];
  savedApprovals?: Array<SavedApproval | string>;
  searchFn?: typeof searxngSearch;
  mcpSearchTools?: (
    query: string,
    targetDevice?: string,
  ) => Promise<
    Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
      deviceId?: string;
      deviceName?: string;
      ownerName?: string;
    }>
  >;
  resolveMcpTool?: (
    toolName: string,
    targetDevice?: string,
  ) => Promise<{ toolName: string; targetDevice?: string | null } | null>;
  mcpCallTool?: (
    toolName: string,
    args: Record<string, unknown>,
    targetDevice?: string,
    secretValues?: Record<string, string>,
  ) => Promise<unknown>;
  fileTransfer?: (input: FileTransferInput) => Promise<FileTransferResult>;
  runSubagent?: (input: {
    task: string;
    role?: string;
    mode?: "plan" | "inherit";
    model?: string;
    reasoning?: string;
    maxSteps?: number;
    background?: boolean;
    toolCallId: string;
    abortSignal?: AbortSignal;
  }) => Promise<{
    ok: boolean;
    taskId?: string;
    status?: "running" | "completed" | "failed" | "cancelled";
    role?: string;
    model?: string;
    provider?: string;
    reasoning?: string;
    summary?: string;
    note?: string;
    steps?: number;
    toolCallCount?: number;
    aborted?: boolean;
    error?: { code: string; message: string };
  }>;
  manageTasks?: (input: {
    action: "list" | "status" | "kill" | "send" | "fork";
    taskId?: string;
    message?: string;
    model?: string;
    reasoning?: string;
    background?: boolean;
  }) => Promise<unknown>;
  runBackgroundExec?: (input: {
    command: string;
    cwd?: string;
    timeoutSeconds: number;
    targetDevice: string | null;
    toolCallId: string;
    adopted?: {
      promise: Promise<SandboxExecResult>;
      abort: AbortController;
    };
  }) => Promise<{
    ok: boolean;
    taskId?: string;
    status?: "running";
    note?: string;
    error?: { code: string; message: string };
  }>;
  autoBackgroundMs?: number;
  callDeviceBuiltin?: (
    targetDevice: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  sendExternalMessage?: (input: {
    channel: string;
    text: string;
    conversationId?: string;
    toolCallId: string;
  }) => Promise<{ ok: boolean; message: string }>;
  isVisionModel?: boolean;
  /** Whether the target model + endpoint accepts native application/pdf input. */
  supportsPdf?: boolean;
  /** True for group-chat channel mirrors: personal memory is hard-forbidden. */
  isGroupChannel?: boolean;
  /** True for scheduled Dream runs: permits memory_update_doc (never Soul). */
  isDreamRun?: boolean;
  /** Tool call IDs already approved (used by durable approval resume). */
  preApprovedToolCallIds?: Set<string>;
}

function errorResult(code: string, message: string) {
  return { ok: false, error: { code, message } };
}

function isOkResult(result: unknown): boolean {
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (record.ok === false) return false;
    if (record.error) return false;
  }
  return true;
}

export interface ExtractedScreenshot {
  data: string;
  mime: string;
  format: "jpeg" | "png";
  metadata: Record<string, unknown>;
}

/**
 * Extract a Co-Browser screenshot payload from either a direct action result
 * or an MCP `callTool` wrapper (`{ ok: true, result: { content: [{ text }] } }`).
 */
export function extractCobrowserScreenshot(output: unknown): ExtractedScreenshot | null {
  if (!output || typeof output !== "object") return null;
  const outer = output as Record<string, unknown>;
  if (outer.ok === false) return null;

  let candidate: Record<string, unknown> | null = null;
  const inner = outer.result;
  if (inner && typeof inner === "object") {
    const innerObj = inner as Record<string, unknown>;
    if (innerObj.action === "screenshot" && typeof innerObj.data === "string") {
      candidate = innerObj;
    } else if (innerObj.result && typeof innerObj.result === "object") {
      const nested = innerObj.result as Record<string, unknown>;
      if (nested.action === "screenshot" && typeof nested.data === "string") {
        candidate = nested;
      }
    } else if (Array.isArray(innerObj.content)) {
      for (const item of innerObj.content) {
        if (!item || typeof item !== "object") continue;
        const part = item as Record<string, unknown>;
        if (part.type !== "text" || typeof part.text !== "string") continue;
        try {
          const parsed = JSON.parse(part.text) as Record<string, unknown>;
          const parsedResult =
            parsed && typeof parsed.result === "object" && parsed.result
              ? (parsed.result as Record<string, unknown>)
              : parsed;
          if (
            parsed.ok !== false &&
            parsedResult.action === "screenshot" &&
            typeof parsedResult.data === "string"
          ) {
            candidate = parsedResult;
            break;
          }
        } catch {
          // non-JSON text part
        }
      }
    }
  } else if (outer.action === "screenshot" && typeof outer.data === "string") {
    candidate = outer;
  }

  if (!candidate) return null;
  const data = typeof candidate.data === "string" ? candidate.data : "";
  const mime = typeof candidate.mime === "string" ? candidate.mime : "";
  if (!data || !mime.startsWith("image/")) return null;
  const format = candidate.format === "png" || mime === "image/png" ? "png" : "jpeg";
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (key === "data" || key === "base64") continue;
    metadata[key] = value;
  }
  return { data, mime, format, metadata };
}

export async function offloadToolResult(
  ctx: Pick<ToolContext, "workspacePrefix" | "storage">,
  toolCallId: string,
  toolName: string,
  result: unknown,
): Promise<unknown> {
  if (toolName === "read_file" || toolName === "skill" || toolName === "todowrite") return result;
  if (extractCobrowserScreenshot(result) || extractReadImage(result) || extractReadPdf(result)) return result;
  const serialized =
    typeof result === "string" ? result : JSON.stringify(result ?? null);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes <= OFFLOAD_THRESHOLD_BYTES) return result;
  const safeId = toolCallId.replace(/[^A-Za-z0-9_-]/g, "_");
  const key = `${ctx.workspacePrefix}/.offload/${safeId}.txt`;
  await ctx.storage.write(key, serialized, "text/plain");
  const savedPath = `/workspace/.offload/${safeId}.txt`;
  return {
    offloaded: true,
    path: savedPath,
    bytes,
    preview: formatKeepEndsPreview(serialized, savedPath),
  };
}

function summaryOf(result: unknown): string {
  try {
    const shot = extractCobrowserScreenshot(result);
    if (shot) {
      return JSON.stringify({ ok: true, result: { ...shot.metadata, dataOmitted: true } }).slice(0, 1600);
    }
    const readImg = extractReadImage(result);
    if (readImg) {
      return JSON.stringify({
        ok: true,
        type: "image",
        path: readImg.path,
        mime: readImg.mime,
        sizeBytes: readImg.sizeBytes,
        dataOmitted: true,
      }).slice(0, 1600);
    }
    const readPdf = extractReadPdf(result);
    if (readPdf) {
      return JSON.stringify({
        ok: true,
        type: "pdf",
        path: readPdf.path,
        mime: readPdf.mime,
        sizeBytes: readPdf.sizeBytes,
        dataOmitted: true,
      }).slice(0, 1600);
    }
    if (result && typeof result === "object") {
      const rec = result as Record<string, unknown>;
      if (rec.ok === true && Array.isArray(rec.todos) && typeof rec.summary === "string") {
        return rec.summary.slice(0, 1600);
      }
    }
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return text.slice(0, 1600);
  } catch {
    return "[unserializable result]";
  }
}

export function normalizeCloudWorkspacePath(rawPath: string): string {
  let clean = rawPath.trim().replace(/\\/g, "/");
  if (/^\/workspace(?:\/|$)/.test(clean)) {
    clean = clean.slice("/workspace".length);
  }
  return clean.replace(/^\.?\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

function workspaceKey(ctx: Pick<ToolContext, "workspacePrefix">, path: string): string {
  const clean = normalizeCloudWorkspacePath(path);
  if (!clean || clean.includes("..")) {
    throw Object.assign(new Error("Invalid workspace path"), { code: "invalid_path" });
  }
  return `${ctx.workspacePrefix}/${clean}`;
}

function relativeToPrefix(ctx: Pick<ToolContext, "workspacePrefix">, key: string): string {
  const prefix = `${ctx.workspacePrefix}/`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

type ToolExecute = (
  input: unknown,
  opts: {
    toolCallId: string;
    signal?: AbortSignal;
    secretValues?: Record<string, string>;
  },
) => Promise<unknown>;

const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const ALLOWED_SCREENSHOT_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

async function persistScreenshotImage(
  ctx: Pick<ToolContext, "workspaceId" | "workspacePrefix" | "storage">,
  toolCallId: string,
  shot: ExtractedScreenshot,
): Promise<ToolResultImage[] | undefined> {
  if (!ctx.workspaceId) return undefined;
  if (!ALLOWED_SCREENSHOT_MIMES.has(shot.mime.toLowerCase())) {
    console.warn("[tools] refused unsupported screenshot mime", shot.mime);
    return undefined;
  }
  const safeId = toolCallId.replace(/[^A-Za-z0-9_-]/g, "_");
  const ext = shot.format === "png" ? "png" : "jpg";
  const relPath = `.screenshots/${safeId}.${ext}`;
  const key = `${ctx.workspacePrefix}/${relPath}`;
  try {
    // Reject oversized base64 payloads before decoding into a Buffer.
    if (shot.data.length > Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 4) {
      console.warn("[tools] screenshot exceeded max size limit");
      return undefined;
    }
    const bytes = Buffer.from(shot.data, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SCREENSHOT_BYTES) return undefined;
    await ctx.storage.write(key, bytes, shot.mime);
    const width = typeof shot.metadata.width === "number" ? shot.metadata.width : undefined;
    const height = typeof shot.metadata.height === "number" ? shot.metadata.height : undefined;
    return [
      {
        url: `/api/workspaces/${encodeURIComponent(ctx.workspaceId)}/files/raw?path=${encodeURIComponent(relPath)}`,
        mime: shot.mime,
        name: `screenshot.${ext}`,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      },
    ];
  } catch (error) {
    console.warn("[tools] failed to persist screenshot image", error);
    return undefined;
  }
}

function finalizeAndEmit(
  ctx: ToolContext,
  toolCallId: string,
  toolName: string,
  result: unknown,
  startedAt: number,
): Promise<unknown> {
  return (async () => {
    const shot = extractCobrowserScreenshot(result);
    const images = shot ? await persistScreenshotImage(ctx, toolCallId, shot) : undefined;
    if (images && images.length > 0) {
      ctx.recordToolImages?.(toolCallId, images);
    }
    const offloaded = await offloadToolResult(ctx, toolCallId, toolName, result);
    ctx.emit({
      type: "tool_result",
      toolCallId,
      toolName,
      ok: isOkResult(result),
      durationMs: Date.now() - startedAt,
      summary: summaryOf(offloaded),
      ...(images && images.length > 0 ? { images } : {}),
    });
    return offloaded;
  })();
}

async function executeWithPolicy(
  ctx: ToolContext,
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  handler: ToolExecute,
  opts: {
    unwrappedName?: string;
    unwrappedArgs?: Record<string, unknown>;
    targetDevice?: string | null;
    requiresSecret?: boolean;
    secretFields?: string[];
    abortSignal?: AbortSignal;
  } = {},
): Promise<unknown> {
  const started = Date.now();
  const policyName = opts.unwrappedName ?? toolName;
  const rawPolicyArgs = opts.unwrappedArgs ?? args;
  const extracted = extractOvoTargetDevice(rawPolicyArgs);
  const policyArgs = extracted.args;
  const explicitTarget =
    opts.targetDevice !== undefined
      ? opts.targetDevice && !isReservedCloudTarget(opts.targetDevice)
        ? opts.targetDevice.trim()
        : null
      : null;
  const targetDevice =
    opts.targetDevice !== undefined ? explicitTarget : extracted.targetDevice;
  if (policyName === "exec" && !targetDevice) {
    if (!ctx.sandboxProvider.enabled) {
      return finalizeAndEmit(
        ctx,
        toolCallId,
        toolName,
        errorResult(
          "sandbox_disabled",
          "Cloud sandbox is not configured; pass ovo_target_device for a paired device.",
        ),
        started,
      );
    }
    if (ctx.sandboxProvider.ensureReachable) {
      try {
        await ctx.sandboxProvider.ensureReachable();
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "sandbox_offline";
        if (code === "sandbox_offline") {
          return finalizeAndEmit(
            ctx,
            toolCallId,
            toolName,
            errorResult(
              "sandbox_offline",
              error instanceof Error
                ? error.message
                : "Cloud sandbox is offline or unreachable; continue without cloud exec or route to an online device via ovo_target_device.",
            ),
            started,
          );
        }
        throw error;
      }
    }
  }
  const decision = permissionEngine.evaluate({
    mode: ctx.permissionMode,
    toolName: policyName,
    args: policyArgs,
    targetDevice,
    isolatedSandbox: policyName === "exec" && !targetDevice,
    unattended: ctx.unattended,
    isDreamRun: ctx.isDreamRun,
    managedRules: ctx.managedRules,
    savedApprovals: ctx.savedApprovals,
  });
  if (decision.verdict === "deny") {
    return finalizeAndEmit(
      ctx,
      toolCallId,
      toolName,
      errorResult("forbidden", decision.reason),
      started,
    );
  }
  const requiresSecret = opts.requiresSecret === true && (opts.secretFields?.length ?? 0) > 0;
  if (requiresSecret && ctx.unattended) {
    return finalizeAndEmit(
      ctx,
      toolCallId,
      toolName,
      errorResult("forbidden", "Secret input requires an interactive approval"),
      started,
    );
  }
  const preApproved = ctx.preApprovedToolCallIds?.has(toolCallId) === true;
  let secretValues: Record<string, string> | undefined;
  if ((decision.verdict === "ask" || requiresSecret) && !(preApproved && !requiresSecret)) {
    const approval = await ctx.requestApproval({
      toolCallId,
      toolName: policyName,
      targetDevice,
      args: policyArgs,
      ...(requiresSecret ? { requiresSecret: true, secretFields: opts.secretFields } : {}),
    });
    if (!approval.approved) {
      return finalizeAndEmit(
        ctx,
        toolCallId,
        toolName,
        errorResult("approval_denied", approval.reason ?? "Rejected by user"),
        started,
      );
    }
    secretValues = approval.secretValues;
  }
  try {
    const result = await handler(args, {
      toolCallId,
      signal: opts.abortSignal,
      secretValues,
    });
    return finalizeAndEmit(ctx, toolCallId, toolName, result, started);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "tool_error";
    const message = error instanceof Error ? error.message : String(error);
    return finalizeAndEmit(
      ctx,
      toolCallId,
      toolName,
      errorResult(code, message),
      started,
    );
  }
}

function frozenTool(
  ctx: ToolContext,
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  handler: ToolExecute,
) {
  return tool({
    description,
    inputSchema: jsonSchema(inputSchema as never),
    execute: async (input, execOpts) => {
      return executeWithPolicy(
        ctx,
        execOpts.toolCallId,
        name,
        asRecord(input),
        handler,
        { abortSignal: execOpts.abortSignal },
      );
    },
  });
}

const TARGET_DEVICE_PROP = {
  type: "string",
  description:
    'Optional paired device name or ID via ovo_target_device. Leave empty or pass "server" (reserved: server/cloud/sandbox) to run in the cloud.',
};

function createRoutedHandler(
  ctx: ToolContext,
  toolName: string,
  cloudHandler: ToolExecute,
  deviceArgMapper?: (args: Record<string, unknown>) => Record<string, unknown>,
): ToolExecute {
  return async (input, opts) => {
    const { targetDevice, args } = extractOvoTargetDevice(asRecord(input));
    if (!targetDevice) {
      return cloudHandler(args, opts);
    }
    if (!ctx.callDeviceBuiltin) {
      return errorResult(
        "device_offline",
        `Device routing is unavailable for ovo_target_device "${targetDevice}"`,
      );
    }
    const mapped = deviceArgMapper ? deviceArgMapper(args) : args;
    return ctx.callDeviceBuiltin(targetDevice, toolName, mapped);
  };
}

async function afterCloudFileWrite(
  ctx: Pick<ToolContext, "userId" | "storage" | "workspacePrefix" | "onCloudFileWrite">,
  relPath: string,
  content: string,
): Promise<void> {
  await invalidateWorkspaceArchive(ctx.workspacePrefix).catch(() => undefined);
  if (shouldInvalidateSkillsForPath(relPath)) {
    await invalidateSkillsIndex(ctx.userId, ctx.storage, ctx.workspacePrefix);
  }
  await ctx.onCloudFileWrite?.(relPath, content).catch(() => undefined);
}

export function createFrozenTools(ctx: ToolContext): ToolSet {
  const readFileHandler = createRoutedHandler(ctx, "read_file", async (input) => {
    const args = asRecord(input);
    const rawPath = String(args.path ?? "").trim();
    const cleanedPath = normalizeCloudWorkspacePath(rawPath);
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;

    if (cleanedPath.includes("..")) {
      return errorResult("invalid_path", "Invalid workspace path");
    }

    const listDirEntries = async (dirRel: string) => {
      const prefix = dirRel ? `${ctx.workspacePrefix}/${dirRel}` : ctx.workspacePrefix;
      const objects = await ctx.storage.list(prefix, { limit: 2000 });
      const rootPrefix = `${ctx.workspacePrefix}/`;
      const folderPrefix = dirRel ? `${dirRel}/` : "";
      const seen = new Map<string, boolean>();
      for (const obj of objects) {
        const rel = obj.key.startsWith(rootPrefix) ? obj.key.slice(rootPrefix.length) : obj.key;
        if (!rel || (folderPrefix && !rel.startsWith(folderPrefix))) continue;
        if (!dirRel && (rel.startsWith(".offload/") || rel.startsWith(".screenshots/"))) continue;
        const remainder = folderPrefix ? rel.slice(folderPrefix.length) : rel;
        if (!remainder) continue;
        const slash = remainder.indexOf("/");
        if (slash !== -1) {
          seen.set(`${remainder.slice(0, slash)}/`, true);
        } else {
          seen.set(remainder, false);
        }
      }
      return [...seen.entries()]
        .sort((a, b) => Number(b[1]) - Number(a[1]) || a[0].localeCompare(b[0]))
        .map(([name]) => name);
    };

    if (!cleanedPath || rawPath === "." || rawPath.endsWith("/")) {
      const entries = await listDirEntries(cleanedPath);
      if (cleanedPath && entries.length === 0) {
        return errorResult("not_found", `File or directory not found: ${rawPath}`);
      }
      return formatDirectoryPage(cleanedPath || ".", entries, { offset, limit });
    }

    const data = await ctx.storage.read(workspaceKey(ctx, cleanedPath));
    if (!data) {
      const dirEntries = await listDirEntries(cleanedPath);
      if (dirEntries.length > 0) {
        return formatDirectoryPage(cleanedPath, dirEntries, { offset, limit });
      }
      const parentDir = path.posix.dirname(cleanedPath);
      const siblings = await listDirEntries(parentDir === "." ? "" : parentDir).catch(() => []);
      const base = path.posix.basename(cleanedPath);
      const suggestions = findSimilarNames(
        siblings.map((entry) => entry.replace(/\/$/, "")),
        base,
      ).map((name) => (parentDir === "." ? name : `${parentDir}/${name}`));
      const message =
        suggestions.length > 0
          ? `File not found: ${rawPath}\n\nDid you mean one of these?\n${suggestions.join("\n")}`
          : `File not found: ${rawPath}`;
      return errorResult("not_found", message);
    }

    const ext = path.posix.extname(cleanedPath.toLowerCase());
    if (ext === ".pdf") {
      if (isPdfEncrypted(data)) {
        return errorResult(
          "pdf_encrypted",
          `This PDF is password-protected or encrypted (${cleanedPath}). Please provide an unencrypted copy.`,
        );
      }
      if (data.byteLength > MAX_READ_PDF_BYTES) {
        return errorResult(
          "media_too_large",
          `PDF exceeds ${Math.round(MAX_READ_PDF_BYTES / (1024 * 1024))} MB native limit: ${cleanedPath}. Use exec in the cloud sandbox with Python (pypdf / pymupdf) to inspect or split specific pages.`,
        );
      }
      if (ctx.supportsPdf !== true) {
        return {
          ok: true,
          type: "pdf_unsupported",
          path: cleanedPath,
          mime: "application/pdf",
          sizeBytes: data.byteLength,
          note: `This model/endpoint does not support native PDF input (${cleanedPath}). Use exec in the cloud sandbox with Python (pypdf / pymupdf to extract text, or render pages to PNG and inspect with read_file on a vision model).`,
        };
      }
      return {
        ok: true,
        type: "pdf",
        path: cleanedPath,
        mime: "application/pdf",
        sizeBytes: data.byteLength,
        data: data.toString("base64"),
      };
    }
    if (DOC_EXTENSIONS.has(ext)) {
      const hint =
        ext === ".xlsx" || ext === ".xlsm" || ext === ".xls"
          ? "openpyxl / pandas (read both data_only=True and data_only=False for formulas; inspect merged_cells and xl/media/ if needed)"
          : ext === ".docx" || ext === ".doc"
            ? "python-docx"
            : "python-pptx";
      return errorResult(
        "binary_file",
        `Cannot read binary document directly: ${cleanedPath}. Use exec in the cloud sandbox with Python (${hint}).`,
      );
    }

    const imageMime = detectImageMime(cleanedPath, data);
    if (imageMime) {
      if (data.byteLength > MAX_READ_IMAGE_BYTES) {
        return errorResult(
          "media_too_large",
          `Image exceeds ${Math.round(MAX_READ_IMAGE_BYTES / (1024 * 1024))} MB limit: ${rawPath}`,
        );
      }
      return {
        ok: true,
        type: "image",
        path: cleanedPath,
        mime: imageMime,
        sizeBytes: data.byteLength,
        data: data.toString("base64"),
      };
    }

    if (isBinaryBuffer(data)) {
      return errorResult("binary_file", `Cannot read binary file: ${rawPath}`);
    }

    return formatTextPage(cleanedPath, data.toString("utf8"), { offset, limit });
  });

  const readFile = tool({
    description:
      "Read a file or directory from the workspace or a paired device. Supports text (1-based <line>: <content>, offset/limit capped at 2000 lines / 50 KB), images (PNG/JPEG/GIF/WebP), native PDFs (<= 20 MiB for PDF-capable native models; encrypted PDFs are rejected), and directories. For Excel/Word/PPT, scanned/large PDFs, or non-PDF models, use exec in the cloud sandbox with Python (openpyxl/pandas/pypdf/pymupdf/python-docx).",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
        ovo_target_device: TARGET_DEVICE_PROP,
      },
      required: ["path"],
      additionalProperties: false,
    } as never),
    execute: async (input, execOpts) => {
      return executeWithPolicy(
        ctx,
        execOpts.toolCallId,
        "read_file",
        asRecord(input),
        readFileHandler,
        { abortSignal: execOpts.abortSignal },
      );
    },
    toModelOutput: ({ output }) => {
      const pdf = extractReadPdf(output);
      if (pdf) {
        if (ctx.supportsPdf !== true) {
          return {
            type: "text",
            value: JSON.stringify({
              ok: true,
              type: "pdf_unsupported",
              path: pdf.path,
              mime: pdf.mime,
              sizeBytes: pdf.sizeBytes,
              note: `This model/endpoint does not support native PDF input (${pdf.path}). Use exec in the cloud sandbox with Python (pypdf / pymupdf to extract text, or render pages to PNG and inspect with read_file on a vision model).`,
            }),
          };
        }
        if (isPdfEncrypted(Buffer.from(pdf.data, "base64"))) {
          return {
            type: "text",
            value: JSON.stringify({
              ok: false,
              error: {
                code: "pdf_encrypted",
                message: `This PDF is password-protected or encrypted (${pdf.path}). Please provide an unencrypted copy.`,
              },
            }),
          };
        }
        return {
          type: "content",
          value: [
            {
              type: "text",
              text: `PDF read successfully: ${pdf.path} [${pdf.mime}, ${pdf.sizeBytes} bytes]`,
            },
            {
              type: "file",
              mediaType: pdf.mime,
              data: { type: "data", data: pdf.data },
              filename: path.posix.basename(pdf.path),
            },
          ],
        };
      }
      const img = extractReadImage(output);
      if (!img) {
        return { type: "json", value: (output ?? null) as never };
      }
      if (ctx.isVisionModel === false) {
        return {
          type: "text",
          value: JSON.stringify({
            ok: true,
            type: "image",
            path: img.path,
            mime: img.mime,
            sizeBytes: img.sizeBytes,
            note: "Image file read, but this model does not support inline vision.",
          }),
        };
      }
      return {
        type: "content",
        value: [
          {
            type: "text",
            text: `Image read successfully: ${img.path} [${img.mime}, ${img.sizeBytes} bytes]`,
          },
          {
            type: "file",
            mediaType: img.mime,
            data: { type: "data", data: img.data },
            filename: path.posix.basename(img.path),
          },
        ],
      };
    },
  });

  const writeFile = frozenTool(
    ctx,
    "write_file",
    "Write or overwrite a text file in the workspace or on a paired device.",
    {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        ovo_target_device: TARGET_DEVICE_PROP,
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    createRoutedHandler(ctx, "write_file", async (input) => {
      const args = asRecord(input);
      const path = String(args.path ?? "");
      const content = String(args.content ?? "");
      const key = workspaceKey(ctx, path);
      return withFileMutationLock(key, async () => {
        try {
          await assertWorkspaceQuota({
            ownerUserId: ctx.userId,
            storage: ctx.storage,
            newBytes: Buffer.byteLength(content, "utf8"),
            existingKey: key,
          });
        } catch (err) {
          if (err instanceof WorkspaceQuotaExceededError) {
            return errorResult(err.code, err.message);
          }
          throw err;
        }
        await ctx.storage.write(key, content, "text/plain");
        const cleanPath = normalizeCloudWorkspacePath(path);
        await afterCloudFileWrite(ctx, cleanPath, content);
        return { ok: true, path: cleanPath, bytes: Buffer.byteLength(content) };
      });
    }),
  );

  const fileTransferTool = frozenTool(
    ctx,
    "file_transfer",
    "Copy or move a file or entire folder recursively between the cloud workspace ('server') and any online paired device (or between two devices).",
    {
      type: "object",
      properties: {
        src_device: {
          type: "string",
          description: "Source site: 'server' or an online paired device name/owner/id.",
        },
        src_path: {
          type: "string",
          description: "Source file or directory path.",
        },
        dst_device: {
          type: "string",
          description: "Destination site: 'server' or an online paired device name/owner/id.",
        },
        dst_path: {
          type: "string",
          description: "Destination file or directory path.",
        },
        mode: {
          type: "string",
          enum: ["copy", "move"],
          description: "Defaults to 'copy'. 'move' currently supports server sources only.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting existing destination files (default false).",
        },
      },
      required: ["src_device", "src_path", "dst_device", "dst_path"],
      additionalProperties: false,
    },
    async (input) => {
      const args = asRecord(input);
      const transferInput: FileTransferInput = {
        src_device: String(args.src_device ?? ""),
        src_path: String(args.src_path ?? ""),
        dst_device: String(args.dst_device ?? ""),
        dst_path: String(args.dst_path ?? ""),
        mode: args.mode === "move" ? "move" : "copy",
        overwrite: Boolean(args.overwrite),
      };
      if (ctx.fileTransfer) return ctx.fileTransfer(transferInput);
      return executeFileTransfer(ctx, transferInput);
    },
  );

  const editFile = frozenTool(
    ctx,
    "edit_file",
    "Edit a file by replacing exact text (omitting read_file's '1: ' line-number prefix). By default old_text must match exactly once; pass replace_all=true to replace every occurrence. Preserves CRLF/LF endings and retries Unicode quote/dash/space and trailing-whitespace variants if needed.",
    {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        replace_all: {
          type: "boolean",
          description: "Replace every occurrence of old_text. When false (default), old_text must match exactly once.",
        },
        ovo_target_device: TARGET_DEVICE_PROP,
      },
      required: ["path", "old_text", "new_text"],
      additionalProperties: false,
    },
    createRoutedHandler(
      ctx,
      "edit_file",
      async (input) => {
        const args = asRecord(input);
        const filePath = String(args.path ?? "");
        const oldText = String(args.old_text ?? "");
        const newText = String(args.new_text ?? "");
        const replaceAll = args.replace_all === true;
        const key = workspaceKey(ctx, filePath);
        return withFileMutationLock(key, async () => {
          const data = await ctx.storage.read(key);
          if (!data) return errorResult("not_found", `File not found: ${filePath}`);
          if (!isUtf8(data)) {
            return errorResult(
              "invalid_utf8",
              `File is not valid UTF-8 and was left unchanged: ${filePath}`,
            );
          }
          const current = data.toString("utf8");
          const applied = applySmartEdit(current, oldText, newText, filePath, { replaceAll });
          if (!applied.ok) {
            return errorResult(applied.code, applied.message);
          }
          try {
            await assertWorkspaceQuota({
              ownerUserId: ctx.userId,
              storage: ctx.storage,
              newBytes: Buffer.byteLength(applied.updated, "utf8"),
              existingKey: key,
            });
          } catch (err) {
            if (err instanceof WorkspaceQuotaExceededError) {
              return errorResult(err.code, err.message);
            }
            throw err;
          }
          await ctx.storage.write(key, applied.updated, "text/plain");
          const cleanPath = normalizeCloudWorkspacePath(filePath);
          await afterCloudFileWrite(ctx, cleanPath, applied.updated);
          return replaceAll
            ? { ok: true, path: cleanPath, replaced: true, replacements: applied.replacements }
            : { ok: true, path: cleanPath, replaced: true };
        });
      },
      (args) => ({
        path: args.path,
        oldString: args.old_text,
        newString: args.new_text,
        ...(args.replace_all !== undefined ? { replaceAll: Boolean(args.replace_all) } : {}),
      }),
    ),
  );

  const globTool = frozenTool(
    ctx,
    "glob",
    "Find files matching a glob pattern in the workspace or on a paired device.",
    {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        ovo_target_device: TARGET_DEVICE_PROP,
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    createRoutedHandler(ctx, "glob", async (input) => {
      const args = asRecord(input);
      const pattern = String(args.pattern ?? "**/*");
      const subPath = normalizeCloudWorkspacePath(String(args.path ?? ""));
      const explicitSkills =
        subPath === "skills" ||
        subPath.startsWith("skills/") ||
        pattern.replace(/^\.?\//, "").startsWith("skills/");
      const prefix = subPath ? `${ctx.workspacePrefix}/${subPath}` : ctx.workspacePrefix;
      const objects = await ctx.storage.list(prefix, { limit: 2000 });
      const matcher = globToRegExp(pattern.replace(/^\.?\//, ""));
      const matches = objects
        .map((object) => {
          const relative = relativeToPrefix(ctx, object.key);
          const scoped = subPath && relative.startsWith(`${subPath}/`)
            ? relative.slice(subPath.length + 1)
            : relative;
          return { path: relative, size: object.size, scoped };
        })
        .filter((item) => explicitSkills || !item.path.startsWith("skills/"))
        .filter((item) => matcher.test(item.scoped) || matcher.test(item.path))
        .map(({ path, size }) => ({ path, size }));
      return { pattern, count: matches.length, files: matches };
    }),
  );

  const grepTool = frozenTool(
    ctx,
    "grep",
    "Search text files with a regular expression or substring in the workspace or on a paired device.",
    {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        max_results: { type: "number" },
        ovo_target_device: TARGET_DEVICE_PROP,
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    createRoutedHandler(
      ctx,
      "grep",
      async (input) => {
        const args = asRecord(input);
        const pattern = String(args.pattern ?? "");
        const subPath = normalizeCloudWorkspacePath(String(args.path ?? ""));
        const explicitSkills = subPath === "skills" || subPath.startsWith("skills/");
        const maxResults = Math.min(200, Math.max(1, Number(args.max_results ?? 50)));
        let regex: RegExp;
        try {
          regex = new RegExp(pattern, "i");
        } catch {
          regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        }
        const prefix = subPath ? `${ctx.workspacePrefix}/${subPath}` : ctx.workspacePrefix;
        const objects = await ctx.storage.list(prefix, { limit: 500 });
        const matches: Array<{ path: string; line: number; text: string }> = [];
        for (const object of objects) {
          const rel = relativeToPrefix(ctx, object.key);
          if (!explicitSkills && rel.startsWith("skills/")) continue;
          if (/\.(png|jpe?g|gif|webp|pdf|zip|bin|wasm|mp4|mp3)$/i.test(object.key)) continue;
          const data = await ctx.storage.read(object.key);
          if (!data) continue;
          const lines = data.toString("utf8").split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            if (regex.test(lines[i]!)) {
              matches.push({
                path: rel,
                line: i + 1,
                text: lines[i]!.slice(0, 500),
              });
              if (matches.length >= maxResults) break;
            }
          }
          if (matches.length >= maxResults) break;
        }
        return { pattern, count: matches.length, matches };
      },
      (args) => ({
        pattern: args.pattern,
        ...(args.path ? { path: args.path } : {}),
        ...(args.max_results ? { maxResults: args.max_results } : {}),
      }),
    ),
  );

  const execTool = frozenTool(
    ctx,
    "exec",
    "Run a shell command in the cloud sandbox (cwd defaults to /workspace) or on a paired device (pass ovo_target_device). Cloud commands still running after 30s are automatically moved to the background and wake you when finished. For known long-running commands/builds/crawls (or on paired devices), set background=true immediately instead of '&'/'nohup' or 'sleep' polling loops. Use 'python3 -u' for unbuffered logs.",
    {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeout_seconds: {
          type: "number",
          description:
            "Command timeout in seconds (default 120s foreground / 1800s background; max 1800s on cloud sandbox, max 600s foreground on paired device). Cloud commands automatically move to background after 30s.",
        },
        background: {
          type: "boolean",
          description: "Run asynchronously in background (up to 30m) and auto-wake when finished.",
        },
        ovo_target_device: TARGET_DEVICE_PROP,
      },
      required: ["command"],
      additionalProperties: false,
    },
    async (input, opts) => {
      const { targetDevice, args } = extractOvoTargetDevice(asRecord(input));
      const command = String(args.command ?? "");
      const cwd = args.cwd ? String(args.cwd) : undefined;
      const isBackground = args.background === true;
      const isCloudTarget = !targetDevice;
      const maxTimeout =
        isBackground || (isCloudTarget && ctx.runBackgroundExec) ? 1800 : 600;
      const timeoutSeconds = Math.min(
        maxTimeout,
        Math.max(1, Number(args.timeout_seconds ?? (isBackground ? 1800 : 120))),
      );
      if (isBackground && ctx.runBackgroundExec) {
        return ctx.runBackgroundExec({
          command,
          cwd,
          timeoutSeconds,
          targetDevice,
          toolCallId: opts.toolCallId,
        });
      }
      if (isCloudTarget) {
        if (!ctx.sandboxProvider.enabled) {
          return errorResult(
            "sandbox_disabled",
            "Cloud sandbox is not configured; pass ovo_target_device for a paired device.",
          );
        }
        const sandbox = await ctx.getSandbox();
        await sandbox.renew(Math.max(600, Math.ceil(timeoutSeconds) + 120));
        if (!ctx.runBackgroundExec) {
          const result = await sandbox.exec(command, {
            workingDirectory: cwd ?? "/workspace",
            timeoutSeconds,
          });
          await ctx.afterSandboxExec?.().catch(() => undefined);
          return result;
        }
        const taskAbort = new AbortController();
        const execPromise = sandbox.exec(command, {
          workingDirectory: cwd ?? "/workspace",
          timeoutSeconds,
          signal: taskAbort.signal,
        });
        const waitMs = Math.max(0, ctx.autoBackgroundMs ?? EXEC_AUTO_BACKGROUND_MS);
        let timer: ReturnType<typeof setTimeout> | undefined;
        type RaceOutcome =
          | { state: "ok"; result: SandboxExecResult }
          | { state: "err"; error: unknown }
          | { state: "background" };
        const outcome: RaceOutcome = await Promise.race([
          execPromise.then(
            (result): RaceOutcome => ({ state: "ok", result }),
            (error): RaceOutcome => ({ state: "err", error }),
          ),
          new Promise<RaceOutcome>((resolve) => {
            timer = setTimeout(() => resolve({ state: "background" }), waitMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (outcome.state === "ok") {
          await ctx.afterSandboxExec?.().catch(() => undefined);
          return outcome.result;
        }
        if (outcome.state === "err") {
          throw outcome.error;
        }
        const adoptedRes = await ctx.runBackgroundExec({
          command,
          cwd,
          timeoutSeconds,
          targetDevice: null,
          toolCallId: opts.toolCallId,
          adopted: {
            promise: execPromise,
            abort: taskAbort,
          },
        });
        if (!adoptedRes.ok) {
          // Concurrency cap reached: keep awaiting the already-running command.
          const result = await execPromise;
          await ctx.afterSandboxExec?.().catch(() => undefined);
          return result;
        }
        return {
          ...adoptedRes,
          autoBackgrounded: true,
          note: `Command still running after ${Math.round(waitMs / 1000)}s; automatically moved to background. Continue with other work or end this turn — you will be automatically woken when it finishes. Use manage_task only to inspect output or kill it.`,
        };
      }
      if (!ctx.callDeviceBuiltin) {
        return errorResult(
          "device_offline",
          `Device routing is unavailable for ovo_target_device "${targetDevice}"`,
        );
      }
      return ctx.callDeviceBuiltin(targetDevice, "exec", {
        command,
        ...(cwd ? { cwd } : {}),
        ...(args.timeout_seconds !== undefined ? { timeoutMs: timeoutSeconds * 1000 } : {}),
      });
    },
  );

  const webSearchTool = frozenTool(
    ctx,
    "web_search",
    "Search the web via the configured SearXNG instance.",
    {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async (input) => {
      const args = asRecord(input);
      const search = ctx.searchFn ?? searxngSearch;
      const response = await search(String(args.query ?? ""), {
        limit: Math.min(20, Math.max(1, Number(args.limit ?? 8))),
      });
      if (!response.enabled) {
        return errorResult("search_disabled", "SearXNG search is disabled");
      }
      const results: SearchResult[] = response.results;
      return { ok: !response.error, results, error: response.error };
    },
  );

  const webFetchTool = frozenTool(
    ctx,
    "web_fetch",
    "Fetch a public web page through the pinned-IP SSRF guard.",
    {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false,
    },
    async (input) => {
      const args = asRecord(input);
      try {
        const page = await fetchWebPage(String(args.url ?? ""));
        const body = page.text.slice(0, 100_000);
        return {
          ok: true,
          url: page.url,
          status: page.status,
          contentType: page.contentType,
          text: `<untrusted_data source="web_fetch" url="${page.url}">\n${body}\n</untrusted_data>`,
        };
      } catch (error) {
        return errorResult(
          "web_fetch_failed",
          error instanceof Error ? error.message : "Fetch failed",
        );
      }
    },
  );

  const messageTool = frozenTool(
    ctx,
    "message",
    "Proactively send a message to a channel/conversation. Use channel NO_ACTION or no_reply to stop Heartbeat/Cron silently.",
    {
      type: "object",
      properties: {
        channel: { type: "string" },
        text: { type: "string" },
        conversation_id: { type: "string" },
      },
      required: ["channel", "text"],
      additionalProperties: false,
    },
    async (input, opts) => {
      const args = asRecord(input);
      const channel = String(args.channel ?? "").trim();
      const text = String(args.text ?? "");
      if (isNoActionChannel(channel) || isNoActionChannel(text.trim())) {
        return { ok: true, skipped: true, reason: "no_action" };
      }
      if (!ctx.sendExternalMessage) {
        return errorResult("channel_unavailable", "No outbound channel adapter configured");
      }
      const result = await ctx.sendExternalMessage({
        channel,
        text,
        conversationId: typeof args.conversation_id === "string" ? args.conversation_id : undefined,
        toolCallId: opts.toolCallId,
      });
      return result;
    },
  );

  const memorySearchTool = frozenTool(
    ctx,
    "memory_search",
    "Search the user's long-term memory.",
    {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async (input) => {
      if (ctx.isGroupChannel) {
        return errorResult(
          "group_memory_forbidden",
          "Personal memory is unavailable in group chats.",
        );
      }
      const args = asRecord(input);
      const chunks = await searchMemoryChunks(
        ctx.userId,
        String(args.query ?? ""),
        Math.min(20, Math.max(1, Number(args.limit ?? 5))),
      );
      return { ok: true, results: chunks };
    },
  );

  const memorySaveTool = frozenTool(
    ctx,
    "memory_save",
    "Append a durable note to the user's long-term Memory (database-backed, creates a version snapshot). Keep Memory concise and structured (under 200 lines / 25 KB).",
    {
      type: "object",
      properties: { content: { type: "string" } },
      required: ["content"],
      additionalProperties: false,
    },
    async (input) => {
      if (ctx.isGroupChannel) {
        return errorResult(
          "group_memory_forbidden",
          "Personal memory is unavailable in group chats.",
        );
      }
      const args = asRecord(input);
      const content = String(args.content ?? "").trim();
      if (!content) return errorResult("validation_error", "content is required");
      const updated = await appendToMemory(ctx.userId, content, "agent");
      const warning = getMemorySoftLimitWarning(updated.content);
      return {
        ok: true,
        doc: "memory",
        version: updated.version,
        ...(warning ? { warning } : {}),
      };
    },
  );

  const memoryUpdateDocTool = frozenTool(
    ctx,
    "memory_update_doc",
    "Replace the user's long-term Memory (database-backed). Soul is user-only and always rejected.",
    {
      type: "object",
      properties: {
        doc: { type: "string" },
        content: { type: "string" },
      },
      required: ["doc", "content"],
      additionalProperties: false,
    },
    async (input) => {
      if (ctx.isGroupChannel) {
        return errorResult(
          "group_memory_forbidden",
          "Personal memory is unavailable in group chats.",
        );
      }
      const args = asRecord(input);
      const doc = String(args.doc ?? "memory");
      if (doc.trim().toLowerCase().startsWith("soul")) {
        return errorResult("soul_is_user_only", "Soul can only be edited by the user");
      }
      const nextContent = String(args.content ?? "");
      const updated = await updateMemoryDocument({
        userId: ctx.userId,
        docKey: "MEMORY.md",
        content: nextContent,
        createdBy: "agent",
      });
      const warning = getMemorySoftLimitWarning(updated.content);
      return {
        ok: true,
        doc: "memory",
        version: updated.version,
        ...(warning ? { warning } : {}),
      };
    },
  );

  const delegateSubagentTool = frozenTool(
    ctx,
    "delegate_subagent",
    "Spawn an isolated subagent to offload multi-step research, codebase exploration, or parallel file edits and non-destructive tests. Set background=true to return immediately and continue other work — you will be automatically woken up when it finishes. Every subagent keeps a resumable session: use manage_task(action='send') to steer/resume/switch models or manage_task(action='fork') to branch its history. Subagents inherit your permission mode (or clamp to plan) and never prompt for human approval directly — destructive actions return to you. Leave model empty to use the user's configured default subagent model (or inherit yours); pass model/reasoning to choose a faster/cheaper accessible chat model.",
    {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Self-contained task brief for the subagent, including what to return.",
        },
        role: {
          type: "string",
          description: "Optional short role label (e.g. 'Researcher', 'Test Fixer').",
        },
        mode: {
          type: "string",
          enum: ["plan", "inherit"],
          description: "Use 'plan' to force Plan mode, or 'inherit' to match parent mode (never escalates).",
        },
        model: {
          type: "string",
          description: "Optional model ID or '<credentialId>:<modelId>' from accessible chat credentials (check ovo_models_list if unsure).",
        },
        reasoning: {
          type: "string",
          description: "Optional reasoning tier override supported by the chosen subagent model (e.g. 'none', 'minimal', 'low', 'medium', 'high').",
        },
        max_steps: {
          type: "number",
          description: "Maximum agent loop steps (1-25, default 15).",
        },
        background: {
          type: "boolean",
          description: "Run asynchronously without blocking the current turn; automatically notifies/wakes you when done.",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async (input, opts) => {
      const args = asRecord(input);
      const task = String(args.task ?? "").trim();
      if (!task) return errorResult("validation_error", "task is required");
      if (!ctx.runSubagent) {
        return errorResult("subagent_unavailable", "Subagent delegation is not available in this context");
      }
      const mode =
        args.mode === "plan" || args.mode === "inherit"
          ? args.mode
          : undefined;
      const role = typeof args.role === "string" && args.role.trim() ? args.role.trim() : undefined;
      const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined;
      const reasoning =
        typeof args.reasoning === "string" && args.reasoning.trim()
          ? args.reasoning.trim()
          : undefined;
      const maxSteps =
        typeof args.max_steps === "number" && Number.isFinite(args.max_steps)
          ? Math.min(25, Math.max(1, Math.round(args.max_steps)))
          : undefined;
      const background = args.background === true;
      return ctx.runSubagent({
        task,
        role,
        mode,
        model,
        reasoning,
        maxSteps,
        background,
        toolCallId: opts.toolCallId,
        abortSignal: opts.signal,
      });
    },
  );

  const manageTaskTool = frozenTool(
    ctx,
    "manage_task",
    "Manage background tasks and persistent subagent sessions in this conversation: list, status (including live exec output), kill, send (steer a running subagent or resume a finished one with optional model/reasoning switch), or fork (clone a subagent's history into a new independent branch, optionally starting a new prompt). Do not poll in a loop — you are automatically notified when background tasks finish.",
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "status", "kill", "send", "fork"],
        },
        task_id: {
          type: "string",
          description: "Required for 'status', 'kill', 'send', and 'fork'.",
        },
        message: {
          type: "string",
          description: "Required for 'send' (steer if running, resume if finished). Optional for 'fork' (omit to clone at 0 tokens ready to run later).",
        },
        model: {
          type: "string",
          description: "Optional chat model ID or '<credentialId>:<modelId>' override for 'send' (on finished subagents) or 'fork'.",
        },
        reasoning: {
          type: "string",
          description: "Optional reasoning tier override for 'send' or 'fork'.",
        },
        background: {
          type: "boolean",
          description: "Run resumed/forked turn asynchronously in background (default true).",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (input) => {
      const args = asRecord(input);
      const action = args.action;
      if (
        action !== "list" &&
        action !== "status" &&
        action !== "kill" &&
        action !== "send" &&
        action !== "fork"
      ) {
        return errorResult(
          "validation_error",
          "action must be list, status, kill, send, or fork",
        );
      }
      if (!ctx.manageTasks) {
        return errorResult(
          "tasks_unavailable",
          "Background task management is not available in this context",
        );
      }
      const taskId =
        typeof args.task_id === "string" && args.task_id.trim()
          ? args.task_id.trim()
          : undefined;
      if (action !== "list" && !taskId) {
        return errorResult(
          "validation_error",
          `task_id is required for action '${action}'`,
        );
      }
      const message =
        typeof args.message === "string" && args.message.trim()
          ? args.message.trim()
          : undefined;
      if (action === "send" && !message) {
        return errorResult(
          "validation_error",
          "message is required for action 'send'",
        );
      }
      const model =
        typeof args.model === "string" && args.model.trim()
          ? args.model.trim()
          : undefined;
      const reasoning =
        typeof args.reasoning === "string" && args.reasoning.trim()
          ? args.reasoning.trim()
          : undefined;
      const background =
        typeof args.background === "boolean" ? args.background : undefined;
      return ctx.manageTasks({
        action,
        taskId,
        ...(message !== undefined ? { message } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(background !== undefined ? { background } : {}),
      });
    },
  );

  const todowriteTool = tool({
    description:
      "Update the session's working plan checklist displayed to the user. Use proactively when a task has 3+ distinct steps, multiple user sub-tasks, or when the user asks for a plan. Do NOT call for single-step trivial tasks or casual chat. Always pass the complete list (replaces the previous state, max 30 items); mark a step in_progress immediately when starting it and completed immediately when actually done; call only when the list changes.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        todos: {
          type: "array",
          maxItems: MAX_TODO_ITEMS,
          items: {
            type: "object",
            properties: {
              content: { type: "string", minLength: 1, maxLength: 300 },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "cancelled"],
              },
            },
            required: ["content", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["todos"],
      additionalProperties: false,
    } as never),
    execute: async (input, execOpts) => {
      return executeWithPolicy(
        ctx,
        execOpts.toolCallId,
        "todowrite",
        asRecord(input),
        async (args) => {
          const todos = normalizeTodoItems(asRecord(args).todos);
          if (todos === null) {
            return errorResult(
              "validation_error",
              `todos must be an array of at most ${MAX_TODO_ITEMS} items with non-empty content and status in pending|in_progress|completed|cancelled`,
            );
          }
          return {
            ok: true as const,
            todos,
            summary: formatTodoSummary(todos),
          };
        },
        { abortSignal: execOpts.abortSignal },
      );
    },
    toModelOutput: ({ output }) => {
      if (output && typeof output === "object") {
        const rec = output as Record<string, unknown>;
        if (rec.ok === true && typeof rec.summary === "string") {
          return { type: "text", value: rec.summary };
        }
      }
      return { type: "json", value: (output ?? null) as never };
    },
  });

  const toolSearchTool = frozenTool(
    ctx,
    "tool_search",
    "Search external MCP/device tools by name or description.",
    {
      type: "object",
      properties: {
        query: { type: "string" },
        [OVO_TARGET_DEVICE_PARAM]: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async (input) => {
      const raw = asRecord(input);
      const { targetDevice } = extractOvoTargetDevice(raw);
      const args = stripOvoTargetDevice(raw);
      const tools = ctx.mcpSearchTools
        ? await ctx.mcpSearchTools(String(args.query ?? ""), targetDevice ?? undefined)
        : [];
      const limit = Math.min(20, Math.max(1, Number(args.limit ?? 8)));
      return { ok: true, count: Math.min(tools.length, limit), tools: tools.slice(0, limit) };
    },
  );

  const callTool = tool({
    description:
      "Call an external MCP/device tool. Pre-unwraps tool_name and arguments before permission checks; no tool_search is required first.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        tool_name: { type: "string" },
        [OVO_TARGET_DEVICE_PARAM]: { type: "string" },
        arguments: { type: "object" },
      },
      required: ["tool_name"],
      additionalProperties: false,
    } as never),
    execute: async (input, execOpts) => {
      const raw = asRecord(input);
      let toolName = String(raw.tool_name ?? "");
      let { targetDevice } = extractOvoTargetDevice(raw);
      const unwrappedArgs = stripOvoTargetDevice(asRecord(raw.arguments));
      if (toolName && ctx.resolveMcpTool) {
        const resolved = await ctx.resolveMcpTool(toolName, targetDevice ?? undefined);
        if (resolved) {
          toolName = resolved.toolName;
          if (resolved.targetDevice !== undefined) {
            targetDevice = resolved.targetDevice;
          }
        }
      }
      const secretFields = getSelfConfigSecretFields(toolName, unwrappedArgs);
      return executeWithPolicy(
        ctx,
        execOpts.toolCallId,
        "call_tool",
        raw,
        async (_args, policyOpts) => {
          if (!toolName) return errorResult("validation_error", "tool_name is required");
          if (!ctx.mcpCallTool) {
            return errorResult("tool_unavailable", "MCP hub is not available");
          }
          const result = policyOpts.secretValues
            ? await ctx.mcpCallTool(
                toolName,
                unwrappedArgs,
                targetDevice ?? undefined,
                policyOpts.secretValues,
              )
            : await ctx.mcpCallTool(
                toolName,
                unwrappedArgs,
                targetDevice ?? undefined,
              );
          return { ok: true, result };
        },
        {
          unwrappedName: toolName,
          unwrappedArgs,
          targetDevice,
          ...(secretFields.length > 0 ? { requiresSecret: true, secretFields } : {}),
        },
      );
    },
    toModelOutput: ({ output }) => {
      const shot = extractCobrowserScreenshot(output);
      if (!shot) {
        return { type: "json", value: (output ?? null) as never };
      }
      if (ctx.isVisionModel === false) {
        return {
          type: "text",
          value: JSON.stringify({
            ...shot.metadata,
            note: "Screenshot captured in Co-Browser; this model does not support inline vision.",
          }),
        };
      }
      return {
        type: "content",
        value: [
          {
            type: "text",
            text: `Screenshot captured (untrusted page data):\n${JSON.stringify(shot.metadata)}`,
          },
          {
            type: "file",
            mediaType: shot.mime,
            data: { type: "data", data: shot.data },
            filename: shot.format === "png" ? "cobrowser-screenshot.png" : "cobrowser-screenshot.jpg",
          },
        ],
      };
    },
  });

  // Frozen top-level tool set: order is fixed per session for prompt-cache stability.
  return {
    read_file: readFile,
    write_file: writeFile,
    edit_file: editFile,
    file_transfer: fileTransferTool,
    glob: globTool,
    grep: grepTool,
    exec: execTool,
    web_search: webSearchTool,
    web_fetch: webFetchTool,
    message: messageTool,
    memory_search: memorySearchTool,
    memory_save: memorySaveTool,
    memory_update_doc: memoryUpdateDocTool,
    delegate_subagent: delegateSubagentTool,
    manage_task: manageTaskTool,
    todowrite: todowriteTool,
    tool_search: toolSearchTool,
    call_tool: callTool,
  } as const;
}

/**
 * Execute a single frozen tool through the same permission/dispatch path as
 * the agent loop. Used by durable approval resume after a restart.
 */
export async function executeFrozenTool(
  ctx: ToolContext,
  toolName: string,
  input: unknown,
  toolCallId: string,
): Promise<unknown> {
  const tools = createFrozenTools(ctx) as unknown as Record<
    string,
    { execute?: (input: unknown, opts: { toolCallId: string }) => Promise<unknown> }
  >;
  const target = tools[toolName];
  if (!target?.execute) {
    throw Object.assign(new Error(`Tool not found: ${toolName}`), {
      code: "tool_not_found",
    });
  }
  return target.execute(input, { toolCallId });
}
