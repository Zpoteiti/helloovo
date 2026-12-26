import { Hono } from "hono";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { skills } from "../db/schema.js";
import { BUILTIN_SKILLS, type BuiltinSkill } from "../skills/registry.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export { BUILTIN_SKILLS, type BuiltinSkill };

export const skillRoutes = new Hono();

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
    if (body.name !== undefined && body.name.toLowerCase() !== existing.name.toLowerCase()) {
      const scopeCond = existing.orgId
        ? eq(skills.orgId, existing.orgId)
        : and(eq(skills.ownerUserId, user.id), isNull(skills.orgId));
      const [duplicate] = await db
        .select({ id: skills.id })
        .from(skills)
        .where(
          and(
            scopeCond,
            sql`lower(${skills.name}) = ${body.name.toLowerCase()}`,
            ne(skills.id, id),
          ),
        )
        .limit(1);
      if (duplicate) {
        return c.json(
          { error: { code: ErrorCodes.CONFLICT, message: "A skill with that name already exists" } },
          409,
        );
      }
    }
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) updates.name = body.name;
    if (body.description !== undefined) updates.description = body.description;
    if (body.category !== undefined) updates.category = body.category || "Custom";
    if (body.content !== undefined) updates.content = body.content;
    if (body.enabled !== undefined) updates.enabled = body.enabled;
    let updated: typeof skills.$inferSelect | undefined;
    try {
      [updated] = await db
        .update(skills)
        .set(updates)
        .where(eq(skills.id, id))
        .returning();
    } catch (error) {
      const pgCode =
        error && typeof error === "object"
          ? ((error as { code?: unknown; cause?: { code?: unknown } }).code ??
            (error as { cause?: { code?: unknown } }).cause?.code)
          : undefined;
      if (pgCode === "23505") {
        return c.json(
          { error: { code: ErrorCodes.CONFLICT, message: "A skill with that name already exists" } },
          409,
        );
      }
      throw error;
    }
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
