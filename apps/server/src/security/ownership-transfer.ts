import { and, eq, inArray } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import { members, resourceShares, users } from "../db/schema.js";
import { AccessDeniedError } from "./access.js";

export interface TransferTargetUser {
  id: string;
  name: string;
  email: string;
}

/**
 * Verify that `targetUserId` exists, is not `callerUserId`, and shares at least
 * one organization with the caller (matching `GET /api/shares/targets` peer scope).
 * Throws `AccessDeniedError` (HTTP 403) otherwise so non-peers cannot probe user IDs.
 */
export async function resolveOrgPeerTransferTarget(
  callerUserId: string,
  targetUserId: string,
  database: Pick<Database, "select"> = db,
): Promise<TransferTargetUser> {
  const targetId = targetUserId.trim();
  if (!targetId || targetId === callerUserId) {
    throw new AccessDeniedError("Cannot transfer ownership to yourself");
  }
  const myMemberships = await database
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, callerUserId));
  const orgIds = myMemberships.map((m) => m.orgId);
  if (orgIds.length === 0) {
    throw new AccessDeniedError("Target user must share an organization with you");
  }
  const [peer] = await database
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
    })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(and(inArray(members.organizationId, orgIds), eq(members.userId, targetId)))
    .limit(1);
  if (!peer) {
    throw new AccessDeniedError("Target user must share an organization with you");
  }
  return peer;
}

/**
 * Re-key `resource_shares.owner_user_id` inside the ownership-transfer transaction
 * (preventing `ON DELETE CASCADE` from wiping shares if the previous owner later
 * deletes their account) and delete any now-redundant direct share to the new owner.
 */
export async function transferResourceSharesOwnerInTx(
  tx: Pick<Database, "update" | "delete">,
  resourceType: "workspace" | "device" | "folder",
  resourceId: string,
  newOwnerUserId: string,
): Promise<void> {
  await tx
    .update(resourceShares)
    .set({ ownerUserId: newOwnerUserId })
    .where(
      and(
        eq(resourceShares.resourceType, resourceType),
        eq(resourceShares.resourceId, resourceId),
      ),
    );
  await tx
    .delete(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, resourceType),
        eq(resourceShares.resourceId, resourceId),
        eq(resourceShares.targetType, "user"),
        eq(resourceShares.targetId, newOwnerUserId),
      ),
    );
}
