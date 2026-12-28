import type { PermissionMode } from "@helloovo/shared";

export interface VoiceContextMessageLike {
  role: string;
  partsJson: unknown;
  supersededBySeq?: number | null;
  isCompactedSummary?: boolean;
}

export interface VoiceContextTaskLike {
  id: string;
  role: string | null;
  label: string;
  modelId?: string | null;
  status: string;
}

export interface BuildVoiceInstructionsInput {
  userName?: string | null;
  timezone?: string | null;
  language?: string | null;
  soul?: string | null;
  memory?: string | null;
  isGroupChannel?: boolean;
  permissionMode: PermissionMode;
  messages: VoiceContextMessageLike[];
  activeTasks: VoiceContextTaskLike[];
  maxRecentTurns?: number;
}

const MAX_SOUL_CHARS = 2_000;
const MAX_MEMORY_CHARS = 2_500;
const MAX_SUMMARY_CHARS = 1_500;
const MAX_TURN_CHARS = 400;
const DEFAULT_MAX_RECENT_TURNS = 8;

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const CLOSING_CONTEXT_TAG_RE =
  /<\s*\/\s*(soul|memory|recent_conversation|conversation_summary|user_profile|running_background_tasks)\s*>/gi;

export function sanitizeVoiceContextText(text: string): string {
  return text
    .replace(CONTROL_CHARS_RE, "")
    .replace(CLOSING_CONTEXT_TAG_RE, "[/$1]");
}

function truncate(text: string, maxChars: number): string {
  const clean = sanitizeVoiceContextText(text).trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars).trimEnd()}…`;
}

/**
 * Strip fenced code blocks and collapse whitespace so spoken voice context
 * stays compact and free of raw source dumps or JSON payloads.
 */
function extractVoicePlainText(partsJson: unknown): string {
  if (!Array.isArray(partsJson)) return "";
  const texts: string[] = [];
  for (const part of partsJson) {
    if (!part || typeof part !== "object") continue;
    const item = part as { type?: unknown; text?: unknown };
    if (item.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    }
  }
  if (texts.length === 0) return "";
  const joined = texts
    .join(" ")
    .replace(/```[\s\S]*?```/g, "[code omitted]")
    .replace(/\s+/g, " ")
    .trim();
  return joined;
}

function permissionModeRule(mode: PermissionMode): string {
  if (mode === "plan") {
    return "Permission mode for this call: Plan (plan). Background subagents can only read files, search the web, and inspect read-only state; do NOT expect them to edit files or run shell commands.";
  }
  if (mode === "unrestricted") {
    return "Permission mode for this call: Full access (unrestricted). Background subagents run autonomously (shell injection constructs remain hard-blocked).";
  }
  return "Permission mode for this call: Build (ask). Background subagents can edit workspace files and run non-destructive commands automatically; destructive actions or .env reads require human approval in the text chat.";
}

/**
 * Zero-LLM 3-layer system instruction builder for Realtime Voice sessions:
 * 1. Identity / Soul / Memory / user preferences (strictly omitted in group chats)
 * 2. Latest compacted summary (if any) + recent plain-text user/assistant turns
 * 3. Currently running background tasks + locked permission mode + tool guidance
 */
export function buildVoiceSystemInstructions(
  input: BuildVoiceInstructionsInput,
): string {
  const sections: string[] = [
    "You are OvO on a live voice call with the user. Speak naturally, concisely, and directly — avoid markdown formatting, bullet dumps, URLs, or reading raw JSON aloud.",
    "Tool rules: Call `delegate_subagent` for multi-step research, coding, file operations, or anything taking more than a second (subagents always run asynchronously in the background). Briefly tell the user you started the task and continue chatting. Use `manage_task` only when asked to list, check, or cancel tasks (never poll in a loop). Use `web_search` for quick factual lookups. Call `end_call` when the user says goodbye or asks to hang up. If a background task reports that an action needs human approval, tell the user to confirm it in the text chat.",
    permissionModeRule(input.permissionMode),
  ];

  // Layer 1: Profile, Soul, Memory
  const profileLines: string[] = [];
  if (input.userName?.trim()) profileLines.push(`User name: ${truncate(input.userName, 120)}`);
  if (input.timezone?.trim()) profileLines.push(`User timezone: ${truncate(input.timezone, 80)}`);
  if (input.language?.trim()) {
    profileLines.push(
      `Preferred language: ${input.language === "zh" ? "Simplified Chinese (zh)" : truncate(input.language, 40)}`,
    );
  }
  if (profileLines.length > 0) {
    sections.push(`<user_profile>\n${profileLines.join("\n")}\n</user_profile>`);
  }

  if (input.isGroupChannel) {
    sections.push(
      "This is a group chat. Personal long-term Memory is hard-forbidden here.",
    );
  } else {
    if (input.soul?.trim()) {
      sections.push(`<soul>\n${truncate(input.soul, MAX_SOUL_CHARS)}\n</soul>`);
    }
    if (input.memory?.trim()) {
      sections.push(`<memory>\n${truncate(input.memory, MAX_MEMORY_CHARS)}\n</memory>`);
    }
  }

  // Layer 2: Latest compacted summary + last N visible user/assistant turns
  const activeMessages = input.messages.filter(
    (msg) => msg.supersededBySeq === null || msg.supersededBySeq === undefined,
  );
  const latestSummary = [...activeMessages]
    .reverse()
    .find((msg) => msg.isCompactedSummary === true);
  if (latestSummary) {
    const summaryText = extractVoicePlainText(latestSummary.partsJson);
    if (summaryText) {
      sections.push(
        `<conversation_summary>\n${truncate(summaryText, MAX_SUMMARY_CHARS)}\n</conversation_summary>`,
      );
    }
  }

  const maxTurns = Math.max(1, input.maxRecentTurns ?? DEFAULT_MAX_RECENT_TURNS);
  const recentLines: string[] = [];
  for (let i = activeMessages.length - 1; i >= 0 && recentLines.length < maxTurns; i -= 1) {
    const msg = activeMessages[i]!;
    if (msg.isCompactedSummary) continue;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractVoicePlainText(msg.partsJson);
    if (!text) continue;
    const speaker = msg.role === "user" ? "User" : "OvO";
    recentLines.push(`${speaker}: ${truncate(text, MAX_TURN_CHARS)}`);
  }
  if (recentLines.length > 0) {
    recentLines.reverse();
    sections.push(`<recent_conversation>\n${recentLines.join("\n")}\n</recent_conversation>`);
  }

  // Layer 3: Currently running background tasks
  const runningTasks = input.activeTasks.filter((task) => task.status === "running");
  if (runningTasks.length > 0) {
    const taskLines = runningTasks.map((task) => {
      const role = truncate(task.role?.trim() || "Subagent", 80);
      const model = task.modelId ? ` (${truncate(task.modelId, 80)})` : "";
      return `- [${task.id}] ${role}${model}: ${truncate(task.label, 120)}`;
    });
    sections.push(`<running_background_tasks>\n${taskLines.join("\n")}\n</running_background_tasks>`);
  }

  return sections.join("\n\n");
}
