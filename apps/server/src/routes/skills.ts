import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { skills } from "../db/schema.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const skillRoutes = new Hono();

export interface BuiltinSkill {
  id: string;
  name: string;
  description: string;
  category: string;
  source: "builtin";
  promptHint: string;
}

export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
  {
    id: "composio",
    name: "Composio",
    description: "Connect Gmail, Google Calendar, Notion, Slack, GitHub, and hundreds of apps via personal MCP servers.",
    category: "Apps",
    source: "builtin",
    promptHint: "Direct the user to MCP & Skills to add their own OAuth-authenticated personal MCP URL.",
  },
  {
    id: "web-search",
    name: "Web Search",
    description: "Search the web privately through your configured SearXNG instance.",
    category: "Research",
    source: "builtin",
    promptHint: "Use web_search and web_fetch when the user asks for fresh external facts.",
  },
  {
    id: "documents",
    name: "Documents",
    description: "Read and parse Excel, PDF, and Word documents with bounded streaming memory.",
    category: "Files",
    source: "builtin",
    promptHint: "Use read_file on workspace documents; spreadsheets and PDFs are parsed automatically.",
  },
  {
    id: "coding-cli",
    name: "Coding CLI",
    description: "Delegate heavy multi-file refactors to opencode run, claude -p, or codex via exec on a paired device.",
    category: "Developer",
    source: "builtin",
    promptHint: "Use exec with ovo_target_device and background polling; omit --archived so sessions remain visible.",
  },
  {
    id: "workspace",
    name: "Workspace",
    description: "Browse, edit, and organize files in your personal and shared workspaces.",
    category: "Files",
    source: "builtin",
    promptHint: "Use glob, grep, read_file, write_file, and edit_file inside the cloud workspace.",
  },
  {
    id: "co-browser",
    name: "Co-Browser",
    description: "Use a separate, isolated browser session on paired desktop devices.",
    category: "Desktop",
    source: "builtin",
    promptHint: "Never hijack the user's primary browser profile; use the isolated co-browser session.",
  },
  {
    id: "memory",
    name: "Memory",
    description: "Remember preferences and durable notes across conversations in MEMORY.md.",
    category: "Personal",
    source: "builtin",
    promptHint: "Update MEMORY.md with durable preferences; never attempt to edit SOUL.md.",
  },
  {
    id: "pair-client",
    name: "pair-client",
    description: "Walk the user through pairing a Linux headless CLI or Desktop client with a 10-minute code.",
    category: "Setup",
    source: "builtin",
    promptHint: "Use a dynamic pairing link from /devices; never hardcode a server hostname.",
  },
  {
    id: "configure-models",
    name: "configure-models",
    description: "Help connect Chat, Fast Decision, or Realtime Voice models without leaking API keys into chat.",
    category: "Setup",
    source: "builtin",
    promptHint: "Always collect API keys via Settings -> Models or HITL secrets, never in plain chat.",
  },
  {
    id: "daily-brief",
    name: "daily-brief",
    description: "Set up a personal Heartbeat or Cron brief in the user's configured timezone.",
    category: "Automation",
    source: "builtin",
    promptHint: "Confirm the user's timezone first and send NO_ACTION when nothing noteworthy needs attention.",
  },
];

const createSkillSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).default(""),
  category: z.string().trim().max(40).default("Custom"),
  content: z.string().max(20_000).default(""),
});

const patchSkillSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).optional(),
  category: z.string().trim().max(40).optional(),
  content: z.string().max(20_000).optional(),
  enabled: z.boolean().optional(),
});

function sanitizeSkill(row: typeof skills.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    category: row.category,
    content: row.content,
    source: row.source === "agent" ? "agent" : "user",
    enabled: row.enabled,
    ownerUserId: row.ownerUserId,
    orgId: row.orgId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

skillRoutes.get("/api/skills", async (c) => {
  try {
    const user = await requireUser(c);
    const customRows = await db
      .select()
      .from(skills)
      .where(eq(skills.ownerUserId, user.id))
      .orderBy(desc(skills.updatedAt));
    const custom = customRows.map(sanitizeSkill);
    return c.json({
      skills: [...BUILTIN_SKILLS, ...custom],
      builtin: BUILTIN_SKILLS,
      custom,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.post("/api/skills", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, createSkillSchema);
    const [existing] = await db
      .select({ id: skills.id })
      .from(skills)
      .where(and(eq(skills.ownerUserId, user.id), eq(skills.name, body.name)))
      .limit(1);
    if (existing) {
      return c.json(
        { error: { code: ErrorCodes.CONFLICT, message: "A skill with that name already exists" } },
        409,
      );
    }
    const [created] = await db
      .insert(skills)
      .values({
        ownerUserId: user.id,
        name: body.name,
        description: body.description,
        category: body.category || "Custom",
        content: body.content,
        source: "user",
        enabled: true,
      })
      .returning();
    return c.json(sanitizeSkill(created!), 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.patch("/api/skills/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [existing] = await db
      .select()
      .from(skills)
      .where(eq(skills.id, id))
      .limit(1);
    if (!existing || existing.ownerUserId !== user.id) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Skill not found" } }, 404);
    }
    const body = await parseJsonBody(c, patchSkillSchema);
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) updates.name = body.name;
    if (body.description !== undefined) updates.description = body.description;
    if (body.category !== undefined) updates.category = body.category || "Custom";
    if (body.content !== undefined) updates.content = body.content;
    if (body.enabled !== undefined) updates.enabled = body.enabled;
    const [updated] = await db
      .update(skills)
      .set(updates)
      .where(eq(skills.id, id))
      .returning();
    return c.json(sanitizeSkill(updated!));
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.delete("/api/skills/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [existing] = await db
      .select({ id: skills.id, ownerUserId: skills.ownerUserId })
      .from(skills)
      .where(eq(skills.id, id))
      .limit(1);
    if (!existing || existing.ownerUserId !== user.id) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Skill not found" } }, 404);
    }
    await db.delete(skills).where(eq(skills.id, id));
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
