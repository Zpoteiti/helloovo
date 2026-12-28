import { Hono } from "hono";
import { and, eq, gt, inArray, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  channelConversationBindings,
  invitations,
  mcpServers,
  members,
  orgGroupMembers,
  orgGroups,
  organizations,
  providerCredentials,
  resourceShares,
  users,
  workspaces,
} from "../db/schema.js";
import { generateOpaqueCode } from "../lib/crypto.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";
import { getOrgRole as getMemberRole } from "../security/access.js";
import { evictSandboxesForUser } from "../agent/sandbox-registry.js";

export const organizationRoutes = new Hono();

async function cleanupMemberOrgShares(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  orgId: string,
  targetUserId: string,
  orgGroupIds: string[],
): Promise<void> {
  // Remove shares owned by the departing user targeting this org or its groups.
  const orgTargetConds = [
    and(eq(resourceShares.targetType, "org"), eq(resourceShares.targetId, orgId)),
  ];
  if (orgGroupIds.length > 0) {
    orgTargetConds.push(
      and(
        eq(resourceShares.targetType, "org_group"),
        inArray(resourceShares.targetId, orgGroupIds),
      ),
    );
  }
  await tx
    .delete(resourceShares)
    .where(
      and(
        eq(resourceShares.ownerUserId, targetUserId),
        or(...orgTargetConds),
      ),
    );

  // Remove direct user shares between targetUserId and anyone who no longer
  // shares any organization with them after this removal.
  const remainingOrgs = await tx
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, targetUserId));
  const keepUserIds = new Set<string>([targetUserId]);
  if (remainingOrgs.length > 0) {
    const coMembers = await tx
      .select({ userId: members.userId })
      .from(members)
      .where(
        inArray(
          members.organizationId,
          remainingOrgs.map((r) => r.orgId),
        ),
      );
    for (const row of coMembers) keepUserIds.add(row.userId);
  }
  const keepList = [...keepUserIds];
  await tx
    .delete(resourceShares)
    .where(
      and(
        eq(resourceShares.targetType, "user"),
        or(
          and(
            eq(resourceShares.targetId, targetUserId),
            notInArray(resourceShares.ownerUserId, keepList),
          ),
          and(
            eq(resourceShares.ownerUserId, targetUserId),
            notInArray(resourceShares.targetId, keepList),
          ),
        ),
      ),
    );

  // Also remove direct user shares granted to the departing user on resources
  // owned directly by this organization (where ownerUserId is null).
  const [orgWs, orgMcps, orgCreds] = await Promise.all([
    tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.orgId, orgId)),
    tx.select({ id: mcpServers.id }).from(mcpServers).where(eq(mcpServers.orgId, orgId)),
    tx
      .select({ id: providerCredentials.id })
      .from(providerCredentials)
      .where(eq(providerCredentials.orgId, orgId)),
  ]);
  const orgOwnedConds = [];
  if (orgWs.length > 0) {
    orgOwnedConds.push(
      and(
        eq(resourceShares.resourceType, "workspace"),
        inArray(resourceShares.resourceId, orgWs.map((r) => r.id)),
      ),
    );
  }
  if (orgMcps.length > 0) {
    orgOwnedConds.push(
      and(
        eq(resourceShares.resourceType, "mcp_server"),
        inArray(resourceShares.resourceId, orgMcps.map((r) => r.id)),
      ),
    );
  }
  if (orgCreds.length > 0) {
    orgOwnedConds.push(
      and(
        eq(resourceShares.resourceType, "provider_credential"),
        inArray(resourceShares.resourceId, orgCreds.map((r) => r.id)),
      ),
    );
  }
  if (orgOwnedConds.length > 0) {
    await tx
      .delete(resourceShares)
      .where(
        and(
          eq(resourceShares.targetType, "user"),
          eq(resourceShares.targetId, targetUserId),
          or(...orgOwnedConds),
        ),
      );
  }
}

const createOrgSchema = z.object({
  name: z.string().min(1).max(120),
});

const updateOrgSchema = z.object({
  name: z.string().min(1).max(120).optional(),
});

const joinOrgSchema = z.object({
  inviteCode: z.string().min(1).max(128),
});

const createInviteSchema = z.object({
  role: z.enum(["member", "admin"]).default("member"),
  email: z.string().email().optional(),
});

const createGroupSchema = z.object({
  name: z.string().min(1).max(80),
});

const patchMemberRoleSchema = z.object({
  role: z.enum(["member", "admin"]),
});

const addGroupMemberSchema = z.object({
  userId: z.string().min(1),
});

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${base || "org"}-${generateOpaqueCode(6).toLowerCase()}`;
}

organizationRoutes.get("/api/organizations", async (c) => {
  try {
    const user = await requireUser(c);
    const memberships = await db
      .select({ orgId: members.organizationId, role: members.role })
      .from(members)
      .where(eq(members.userId, user.id));
    if (memberships.length === 0) return c.json({ organizations: [] });
    const roleMap = new Map(memberships.map((m) => [m.orgId, m.role]));
    const rows = await db
      .select()
      .from(organizations)
      .where(inArray(organizations.id, memberships.map((m) => m.orgId)));
    return c.json({
      organizations: rows.map((org) => ({
        id: org.id,
        name: org.name,
        slug: org.slug,
        role: roleMap.get(org.id) ?? "member",
        createdAt: org.createdAt.toISOString(),
      })),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.post("/api/organizations", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, createOrgSchema);
    const orgId = crypto.randomUUID();
    const now = new Date();
    const [created] = await db
      .insert(organizations)
      .values({
        id: orgId,
        name: body.name,
        slug: slugify(body.name),
        createdAt: now,
      })
      .returning();
    await db.insert(members).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId: user.id,
      role: "owner",
      createdAt: now,
    });
    return c.json(
      {
        id: created!.id,
        name: created!.name,
        slug: created!.slug,
        role: "owner",
        createdAt: created!.createdAt.toISOString(),
      },
      201,
    );
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.patch("/api/organizations/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const role = await getMemberRole(user.id, id);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    const body = await parseJsonBody(c, updateOrgSchema);
    const [updated] = await db
      .update(organizations)
      .set({ ...(body.name ? { name: body.name } : {}) })
      .where(eq(organizations.id, id))
      .returning();
    if (!updated) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Organization not found" } }, 404);
    }
    return c.json({
      id: updated.id,
      name: updated.name,
      slug: updated.slug,
      role,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.delete("/api/organizations/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const role = await getMemberRole(user.id, id);
    if (role !== "owner") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Owner access required" } }, 403);
    }
    await db.delete(organizations).where(eq(organizations.id, id));
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.post("/api/organizations/join", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, joinOrgSchema);
    const code = body.inviteCode.trim().toUpperCase();
    const now = new Date();
    const joined = await db.transaction(async (tx) => {
      const [pendingInvite] = await tx
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.id, code),
            eq(invitations.status, "pending"),
            gt(invitations.expiresAt, now),
          ),
        )
        .limit(1);
      if (!pendingInvite) return null;
      const targetEmail = pendingInvite.email?.trim().toLowerCase();
      if (
        targetEmail &&
        targetEmail !== "invite@placeholder.local" &&
        targetEmail !== user.email.trim().toLowerCase()
      ) {
        return { error: "invite_email_mismatch" as const };
      }
      const [invite] = await tx
        .update(invitations)
        .set({ status: "accepted" })
        .where(
          and(
            eq(invitations.id, pendingInvite.id),
            eq(invitations.status, "pending"),
            gt(invitations.expiresAt, now),
          ),
        )
        .returning();
      if (!invite) return null;
      const [existing] = await tx
        .select({ role: members.role })
        .from(members)
        .where(
          and(
            eq(members.userId, user.id),
            eq(members.organizationId, invite.organizationId),
          ),
        )
        .limit(1);
      if (!existing) {
        await tx.insert(members).values({
          id: crypto.randomUUID(),
          organizationId: invite.organizationId,
          userId: user.id,
          role: invite.role ?? "member",
          createdAt: now,
        });
      }
      const [org] = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.id, invite.organizationId))
        .limit(1);
      if (!org) return null;
      return {
        id: org.id,
        name: org.name,
        slug: org.slug,
        role: existing?.role ?? invite.role ?? "member",
      };
    });
    if (!joined) {
      return c.json(
        { error: { code: ErrorCodes.INVALID_INVITE_CODE, message: "Invalid or expired invite code" } },
        400,
      );
    }
    if ("error" in joined) {
      return c.json(
        {
          error: {
            code: ErrorCodes.FORBIDDEN,
            message: "This invite code was issued for a different email address",
          },
        },
        403,
      );
    }
    return c.json(joined);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.post("/api/organizations/:id/invites", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const role = await getMemberRole(user.id, id);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    const body = await parseJsonBody(c, createInviteSchema);
    const code = `OVO-${generateOpaqueCode(8)}`;
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await db.insert(invitations).values({
      id: code,
      organizationId: id,
      email: body.email ?? "invite@placeholder.local",
      role: body.role,
      status: "pending",
      expiresAt,
      inviterId: user.id,
      createdAt: new Date(),
    });
    return c.json({ code, inviteCode: code, expiresAt: expiresAt.toISOString() }, 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.get("/api/organizations/:id/members", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    if (!(await getMemberRole(user.id, id))) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member" } }, 403);
    }
    const rows = await db
      .select({
        id: members.id,
        userId: members.userId,
        role: members.role,
        name: users.name,
        email: users.email,
        image: users.image,
      })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.organizationId, id));
    return c.json({ members: rows });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.get("/api/organizations/:id/groups", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    if (!(await getMemberRole(user.id, id))) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member" } }, 403);
    }
    const rows = await db
      .select()
      .from(orgGroups)
      .where(eq(orgGroups.orgId, id));
    const groupIds = rows.map((g) => g.id);
    const counts = new Map<string, number>();
    if (groupIds.length > 0) {
      const memberRows = await db
        .select({ groupId: orgGroupMembers.groupId })
        .from(orgGroupMembers)
        .where(inArray(orgGroupMembers.groupId, groupIds));
      for (const mr of memberRows) {
        counts.set(mr.groupId, (counts.get(mr.groupId) ?? 0) + 1);
      }
    }
    return c.json({
      groups: rows.map((g) => ({
        ...g,
        memberCount: counts.get(g.id) ?? 0,
      })),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.post("/api/organizations/:id/leave", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("id");
    const role = await getMemberRole(user.id, orgId);
    if (!role) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member of this organization" } }, 403);
    }
    if (role === "owner") {
      const owners = await db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.organizationId, orgId), eq(members.role, "owner")));
      if (owners.length <= 1) {
        return c.json(
          {
            error: {
              code: ErrorCodes.CONFLICT,
              message: "Cannot leave as the last owner. Transfer ownership or delete the organization first.",
            },
          },
          409,
        );
      }
    }
    await db.transaction(async (tx) => {
      const groups = await tx
        .select({ id: orgGroups.id })
        .from(orgGroups)
        .where(eq(orgGroups.orgId, orgId));
      const groupIds = groups.map((g) => g.id);
      if (groupIds.length > 0) {
        await tx
          .delete(orgGroupMembers)
          .where(
            and(
              eq(orgGroupMembers.userId, user.id),
              inArray(orgGroupMembers.groupId, groupIds),
            ),
          );
      }
      await tx
        .delete(members)
        .where(and(eq(members.organizationId, orgId), eq(members.userId, user.id)));
      await cleanupMemberOrgShares(tx, orgId, user.id, groupIds);
    });
    await evictSandboxesForUser(user.id);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.patch("/api/organizations/:id/members/:userId", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("id");
    const targetUserId = c.req.param("userId");
    const actorRole = await getMemberRole(user.id, orgId);
    if (actorRole !== "owner" && actorRole !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    const [target] = await db
      .select()
      .from(members)
      .where(and(eq(members.organizationId, orgId), eq(members.userId, targetUserId)))
      .limit(1);
    if (!target) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Member not found" } }, 404);
    }
    if (target.role === "owner" && actorRole !== "owner") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Only an owner can modify another owner" } }, 403);
    }
    if (actorRole === "admin" && target.role !== "member") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admins can only manage regular members" } }, 403);
    }
    const body = await parseJsonBody(c, patchMemberRoleSchema);
    if (target.role === "owner") {
      const owners = await db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.organizationId, orgId), eq(members.role, "owner")));
      if (owners.length <= 1) {
        return c.json(
          {
            error: {
              code: ErrorCodes.CONFLICT,
              message: "Cannot demote the last owner",
            },
          },
          409,
        );
      }
    }
    const [updated] = await db
      .update(members)
      .set({ role: body.role })
      .where(and(eq(members.organizationId, orgId), eq(members.userId, targetUserId)))
      .returning({
        id: members.id,
        userId: members.userId,
        role: members.role,
      });
    return c.json(updated);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.delete("/api/organizations/:id/members/:userId", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("id");
    const targetUserId = c.req.param("userId");
    const actorRole = await getMemberRole(user.id, orgId);
    if (actorRole !== "owner" && actorRole !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    const [target] = await db
      .select()
      .from(members)
      .where(and(eq(members.organizationId, orgId), eq(members.userId, targetUserId)))
      .limit(1);
    if (!target) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Member not found" } }, 404);
    }
    if (target.role === "owner" && actorRole !== "owner") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Only an owner can remove an owner" } }, 403);
    }
    if (actorRole === "admin" && target.role !== "member") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admins can only remove regular members" } }, 403);
    }
    if (target.role === "owner") {
      const owners = await db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.organizationId, orgId), eq(members.role, "owner")));
      if (owners.length <= 1) {
        return c.json(
          { error: { code: ErrorCodes.CONFLICT, message: "Cannot remove the last owner" } },
          409,
        );
      }
    }
    await db.transaction(async (tx) => {
      const groups = await tx
        .select({ id: orgGroups.id })
        .from(orgGroups)
        .where(eq(orgGroups.orgId, orgId));
      const groupIds = groups.map((g) => g.id);
      if (groupIds.length > 0) {
        await tx
          .delete(orgGroupMembers)
          .where(
            and(
              eq(orgGroupMembers.userId, targetUserId),
              inArray(orgGroupMembers.groupId, groupIds),
            ),
          );
      }
      await tx
        .delete(members)
        .where(and(eq(members.organizationId, orgId), eq(members.userId, targetUserId)));
      await cleanupMemberOrgShares(tx, orgId, targetUserId, groupIds);
    });
    await evictSandboxesForUser(targetUserId);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.get("/api/organizations/:id/groups/:groupId/members", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("id");
    const groupId = c.req.param("groupId");
    if (!(await getMemberRole(user.id, orgId))) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member" } }, 403);
    }
    const [group] = await db
      .select({ id: orgGroups.id })
      .from(orgGroups)
      .where(and(eq(orgGroups.id, groupId), eq(orgGroups.orgId, orgId)))
      .limit(1);
    if (!group) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Group not found" } }, 404);
    }
    const rows = await db
      .select({
        userId: users.id,
        name: users.name,
        email: users.email,
        image: users.image,
      })
      .from(orgGroupMembers)
      .innerJoin(users, eq(users.id, orgGroupMembers.userId))
      .where(eq(orgGroupMembers.groupId, groupId));
    return c.json({ members: rows });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.post("/api/organizations/:id/groups/:groupId/members", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("id");
    const groupId = c.req.param("groupId");
    const actorRole = await getMemberRole(user.id, orgId);
    if (actorRole !== "owner" && actorRole !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    const [group] = await db
      .select({ id: orgGroups.id })
      .from(orgGroups)
      .where(and(eq(orgGroups.id, groupId), eq(orgGroups.orgId, orgId)))
      .limit(1);
    if (!group) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Group not found" } }, 404);
    }
    const body = await parseJsonBody(c, addGroupMemberSchema);
    if (!(await getMemberRole(body.userId, orgId))) {
      return c.json(
        { error: { code: ErrorCodes.FORBIDDEN, message: "Target user is not a member of this organization" } },
        403,
      );
    }
    await db
      .insert(orgGroupMembers)
      .values({ groupId, userId: body.userId })
      .onConflictDoNothing();
    return c.json({ ok: true, groupId, userId: body.userId }, 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.delete("/api/organizations/:id/groups/:groupId/members/:userId", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("id");
    const groupId = c.req.param("groupId");
    const targetUserId = c.req.param("userId");
    const actorRole = await getMemberRole(user.id, orgId);
    if (actorRole !== "owner" && actorRole !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    const [group] = await db
      .select({ id: orgGroups.id })
      .from(orgGroups)
      .where(and(eq(orgGroups.id, groupId), eq(orgGroups.orgId, orgId)))
      .limit(1);
    if (!group) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Group not found" } }, 404);
    }
    await db
      .delete(orgGroupMembers)
      .where(
        and(
          eq(orgGroupMembers.groupId, groupId),
          eq(orgGroupMembers.userId, targetUserId),
        ),
      );
    await evictSandboxesForUser(targetUserId);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.post("/api/organizations/:id/groups", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const role = await getMemberRole(user.id, id);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    const body = await parseJsonBody(c, createGroupSchema);
    const [created] = await db
      .insert(orgGroups)
      .values({ id: crypto.randomUUID(), orgId: id, name: body.name })
      .returning();
    return c.json(created, 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.delete("/api/organizations/:id/groups/:groupId", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const groupId = c.req.param("groupId");
    const role = await getMemberRole(user.id, id);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Admin access required" } }, 403);
    }
    await db
      .delete(orgGroups)
      .where(and(eq(orgGroups.id, groupId), eq(orgGroups.orgId, id)));
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

organizationRoutes.get("/api/organizations/:id/channels", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    if (!(await getMemberRole(user.id, id))) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member" } }, 403);
    }
    const rows = await db
      .select()
      .from(channelConversationBindings)
      .where(eq(channelConversationBindings.orgId, id));
    return c.json({ channels: rows });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
