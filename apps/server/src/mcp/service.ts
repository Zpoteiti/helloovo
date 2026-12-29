import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { mcpServers } from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import { checkOwnerOrOrgAdmin, serviceFail, type ServiceFailure } from "../security/access.js";
import { cloudMcpHub } from "./cloud-hub.js";

export async function findManageableMcpServer(
  userId: string,
  id: string,
  forbiddenMessage?: string,
): Promise<{ ok: true; server: typeof mcpServers.$inferSelect } | ServiceFailure> {
  const [row] = await db.select().from(mcpServers).where(eq(mcpServers.id, id)).limit(1);
  if (!row) return serviceFail(404, "MCP server not found");
  const denied = await checkOwnerOrOrgAdmin(userId, row.ownerUserId, row.orgId, forbiddenMessage);
  return denied ?? { ok: true, server: row };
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
      ...(input.oauthMetadataJson !== undefined ? { oauthMetadataJson: input.oauthMetadataJson } : {}),
      encryptedSecret: input.authType === "bearer" && input.secret ? encryptAtRest(input.secret) : null,
    })
    .returning();
  return created!;
}

export async function deleteCloudMcpServer(
  userId: string,
  id: string,
  forbiddenMessage?: string,
): Promise<{ ok: true; deletedId: string } | ServiceFailure> {
  const found = await findManageableMcpServer(userId, id, forbiddenMessage);
  if (!found.ok) return found;
  await db.delete(mcpServers).where(eq(mcpServers.id, found.server.id));
  await cloudMcpHub.invalidateServer(found.server.id);
  return { ok: true, deletedId: found.server.id };
}
