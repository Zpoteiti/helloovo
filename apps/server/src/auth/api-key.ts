import { and, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "../db/index.js";
import { apiKeys, users } from "../db/schema.js";
import { sha256Hex } from "../lib/crypto.js";

export async function resolvePersonalApiKey(
  token: string,
): Promise<{ id: string; userId: string; email: string; name: string; image: string | null } | null> {
  const keyHash = sha256Hex(token);
  const now = new Date();
  const [row] = await db
    .select({
      keyId: apiKeys.id,
      userId: users.id,
      email: users.email,
      name: users.name,
      image: users.image,
      expiresAt: apiKeys.expiresAt,
    })
    .from(apiKeys)
    .innerJoin(users, eq(users.id, apiKeys.userId))
    .where(
      and(
        eq(apiKeys.keyHash, keyHash),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;
  void db
    .update(apiKeys)
    .set({ lastUsedAt: now })
    .where(eq(apiKeys.id, row.keyId))
    .catch(() => undefined);
  return {
    id: row.userId,
    userId: row.userId,
    email: row.email,
    name: row.name,
    image: row.image,
  };
}
