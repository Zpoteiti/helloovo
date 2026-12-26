import { Hono } from "hono";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import {
  BUILTIN_SKILLS,
  SKILLS_DIR,
  type BuiltinSkill,
  listWorkspaceSkills,
  markBuiltinSkillDeleted,
  parseSkillFrontmatter,
  invalidateSkillsIndex,
  resetAllBuiltinSkills,
  resetBuiltinSkill,
  slugifySkillId,
} from "../skills/registry.js";
import { workspaceStorage } from "../storage/index.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export { BUILTIN_SKILLS, type BuiltinSkill };

export const skillRoutes = new Hono();

const createSkillSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).default(""),
  category: z.string().trim().max(40).default("Custom"),
  content: z.string().max(100_000).default(""),
});

const patchSkillSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).optional(),
  category: z.string().trim().max(40).optional(),
  content: z.string().max(100_000).optional(),
  enabled: z.boolean().optional(),
});

function formatSkillDoc(input: {
  name: string;
  description: string;
  category: string;
  disabled?: boolean;
  body: string;
}): string {
  return [
    "---",
    `name: ${JSON.stringify(input.name)}`,
    `description: ${JSON.stringify(input.description)}`,
    `category: ${JSON.stringify(input.category || "Custom")}`,
    ...(input.disabled ? ["disabled: true"] : []),
    "---",
    "",
    input.body.trim(),
    "",
  ].join("\n");
}

function validateSkillId(raw: string): string | null {
  const cleaned = raw.trim();
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cleaned) || cleaned.startsWith(".")) {
    return null;
  }
  return cleaned;
}

skillRoutes.get("/api/skills", async (c) => {
  try {
    const user = await requireUser(c);
    const defaultWs = await getOrCreateDefaultWorkspace(user.id);
    const all = await listWorkspaceSkills(user.id, workspaceStorage, defaultWs.storagePrefix, {
      ensureBuiltins: true,
    });
    const presentIds = new Set(all.map((s) => s.id));
    const deletedBuiltins = BUILTIN_SKILLS.filter((b) => !presentIds.has(b.id)).map((b) => ({
      id: b.id,
      name: b.name,
      description: b.description,
      category: b.category,
      path: `${SKILLS_DIR}/${b.id}/SKILL.md`,
      source: "builtin" as const,
      enabled: false,
      builtinStatus: "deleted" as const,
    }));
    const combined = [...all, ...deletedBuiltins];
    const builtin = combined.filter((s) => s.source === "builtin");
    const custom = combined.filter((s) => s.source !== "builtin");
    return c.json({
      skills: combined,
      builtin,
      custom,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.get("/api/skills/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = validateSkillId(c.req.param("id"));
    if (!id) {
      return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: "Invalid skill ID" } }, 400);
    }
    const defaultWs = await getOrCreateDefaultWorkspace(user.id);
    const key = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}/SKILL.md`;
    const buf = await workspaceStorage.read(key);
    if (!buf) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Skill not found" } }, 404);
    }
    const raw = buf.toString("utf8");
    const parsed = parseSkillFrontmatter(raw, id);
    return c.json({
      id,
      name: parsed.name,
      description: parsed.description,
      category: parsed.category,
      enabled: !parsed.disabled,
      path: `${SKILLS_DIR}/${id}/SKILL.md`,
      content: raw,
      body: parsed.body,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.post("/api/skills", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, createSkillSchema);
    const id = slugifySkillId(body.id ?? body.name);
    const defaultWs = await getOrCreateDefaultWorkspace(user.id);
    const key = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}/SKILL.md`;
    if (await workspaceStorage.exists(key)) {
      return c.json(
        { error: { code: ErrorCodes.CONFLICT, message: "A skill with that ID already exists" } },
        409,
      );
    }
    const markdown = formatSkillDoc({
      name: body.name,
      description: body.description,
      category: body.category || "Custom",
      body: body.content,
    });
    await workspaceStorage.write(key, markdown, "text/markdown");
    await invalidateSkillsIndex(user.id, workspaceStorage, defaultWs.storagePrefix);
    return c.json(
      {
        id,
        name: body.name,
        description: body.description,
        category: body.category || "Custom",
        path: `${SKILLS_DIR}/${id}/SKILL.md`,
        source: "user",
        enabled: true,
        content: markdown,
      },
      201,
    );
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.patch("/api/skills/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = validateSkillId(c.req.param("id"));
    if (!id) {
      return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: "Invalid skill ID" } }, 400);
    }
    const defaultWs = await getOrCreateDefaultWorkspace(user.id);
    const key = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}/SKILL.md`;
    const buf = await workspaceStorage.read(key);
    if (!buf) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Skill not found" } }, 404);
    }
    const body = await parseJsonBody(c, patchSkillSchema);
    const current = parseSkillFrontmatter(buf.toString("utf8"), id);
    const nextMarkdown = formatSkillDoc({
      name: body.name ?? current.name,
      description: body.description ?? current.description,
      category: body.category ?? current.category,
      disabled: body.enabled !== undefined ? !body.enabled : current.disabled,
      body: body.content !== undefined ? body.content : current.body,
    });
    await workspaceStorage.write(key, nextMarkdown, "text/markdown");
    await invalidateSkillsIndex(user.id, workspaceStorage, defaultWs.storagePrefix);
    return c.json({
      id,
      name: body.name ?? current.name,
      description: body.description ?? current.description,
      category: body.category ?? current.category,
      path: `${SKILLS_DIR}/${id}/SKILL.md`,
      enabled: body.enabled !== undefined ? body.enabled : !current.disabled,
      content: nextMarkdown,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.delete("/api/skills/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = validateSkillId(c.req.param("id"));
    if (!id) {
      return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: "Invalid skill ID" } }, 400);
    }
    const defaultWs = await getOrCreateDefaultWorkspace(user.id);
    const objects = await workspaceStorage.list(`${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}`, {
      limit: 1000,
    });
    if (objects.length === 0) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Skill not found" } }, 404);
    }
    for (const obj of objects) {
      await workspaceStorage.delete(obj.key);
    }
    await markBuiltinSkillDeleted(id, workspaceStorage, defaultWs.storagePrefix);
    await invalidateSkillsIndex(user.id, workspaceStorage, defaultWs.storagePrefix);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.post("/api/skills/builtin/:id/reset", async (c) => {
  try {
    const user = await requireUser(c);
    const id = validateSkillId(c.req.param("id"));
    if (!id) {
      return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: "Invalid skill ID" } }, 400);
    }
    const defaultWs = await getOrCreateDefaultWorkspace(user.id);
    const ok = await resetBuiltinSkill(user.id, id, workspaceStorage, defaultWs.storagePrefix);
    if (!ok) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Built-in skill not found" } }, 404);
    }
    return c.json({ ok: true, id });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

skillRoutes.post("/api/skills/builtin/reset-all", async (c) => {
  try {
    const user = await requireUser(c);
    const defaultWs = await getOrCreateDefaultWorkspace(user.id);
    const count = await resetAllBuiltinSkills(user.id, workspaceStorage, defaultWs.storagePrefix);
    return c.json({ ok: true, count });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
