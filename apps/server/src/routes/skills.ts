import { Hono } from "hono";
import { z } from "zod";
import { BUILTIN_MANIFEST_REL, ErrorCodes, isValidSkillId } from "@helloovo/shared";
import {
  BUILTIN_SKILLS,
  SKILLS_DIR,
  SkillEncodingError,
  type BuiltinSkill,
  decodeSkillUtf8,
  formatSkillMarkdown,
  listWorkspaceSkills,
  ensureUserBuiltinSkills,
  markBuiltinSkillDeleted,
  invalidateSkillsIndex,
  parseSkillDocument,
  resetAllBuiltinSkills,
  resetBuiltinSkill,
  slugifySkillId,
  updateSkillDocument,
} from "../skills/registry.js";
import { workspaceStorage } from "../storage/index.js";
import { assertFolderWrite } from "../workspaces/folder-access.js";
import { assertWorkspaceQuota, withWorkspaceMutation } from "../storage/quota.js";
import { invalidateWorkspaceArchive } from "../agent/workspace-archive-cache.js";
import { defaultWorkspacePrefix, getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { purgeStoragePrefix } from "../workspaces/service.js";
import { ApiHttpError, parseJsonBody, requireUser } from "./helpers.js";
import { filePrecondition } from "./workspaces.js";

export { BUILTIN_SKILLS, type BuiltinSkill };

export const skillRoutes = new Hono();

const LONE_SURROGATE_RE =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

const createSkillSchema = z.object({
  id: z.string().trim().min(1).max(255).optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(2000).default(""),
  category: z.string().trim().max(40).default("Custom"),
  content: z.string().max(100_000).default(""),
});

const patchSkillSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(2000).optional(),
  category: z.string().trim().max(40).optional(),
  content: z.string().max(100_000).optional(),
  enabled: z.boolean().optional(),
});

function validateSkillId(raw: string): string | null {
  return isValidSkillId(raw) ? raw : null;
}

function validateExplicitSkillIdInput(raw: string): boolean {
  if (raw.startsWith(".") || raw.includes("..") || /[/\\\x00-\x1f\x7f]/.test(raw)) return false;
  if (LONE_SURROGATE_RE.test(raw)) return false;
  if (!/[\p{L}\p{N}_]/u.test(raw)) return false;
  return isValidSkillId(slugifySkillId(raw));
}

async function readSkillWithMeta(key: string): Promise<{ data: Buffer; etag?: string } | null> {
  if (workspaceStorage.readWithMeta) return workspaceStorage.readWithMeta(key);
  const data = await workspaceStorage.read(key);
  return data ? { data, etag: undefined } : null;
}

function decodeSkillOrThrow(buf: Buffer): string {
  try {
    return decodeSkillUtf8(buf);
  } catch (error) {
    if (error instanceof SkillEncodingError) {
      throw new ApiHttpError(422, ErrorCodes.VALIDATION_ERROR, error.message);
    }
    throw error;
  }
}

skillRoutes.post("/api/skills/builtin/initialize", async (c) => {
  const user = await requireUser(c);
  const root = await getOrCreateDefaultWorkspace(user.id);
  return c.json(await ensureUserBuiltinSkills(user.id, workspaceStorage, root.storagePrefix));
});

skillRoutes.get("/api/skills", async (c) => {
  const user = await requireUser(c);
  c.header("Cache-Control", "private, no-store");
  const prefix = defaultWorkspacePrefix(user.id);
  const all = await listWorkspaceSkills(user.id, workspaceStorage, prefix);
  const presentIds = new Set(all.map((s) => s.id));
  const missing = BUILTIN_SKILLS.filter(b => !presentIds.has(b.id));
  const installed = missing.length && await workspaceStorage.exists(prefix + "/" + BUILTIN_MANIFEST_REL);
  const deletedBuiltins = (installed ? missing : []).map((b) => ({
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
});

skillRoutes.get("/api/skills/:id", async (c) => {
  const user = await requireUser(c);
  const id = validateSkillId(c.req.param("id"));
  if (!id) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid skill ID");
  }
  const key = `${defaultWorkspacePrefix(user.id)}/${SKILLS_DIR}/${id}/SKILL.md`;
  const object = await readSkillWithMeta(key);
  if (!object) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Skill not found");
  }
  const raw = decodeSkillOrThrow(object.data);
  const parsed = parseSkillDocument(raw, id);
  c.header("Cache-Control", "private, no-store");
  if (object.etag) c.header("ETag", '"' + object.etag + '"');
  return c.json({
    id,
    name: parsed.name,
    description: parsed.description,
    category: parsed.category,
    enabled: !parsed.disabled,
    path: `${SKILLS_DIR}/${id}/SKILL.md`,
    source: BUILTIN_SKILLS.some(skill => skill.id === id) ? "builtin" : "user",
    content: raw,
    body: parsed.body,
    ...(object.etag ? { etag: object.etag } : {}),
    ...(parsed.frontmatterError ? { frontmatterError: parsed.frontmatterError } : {}),
  });
});

async function writeSkill(
  ownerUserId: string,
  storagePrefix: string,
  id: string,
  markdown: string,
  expectedEtag?: string | null,
): Promise<string | undefined> {
  const path = SKILLS_DIR + "/" + id + "/SKILL.md";
  const key = storagePrefix + "/" + path;
  await assertFolderWrite(ownerUserId, { ownerUserId, storagePrefix }, path);
  await assertWorkspaceQuota({
    ownerUserId, storage: workspaceStorage, existingKey: key, newBytes: Buffer.byteLength(markdown),
  });
  let writtenEtag: string | undefined;
  try {
    if (workspaceStorage.writeWithMeta) {
      writtenEtag = (await workspaceStorage.writeWithMeta(key, markdown, "text/markdown", expectedEtag)).etag;
    } else {
      await workspaceStorage.write(key, markdown, "text/markdown");
    }
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 412 || status === 409) {
      throw expectedEtag === null
        ? new ApiHttpError(409, ErrorCodes.CONFLICT, "A skill with that ID already exists")
        : new ApiHttpError(412, "precondition_failed", "This skill changed. Refresh to see the current version.");
    }
    throw error;
  }
  await Promise.all([invalidateWorkspaceArchive(storagePrefix), invalidateSkillsIndex(ownerUserId, workspaceStorage, storagePrefix)]);
  return writtenEtag;
}

skillRoutes.post("/api/skills", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, createSkillSchema);
  if (body.id !== undefined && !validateExplicitSkillIdInput(body.id)) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid skill ID");
  }
  const id = slugifySkillId(body.id ?? body.name);
  if (!isValidSkillId(id)) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid skill ID");
  }
  const defaultWs = await getOrCreateDefaultWorkspace(user.id);
  return withWorkspaceMutation(user.id, async () => {
    const key = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}/SKILL.md`;
    if (await workspaceStorage.exists(key)) {
      return c.json(
        { error: { code: ErrorCodes.CONFLICT, message: "A skill with that ID already exists" } },
        409,
      );
    }
    let markdown: string;
    try {
      markdown = formatSkillMarkdown({
        name: body.name,
        description: body.description,
        category: body.category || "Custom",
        body: body.content,
      });
    } catch (error) {
      throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, error instanceof Error ? error.message : "Invalid skill frontmatter");
    }
    const etag = await writeSkill(user.id, defaultWs.storagePrefix, id, markdown, null);
    const parsed = parseSkillDocument(markdown, id);
    c.header("Cache-Control", "private, no-store");
    if (etag) c.header("ETag", '"' + etag + '"');
    return c.json(
      {
        id,
        name: parsed.name,
        description: parsed.description,
        category: parsed.category,
        path: `${SKILLS_DIR}/${id}/SKILL.md`,
        source: "user",
        enabled: true,
        content: markdown,
        body: parsed.body,
        ...(etag ? { etag } : {}),
      },
      201,
    );
  });
});

skillRoutes.patch("/api/skills/:id", async (c) => {
  const user = await requireUser(c);
  const id = validateSkillId(c.req.param("id"));
  if (!id) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid skill ID");
  }
  const expected = filePrecondition(c.req.header("if-match"), c.req.header("if-none-match"), true);
  const defaultWs = await getOrCreateDefaultWorkspace(user.id);
  const body = await parseJsonBody(c, patchSkillSchema);
  return withWorkspaceMutation(user.id, async () => {
    const key = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}/SKILL.md`;
    const object = await readSkillWithMeta(key);
    if (!object) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Skill not found");
    }
    const conflict = new ApiHttpError(412, "precondition_failed", "This skill changed. Refresh to see the current version.");
    if (expected !== undefined && expected !== object.etag) {
      throw conflict;
    }
    const raw = decodeSkillOrThrow(object.data);
    const updated = updateSkillDocument(raw, id, {
      name: body.name,
      description: body.description,
      category: body.category,
      enabled: body.enabled,
      body: body.content,
    });
    if ("error" in updated) {
      throw new ApiHttpError(422, ErrorCodes.VALIDATION_ERROR, updated.error);
    }
    const etag = updated.markdown === raw
      ? object.etag
      : await writeSkill(user.id, defaultWs.storagePrefix, id, updated.markdown, expected ?? object.etag);
    c.header("Cache-Control", "private, no-store");
    if (etag) c.header("ETag", '"' + etag + '"');
    return c.json({
      id,
      name: updated.name,
      description: updated.description,
      category: updated.category,
      path: `${SKILLS_DIR}/${id}/SKILL.md`,
      enabled: !updated.disabled,
      source: BUILTIN_SKILLS.some(skill => skill.id === id) ? "builtin" : "user",
      content: updated.markdown,
      body: updated.body,
      ...(etag ? { etag } : {}),
    });
  });
});

skillRoutes.delete("/api/skills/:id", async (c) => {
  const user = await requireUser(c);
  const id = validateSkillId(c.req.param("id"));
  if (!id) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid skill ID");
  }
  const defaultWs = await getOrCreateDefaultWorkspace(user.id);
  const prefix = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}`;
  const expected = filePrecondition(c.req.header("if-match"), c.req.header("if-none-match"), true);
  await withWorkspaceMutation(user.id, async () => {
    const entry = prefix + "/SKILL.md";
    const current = await readSkillWithMeta(entry);
    if (!current) throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Skill not found");
    if (expected && current.etag !== expected) throw new ApiHttpError(412, "precondition_failed", "Skill changed. Refresh before deleting it.");
    try {
      const { deleted, failed } = await purgeStoragePrefix(prefix, workspaceStorage, entry, current.etag);
      if (failed) throw new ApiHttpError(500, ErrorCodes.INTERNAL_ERROR, "Some skill files could not be deleted. Retry deletion.");
      if (!deleted) throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Skill not found");
      await markBuiltinSkillDeleted(id, workspaceStorage, defaultWs.storagePrefix);
    } finally {
      // A partial deletion must invalidate both the archive and the preview.
      await Promise.all([
        invalidateWorkspaceArchive(defaultWs.storagePrefix),
        invalidateSkillsIndex(user.id, workspaceStorage, defaultWs.storagePrefix),
      ]);
    }
  });
  return c.json({ ok: true });
});

skillRoutes.post("/api/skills/builtin/:id/reset", async (c) => {
  const user = await requireUser(c);
  const id = validateSkillId(c.req.param("id"));
  if (!id) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid skill ID");
  }
  const defaultWs = await getOrCreateDefaultWorkspace(user.id);
  const ok = await resetBuiltinSkill(user.id, id, workspaceStorage, defaultWs.storagePrefix);
  if (!ok) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Built-in skill not found");
  }
  return c.json({ ok: true, id });
});

skillRoutes.post("/api/skills/builtin/reset-all", async (c) => {
  const user = await requireUser(c);
  const defaultWs = await getOrCreateDefaultWorkspace(user.id);
  const count = await resetAllBuiltinSkills(user.id, workspaceStorage, defaultWs.storagePrefix);
  return c.json({ ok: true, count });
});
