import type { Conversation } from "../db/schema.js";
import type { ModelMessage, UserContent } from "ai";
import type { listMessages } from "../db/conversation-repo.js";
import type { WorkspaceStorage } from "../storage/index.js";

export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ImageRefPart {
  type: "image-ref";
  storageKey: string;
  filename: string;
  mimeType: string;
  sizeBytes?: number;
}

function isImageRefPart(part: unknown): part is ImageRefPart {
  if (!part || typeof part !== "object") return false;
  const item = part as Record<string, unknown>;
  return (
    item.type === "image-ref" &&
    typeof item.storageKey === "string" &&
    typeof item.mimeType === "string" &&
    item.mimeType.startsWith("image/")
  );
}

/**
 * Hydrate persisted conversation rows into AI SDK ModelMessages.
 * Dual-writes image attachments: the text path note is always preserved, while
 * raw bytes (<= 10 MiB) are lazily read from object storage ONLY when the
 * target model supports vision and the key passes access control.
 */
export async function hydrateModelMessages(
  rows: Awaited<ReturnType<typeof listMessages>>,
  options: {
    storage: Pick<WorkspaceStorage, "read">;
    supportsVision: boolean;
    maxImageBytes?: number;
    canReadKey?: (key: string) => boolean;
  },
): Promise<ModelMessage[]> {
  const maxBytes = options.maxImageBytes ?? MAX_INLINE_IMAGE_BYTES;
  const out: ModelMessage[] = [];
  for (const row of rows) {
    if (row.supersededBySeq !== null) continue;
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    if (row.role === "user") {
      const content: Exclude<UserContent, string> = [];
      let textCount = 0;
      for (const p of parts) {
        if (!p || typeof p !== "object") continue;
        const partType = (p as { type?: string }).type;
        if (partType === "text") {
          const text = typeof (p as { text?: unknown }).text === "string"
            ? (p as { text: string }).text
            : "";
          if (text) {
            content.push({ type: "text", text });
            textCount += 1;
          }
          continue;
        }
        if (!isImageRefPart(p)) continue;
        const allowed = options.canReadKey ? options.canReadKey(p.storageKey) : true;
        if (!allowed) continue;
        if (!options.supportsVision) {
          content.push({
            type: "text",
            text: `[Image attachment at /workspace/attachments/${p.filename} (${p.mimeType}); this model does not support inline vision.]`,
          });
          textCount += 1;
          continue;
        }
        if (typeof p.sizeBytes === "number" && p.sizeBytes > maxBytes) {
          content.push({
            type: "text",
            text: `[Image attachment at /workspace/attachments/${p.filename} (${p.mimeType}) exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB inline limit.]`,
          });
          textCount += 1;
          continue;
        }
        const bytes = await options.storage.read(p.storageKey).catch(() => null);
        if (!bytes || bytes.byteLength > maxBytes) {
          content.push({
            type: "text",
            text: `[Image attachment at /workspace/attachments/${p.filename} (${p.mimeType}) could not be inlined.]`,
          });
          textCount += 1;
          continue;
        }
        content.push({
          type: "file",
          data: { type: "data", data: bytes },
          mediaType: p.mimeType,
          filename: p.filename,
        });
      }
      if (content.length === 0) {
        out.push({ role: "user", content: "(empty message)" });
      } else if (content.length === 1 && textCount === 1 && content[0]!.type === "text") {
        out.push({ role: "user", content: content[0]!.text });
      } else {
        out.push({ role: "user", content });
      }
    } else if (row.role === "assistant") {
      const content = parts.filter(
        (p) =>
          !!p &&
          typeof p === "object" &&
          ["text", "reasoning", "reasoning-file", "tool-call", "file"].includes(
            (p as { type?: string }).type ?? "",
          ),
      );
      if (content.length === 0) continue;
      out.push({ role: "assistant", content: content as never });
    } else if (row.role === "tool") {
      const content = parts.filter(
        (p) =>
          !!p &&
          typeof p === "object" &&
          ["tool-result", "tool-approval-response"].includes(
            (p as { type?: string }).type ?? "",
          ),
      );
      if (content.length === 0) continue;
      out.push({ role: "tool", content: content as never });
    } else if (row.role === "system_divider") {
      const notices = parts.filter(
        (p): p is { type: string; text?: string } =>
          !!p &&
          typeof p === "object" &&
          ((p as { type?: string }).type === "background-task-notice" ||
            (p as { type?: string }).type === "restart-resume-notice") &&
          typeof (p as { text?: unknown }).text === "string",
      );
      if (notices.length > 0) {
        out.push({
          role: "user",
          content: notices.map((n) => n.text ?? "").filter(Boolean).join("\n\n"),
        });
      }
    }
  }
  return out;
}

export interface SystemInstructionContext {
  userName?: string | null;
  timezone?: string | null;
  language?: string | null;
  soul?: string | null;
  memory?: string | null;
  isGroup?: boolean;
  permissionMode?: string | null;
}

export function partsToModelMessages(
  rows: Awaited<ReturnType<typeof listMessages>>,
): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const row of rows) {
    if (row.supersededBySeq !== null) continue;
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    if (row.role === "user") {
      const text = parts
        .filter(
          (p): p is { type: string; text?: string } =>
            !!p &&
            typeof p === "object" &&
            (p as { type?: string }).type === "text",
        )
        .map((p) => p.text ?? "")
        .join("\n");
      out.push({ role: "user", content: text || "(empty message)" });
    } else if (row.role === "assistant") {
      const content = parts.filter(
        (p) =>
          !!p &&
          typeof p === "object" &&
          ["text", "reasoning", "reasoning-file", "tool-call", "file"].includes(
            (p as { type?: string }).type ?? "",
          ),
      );
      if (content.length === 0) continue;
      out.push({ role: "assistant", content: content as never });
    } else if (row.role === "tool") {
      const content = parts.filter(
        (p) =>
          !!p &&
          typeof p === "object" &&
          ["tool-result", "tool-approval-response"].includes(
            (p as { type?: string }).type ?? "",
          ),
      );
      if (content.length === 0) continue;
      out.push({ role: "tool", content: content as never });
    } else if (row.role === "system_divider") {
      const notices = parts.filter(
        (p): p is { type: string; text?: string } =>
          !!p &&
          typeof p === "object" &&
          ((p as { type?: string }).type === "background-task-notice" ||
            (p as { type?: string }).type === "restart-resume-notice") &&
          typeof (p as { text?: unknown }).text === "string",
      );
      if (notices.length > 0) {
        out.push({
          role: "user",
          content: notices.map((n) => n.text ?? "").filter(Boolean).join("\n\n"),
        });
      }
    }
  }
  return out;
}

/**
 * Append a dynamic context block to the trailing user message only (in-memory,
 * never persisted), keeping the static system prompt and tool schema prefix
 * byte-identical for prompt caching.
 */
export function appendTrailingUserContext(
  messages: ModelMessage[],
  context: string | null | undefined,
): ModelMessage[] {
  const block = context?.trim();
  if (!block) return messages;
  let index = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "user") {
      index = i;
      break;
    }
  }
  if (index === -1) return messages;
  const message = messages[index]!;
  if (typeof message.content === "string") {
    const next = [...messages];
    next[index] = {
      ...message,
      content: message.content.trim()
        ? `${message.content}\n\n${block}`
        : block,
    } as ModelMessage;
    return next;
  }
  if (Array.isArray(message.content)) {
    const next = [...messages];
    next[index] = {
      ...message,
      content: [...message.content, { type: "text", text: block }],
    } as ModelMessage;
    return next;
  }
  return messages;
}

export function buildSystemInstructions(
  conversation: Conversation,
  context: SystemInstructionContext = {},
): string {
  const parts = [
    "You are OvO, a helpful personal agent with a single persistent brain.",
    "Use tools when needed. When a task matches a skill listed in <available_skills>, call read_file with its path (on server) before acting.",
    "External MCP/device tools are available through tool_search and call_tool; if you already know an authorized tool name you may call call_tool directly. Use file_transfer to copy or move files or entire folders between 'server' and online paired devices.",
    "When the user wants to open or browse a web page interactively: if an online desktop device exposes cobrowser tools (in <dynamic_context>), read skills/co-browser/SKILL.md and use cobrowser_* via call_tool instead of shell commands like open/xdg-open/cmd.exe; otherwise tell the user to open or sign into the helloovo desktop app.",
    "Use delegate_subagent to offload multi-step research, codebase exploration, or parallel edits into an isolated context window; subagents inherit your permission mode (never escalating) and return concise summaries. Set background=true to run a subagent asynchronously while continuing other work — you will be automatically woken up when it finishes. Use manage_task to list/status/kill tasks, send follow-ups (steer running subagents or resume finished ones, optionally switching model/reasoning), or fork a subagent's saved history into a new branch without mutating the original (never poll in a loop). Omit model to use the user's configured default subagent model (or inherit yours), or pass model/reasoning to choose a faster/cheaper accessible chat model. If a subagent reports an action needs human approval, handle it directly in the parent turn.",
    "Use todowrite to track a working plan when a task has 3+ distinct steps, multiple user sub-tasks, or the user asks for a plan (never for trivial single-step replies or casual chat). Pass the complete updated list each time.",
    "When the user asks to configure helloovo (models/BYOK keys, cloud or device-local MCP servers, workspace skills, Cron/Heartbeat/Dream, organizations/groups, or devices), read skills/self-config/SKILL.md and use deferred ovo_* tools via tool_search/call_tool instead of asking them to paste secrets in chat.",
    "Long-term Memory (database-backed, not a disk file) may be searched/updated via memory_search, memory_save, and memory_update_doc. Soul is user-only and cannot be edited by the agent.",
    "In automations, use the message tool to report back, or NO_ACTION/no_reply to finish silently.",
  ];
  if (context.permissionMode === "plan") {
    parts.push(
      "Current permission mode: Plan (plan). You may read files, search the web, inspect Co-Browser read-only, and delegate read-only subagents. Do NOT attempt file edits, shell commands, interactive browser actions, or self-config mutations (reading .env requires approval).",
    );
  } else if (context.permissionMode === "build") {
    parts.push(
      "Current permission mode: Build (ask). File/memory edits, normal commands, web, Co-Browser, connected external MCP tools, and messaging run automatically; destructive commands (including auto-mode coding CLIs), reading .env files, self-config mutations, and secrets require user confirmation.",
    );
  } else if (context.permissionMode === "unrestricted") {
    parts.push(
      "Current permission mode: Full access (unrestricted). Tools run autonomously; secret inputs and OAuth prompts still require user interaction, and shell injection constructs ($(...), backticks, sh -c) remain hard-blocked.",
    );
  }
  const profileLines: string[] = [];
  if (context.userName?.trim()) profileLines.push(`User name: ${context.userName.trim()}`);
  if (context.timezone?.trim()) profileLines.push(`User timezone: ${context.timezone.trim()}`);
  if (context.language?.trim()) {
    profileLines.push(
      `Preferred interface language: ${context.language === "zh" ? "Simplified Chinese (zh)" : context.language.trim()}`,
    );
  }
  if (profileLines.length > 0) {
    parts.push(`<user_profile>\n${profileLines.join("\n")}\n</user_profile>`);
  }
  if (context.isGroup) {
    parts.push(
      "This is a group chat. Personal long-term Memory is hard-forbidden here: never inject, reveal, or write the owner's private memory. Only use the group conversation context.",
    );
  } else {
    if (context.soul?.trim()) {
      parts.push(`<soul>\n${context.soul.trim()}\n</soul>`);
    }
    if (context.memory?.trim()) {
      parts.push(`<memory>\n${context.memory.trim()}\n</memory>`);
    }
  }
  if (conversation.kind === "side_quest") {
    parts.push("This is a /btw side quest. Do not modify the main conversation.");
  }
  return parts.join("\n\n");
}
