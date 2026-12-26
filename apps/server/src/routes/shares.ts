import { Hono } from "hono";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  ErrorCodes,
  ResourceRoleSchema,
  ResourceTypeSchema,
  ShareTargetTypeSchema,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  members,
  orgGroups,
  organizations,
  users,
  workspaces,
} from "../db/schema.js";
import {
  canManageResourceShares,
  listResourceSharesDetailed,
  replaceResourceSharesInTx,
  validateResourceShareTargets,
} from "../security/access.js";
import { isDefaultWorkspace } from "../workspaces/default.js";
import { evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const shareRoutes = new Hono();

const putSharesSchema = z.object({
  shares: z.array(
    z.object({
      targetType: ShareTargetTypeSchema,
      targetId: z.string().min(1),
      role: ResourceRoleSchema.optional(),
    }),
  ),
});

shareRoutes.get("/api/shares/targets", async (c) => {
  try {
    const user = await requireUser(c);
    const myMemberships = await db
      .select({ orgId: members.organizationId })
      .from(members)
      .where(eq(members.userId, user.id));
    const orgIds = myMemberships.map((m) => m.orgId);
    if (orgIds.length === 0) {
      return c.json({ orgs: [], groups: [], users: [] });
    }
    const [orgRows, groupRows, memberRows] = await Promise.all([
      db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(inArray(organizations.id, orgIds)),
      db
        .select({ id: orgGroups.id, orgId: orgGroups.orgId, name: orgGroups.name })
        .from(orgGroups)
        .where(inArray(orgGroups.orgId, orgIds)),
      db
        .select({
          userId: users.id,
          name: users.name,
          email: users.email,
          orgId: members.organizationId,
        })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(inArray(members.organizationId, orgIds)),
    ]);
    const userMap = new Map<string, { id: string; label: string; email: string }>();
    for (const row of memberRows) {
      if (row.userId === user.id) continue;
      if (!userMap.has(row.userId)) {
        userMap.set(row.userId, {
          id: row.userId,
          label: row.name?.trim() || row.email,
          email: row.email,
        });
      }
    }
    const orgNameMap = new Map(orgRows.map((o) => [o.id, o.name]));
    return c.json({
      orgs: orgRows,
      groups: groupRows.map((g) => ({
        id: g.id,
        orgId: g.orgId,
        orgName: orgNameMap.get(g.orgId) ?? "",
        name: g.name,
      })),
      users: [...userMap.values()],
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

shareRoutes.get("/api/shares/:resourceType/:resourceId", async (c) => {
  try {
    const user = await requireUser(c);
    const parsedType = ResourceTypeSchema.safeParse(c.req.param("resourceType"));
    if (!parsedType.success) {
      return c.json(
        { error: { code: ErrorCodes.VALIDATION_ERROR, message: "Invalid resource type" } },
        400,
      );
    }
    const resourceId = c.req.param("resourceId");
    const allowed = await canManageResourceShares(user.id, parsedType.data, resourceId);
    if (!allowed.ok) {
      return c.json({ error: { code: allowed.status === 404 ? ErrorCodes.NOT_FOUND : ErrorCodes.FORBIDDEN, message: allowed.message } }, allowed.status);
    }
    const shares = await listResourceSharesDetailed(parsedType.data, resourceId);
    return c.json({ shares });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

shareRoutes.put("/api/shares/:resourceType/:resourceId", async (c) => {
  try {
    const user = await requireUser(c);
    const parsedType = ResourceTypeSchema.safeParse(c.req.param("resourceType"));
    if (!parsedType.success) {
      return c.json(
        { error: { code: ErrorCodes.VALIDATION_ERROR, message: "Invalid resource type" } },
        400,
      );
    }
    const resourceType = parsedType.data;
    const resourceId = c.req.param("resourceId");
    const allowed = await canManageResourceShares(user.id, resourceType, resourceId);
    if (!allowed.ok) {
      return c.json({ error: { code: allowed.status === 404 ? ErrorCodes.NOT_FOUND : ErrorCodes.FORBIDDEN, message: allowed.message } }, allowed.status);
    }
    if (resourceType === "workspace") {
      const [ws] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, resourceId))
        .limit(1);
      if (ws && isDefaultWorkspace(ws)) {
        return c.json(
          { error: { code: ErrorCodes.VALIDATION_ERROR, message: "Default personal workspace cannot be shared" } },
          400,
        );
      }
    }
    const body = await parseJsonBody(c, putSharesSchema);
    const validation = await validateResourceShareTargets(user.id, body.shares);
    if (!validation.ok) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: validation.message } }, 403);
    }
    const defaultRole = resourceType === "device" ? "operator" : "viewer";
    await db.transaction(async (tx) => {
      await replaceResourceSharesInTx(tx, {
        actorUserId: user.id,
        ownerUserId: allowed.ownerUserId,
        resourceType,
        resourceId,
        shares: validation.deduped,
        defaultRole,
      });
    });
    if (resourceType === "workspace") {
      await evictSandboxesForWorkspace(resourceId, {
        excludeUserIds: allowed.ownerUserId ? new Set([allowed.ownerUserId]) : undefined,
      });
    }
    const shares = await listResourceSharesDetailed(resourceType, resourceId);
    return c.json({ ok: true, shares });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
