import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import { findProviderPresetForCredential, type ReasoningTierSchema } from "@helloovo/shared";
import { db, type DbSession } from "../db/index.js";
import { modelEndpoints, providerCredentials } from "../db/schema.js";
import { findCatalogEntry } from "../models/catalog.js";
import { parseReasoningLevelsJson } from "../models/connection-test.js";
import { canAccessModelCredential, isOrgAdminRole, listAccessibleProviderCredentials } from "../security/access.js";

function safeBaseUrl(url: string | null) {
  if (!url || url.length > 2048 || !URL.canParse(url)) return null;
  const value = new URL(url);
  if (value.protocol !== "https:" || value.username || value.password || value.search || value.hash) return null;
  return url;
}

export async function readProviderSettings(userId: string, database: DbSession = db) {
  const { personal, orgs, shared, orgMemberships } =
    await listAccessibleProviderCredentials(userId, { database, includeGlobal: false });
  const memberships = new Map(orgMemberships.map((m) => [m.orgId, m]));
  // Only personal credentials can be delegated outside the owning account.
  // Organization credentials require current membership, even after a share.
  const rows = [...personal, ...orgs, ...shared.filter((row) => row.userId && !row.orgId)];
  const providers = rows.map((row) => {
    const org = row.orgId ? memberships.get(row.orgId) : undefined;
    const owned = row.userId === userId;
    const baseUrl = owned || org ? safeBaseUrl(row.baseUrl) : null;
    return {
      id: row.id, label: row.label, provider: row.provider, capability: row.capability,
      baseUrl, modelIds: row.modelIdsJson,
      scope: org ? "organization" as const : owned ? "personal" as const : "shared" as const,
      orgId: row.orgId, orgName: org?.orgName ?? null,
      // Do not solicit a replacement key when we cannot show its actual destination.
      canManage: (!row.baseUrl || Boolean(baseUrl)) && (org ? isOrgAdminRole(org.role) : owned),
    };
  });
  const managedOrganizations = orgMemberships.filter((m) => isOrgAdminRole(m.role))
    .map((m) => ({ id: m.orgId, name: m.orgName })).sort((a, b) => a.id.localeCompare(b.id));
  return { providers, managedOrganizations, versions: rows.map((r) => [r.id, r.updatedAt]) };
}

function fail(code: string, message: string) {
  return { ok: false as const, error: { code, message } };
}

function validateModelReasoning(
  modelId: string,
  requested?: z.infer<typeof ReasoningTierSchema>,
  options?: {
    isCustom?: boolean;
    endpointReasoningLevels?: readonly Exclude<z.infer<typeof ReasoningTierSchema>, "provider-default">[] | null;
  },
):
  | { ok: true; reasoning: z.infer<typeof ReasoningTierSchema> }
  | ReturnType<typeof fail> {
  const reasoning = requested ?? "provider-default";
  if (reasoning === "provider-default") return { ok: true, reasoning };
  if (options?.endpointReasoningLevels && options.endpointReasoningLevels.length > 0) {
    if (!options.endpointReasoningLevels.includes(reasoning)) {
      return fail(
        "validation_error",
        `Reasoning "${reasoning}" not supported by ${modelId}. Allowed: ${options.endpointReasoningLevels.join(", ")}`,
      );
    }
    return { ok: true, reasoning };
  }
  if (options?.isCustom) {
    return fail(
      "validation_error",
      `Reasoning "${reasoning}" is not configured for custom model ${modelId}. Allowed: provider-default`,
    );
  }
  const allowed = findCatalogEntry(modelId)?.reasoningLevels ?? [];
  if (allowed.length > 0 && !allowed.includes(reasoning)) {
    return fail(
      "validation_error",
      `Reasoning "${reasoning}" not supported by ${modelId}. Allowed: ${allowed.join(", ")}`,
    );
  }
  return { ok: true, reasoning };
}

export async function resolveAccessibleChatModelRef(
  userId: string,
  credentialId: string,
  modelId: string,
  requestedReasoning?: z.infer<typeof ReasoningTierSchema>,
  database: DbSession = db,
) {
  const [cred] = await database
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.id, credentialId))
    .limit(1);
  if (!cred) return fail("not_found", "Credential not found");
  if (cred.capability !== "chat") {
    return fail("capability_mismatch", `Credential capability is ${cred.capability}, expected chat`);
  }
  if (!(await canAccessModelCredential(userId, cred, database))) {
    return fail("forbidden", "Credential is not accessible");
  }
  const isCustom = Boolean(
    findProviderPresetForCredential(cred.provider, cred.baseUrl)?.isCustom,
  );
  const [ep] = await database
    .select({ reasoningLevelsJson: modelEndpoints.reasoningLevelsJson })
    .from(modelEndpoints)
    .where(
      and(
        eq(modelEndpoints.credentialId, cred.id),
        eq(modelEndpoints.modelId, modelId),
      ),
    )
    .limit(1);
  const reasoningRes = validateModelReasoning(modelId, requestedReasoning, {
    isCustom,
    endpointReasoningLevels: parseReasoningLevelsJson(ep?.reasoningLevelsJson),
  });
  if (!reasoningRes.ok) return reasoningRes;
  return {
    ok: true as const,
    ref: {
      credentialId: cred.id,
      modelId,
      reasoning: (reasoningRes as { ok: true; reasoning: z.infer<typeof ReasoningTierSchema> }).reasoning,
    },
  };
}
