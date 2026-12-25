import type { Conversation } from "../db/schema.js";
import type { ModelMessage } from "ai";
import type { listMessages } from "../db/conversation-repo.js";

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
    }
  }
  return out;
}

export function buildSystemInstructions(conversation: Conversation): string {
  const parts = [
    "You are OvO, a helpful personal agent with a single persistent brain.",
    "Use tools when needed. External MCP/device tools are available through tool_search and call_tool; if you already know an authorized tool name you may call call_tool directly.",
    "Long-term memory is stored in MEMORY.md (you may read/update) and SOUL.md (user-only).",
    "In automations, use the message tool to report back, or NO_ACTION/no_reply to finish silently.",
  ];
  if (conversation.kind === "side_quest") {
    parts.push("This is a /btw side quest. Do not modify the main conversation.");
  }
  return parts.join("\n");
}
