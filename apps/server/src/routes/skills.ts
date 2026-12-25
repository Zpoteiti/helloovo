import { Hono } from "hono";
import { requireUser, handleRouteError } from "./helpers.js";

export const skillRoutes = new Hono();

export interface BuiltinSkill {
  id: string;
  name: string;
  description: string;
  category: "setup" | "automation" | "coding" | "integrations";
  promptHint: string;
}

export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
  {
    id: "pair-client",
    name: "pair-client",
    description: "Walk the user through pairing a Linux headless CLI or Desktop client with a 10-minute code.",
    category: "setup",
    promptHint: "Use a dynamic pairing link from /devices; never hardcode a server hostname.",
  },
  {
    id: "configure-models",
    name: "configure-models",
    description: "Help connect Chat, Fast Decision, or Realtime Voice models without leaking API keys into chat.",
    category: "setup",
    promptHint: "Always collect API keys via a HITL popup or Settings -> Models, never ask the user to paste keys in plain chat.",
  },
  {
    id: "delegate-coding-cli",
    name: "delegate-coding-cli",
    description: "Delegate heavy multi-file refactors to opencode run, claude -p, or codex via exec on a paired device.",
    category: "coding",
    promptHint: "Use exec with target_device and background polling; omit --archived so sessions remain visible in the user's app.",
  },
  {
    id: "connect-composio",
    name: "connect-composio",
    description: "Guide connecting Gmail, Google Calendar, or Notion via personal MCP servers.",
    category: "integrations",
    promptHint: "Direct the user to MCP & Skills to add their own OAuth-authenticated personal MCP URL.",
  },
  {
    id: "daily-brief",
    name: "daily-brief",
    description: "Set up a personal Heartbeat or Cron brief in the user's configured timezone.",
    category: "automation",
    promptHint: "Confirm the user's timezone first and send NO_ACTION when there is nothing noteworthy to report.",
  },
];

skillRoutes.get("/api/skills", async (c) => {
  try {
    await requireUser(c);
    return c.json({ skills: BUILTIN_SKILLS });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
