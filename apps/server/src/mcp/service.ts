import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { mcpServers, members } from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import { cloudMcpHub } from "./cloud-hub.js";

export type McpServiceError = {
  ok: false;
  status: 403 | 404;
  code: "forbidden" | "not_found";
  message: string;
};

export async function findManageableMcpServer(
  userId: string,
  id: string,
  forbiddenMessage?: string,
): Promise<{ ok: true; server: typeof mcpServers.$inferSelect } | McpServiceError> {
  const [row] = await db
    .select()
    .from(mcpServers)
    .where(eq(mcpServers.id, id))
    .limit(1);
  if (!row) {
    return { ok: false, status: 404, code: "not_found", message: "MCP server not found" };
  }
  if (row.ownerUserId !== userId) {
    if (!row.orgId) {
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: forbiddenMessage ?? "Forbidden",
      };
    }
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, row.orgId)))
      .limit(1);
    if (!member || !["owner", "admin"].includes(member.role)) {
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: forbiddenMessage ?? "Organization admin required",
      };
    }
  }
  return { ok: true, server: row };
}

export async function createCloudMcpServer(input: {
  userId: string;
  orgId?: string | null;
  name: string;
  url: string;
  transport: "http" | "sse";
  authType: "none" | "bearer" | "oauth";
  secret?: string | null;
  oauthMetadataJson?: Record<string, unknown> | null;
}): Promise<typeof mcpServers.$inferSelect> {
  const [created] = await db
    .insert(mcpServers)
    .values({
      ownerUserId: input.orgId ? null : input.userId,
      orgId: input.orgId ?? null,
      name: input.name,
      url: input.url,
      transport: input.transport,
      authType: input.authType,
      ...(input.oauthMetadataJson !== undefined
        ? { oauthMetadataJson: input.oauthMetadataJson }
        : {}),
      encryptedSecret:
        input.authType === "bearer" && input.secret
          ? encryptAtRest(input.secret)
          : null,
    })
    .returning();
  return created!;
}

export async function deleteCloudMcpServer(
  userId: string,
  id: string,
  forbiddenMessage?: string,
): Promise<{ ok: true; deletedId: string } | McpServiceError> {
  const found = await findManageableMcpServer(userId, id, forbiddenMessage);
  if (!found.ok) return found;
  await db.delete(mcpServers).where(eq(mcpServers.id, found.server.id));
  await cloudMcpHub.invalidateServer(found.server.id);
  return { ok: true, deletedId: found.server.id };
}
