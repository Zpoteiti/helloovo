import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  vector,
} from "drizzle-orm/pg-core";
import type { ModelRef, SendMessageInput } from "@helloovo/shared";

/* ── Enums ─────────────────────────────────────────────────────────── */

export const conversationKindEnum = pgEnum("conversation_kind", [
  "main",
  "side_quest",
  "automation",
  "channel_mirror",
  "subagent",
]);
export const messageRoleEnum = pgEnum("message_role", [
  "user",
  "assistant",
  "tool",
  "system_divider",
]);
export const channelTypeEnum = pgEnum("channel_type", [
  "web",
  "wechat_ilink",
  "wecom",
  "slack",
  "telegram",
  "discord",
]);
export const modelCapabilityEnum = pgEnum("model_capability", [
  "chat",
  "voice_realtime",
]);
export const voiceCallStatusEnum = pgEnum("voice_call_status", [
  "active",
  "ended",
  "failed",
]);
export const providerKindEnum = pgEnum("provider_kind", [
  "openai",
  "anthropic",
  "google",
  "openai_compatible",
]);
export const permissionModeEnum = pgEnum("permission_mode", [
  "plan",
  "build",
  "unrestricted",
]);
export const resourceTypeEnum = pgEnum("resource_type", [
  "device",
  "provider_credential",
  "workspace",
  "mcp_server",
  "folder",
]);
export const resourceRoleEnum = pgEnum("resource_role", [
  "viewer",
  "editor",
  "operator",
  "admin",
]);
export const shareTargetTypeEnum = pgEnum("share_target_type", [
  "user",
  "org",
  "org_group",
]);
export const runStatusEnum = pgEnum("run_status", [
  "queued",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export const triggerSourceEnum = pgEnum("trigger_source", [
  "web",
  "im",
  "cron",
  "heartbeat",
  "webhook",
  "approval_resume",
]);
export const approvalStatusEnum = pgEnum("approval_status", [
  "cancelled",
  "pending",
  "approved",
  "rejected",
  "expired",
]);
export const groupPolicyEnum = pgEnum("group_policy", ["mention_only"]);
export const heartbeatIntervalEnum = pgEnum("heartbeat_interval", [
  "off",
  "30m",
  "1h",
  "2h",
  "6h",
]);
export const deviceStatusEventTypeEnum = pgEnum("device_status_event_type", [
  "online",
  "offline",
]);

const timestamps = () => ({
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

/* ── Better Auth tables (plural, camelCase properties for adapter) ── */

export const users = pgTable("users", {
  id: id(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  ...timestamps(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    activeOrganizationId: text("active_organization_id"),
    ...timestamps(),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps(),
  },
  (table) => [index("accounts_user_id_idx").on(table.userId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: id(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (table) => [index("verifications_identifier_idx").on(table.identifier)],
);

export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  metadata: text("metadata"),
  ...timestamps(),
});

export const members = pgTable(
  "members",
  {
    id: id(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("members_org_idx").on(table.organizationId),
    index("members_user_idx").on(table.userId),
  ],
);

export const invitations = pgTable(
  "invitations",
  {
    id: id(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").notNull(),
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("invitations_org_idx").on(table.organizationId)],
);

/* ── Personal API keys (PAT) ───────────────────────────────────────── */

export const apiKeys = pgTable(
  "api_keys",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    keyPrefix: text("key_prefix").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default(["*"]),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("api_keys_user_idx").on(table.userId)],
);

/* ── User preferences ──────────────────────────────────────────────── */

export const userPreferences = pgTable("user_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  timezone: text("timezone").notNull().default("UTC"),
  language: text("language").notNull().default("en"),
  lastUsedModelJson: jsonb("last_used_model_json").$type<ModelRef | null>(),
  subagentModelJson: jsonb("subagent_model_json").$type<ModelRef | null>(),
  favoriteModelsJson: jsonb("favorite_models_json").$type<string[]>().notNull().default([]),
  telemetryOptIn: boolean("telemetry_opt_in").notNull().default(false),
  heartbeatJson: jsonb("heartbeat_json").$type<Record<string, unknown> | null>(),
  dreamJson: jsonb("dream_json").$type<Record<string, unknown> | null>(),
  ...timestamps(),
});

/* ── Org groups & polymorphic sharing ──────────────────────────────── */

export const orgGroups = pgTable(
  "org_groups",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("org_groups_org_name_uidx").on(table.orgId, table.name),
  ],
);

export const orgGroupMembers = pgTable(
  "org_group_members",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => orgGroups.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.groupId, table.userId] })],
);

export const resourceShares = pgTable(
  "resource_shares",
  {
    id: id(),
    resourceType: resourceTypeEnum("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    targetType: shareTargetTypeEnum("target_type").notNull(),
    targetId: text("target_id").notNull(),
    role: resourceRoleEnum("role").notNull().default("viewer"),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps(),
  },
  (table) => [
    index("resource_shares_resource_idx").on(
      table.resourceType,
      table.resourceId,
    ),
    index("resource_shares_target_idx").on(table.targetType, table.targetId),
  ],
);

/* ── Conversations, messages, runs, approvals ─────────────────────── */

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: conversationKindEnum("kind").notNull().default("main"),
    parentConversationId: text("parent_conversation_id"),
    title: text("title"),
    automationKey: text("automation_key"),
    topicStartSeq: integer("topic_start_seq").notNull().default(0),
    permissionMode: permissionModeEnum("permission_mode")
      .notNull()
      .default("build"),
    allowOthersPersonalResources: boolean("allow_others_personal_resources")
      .notNull()
      .default(false),
    lastUsedModelJson: jsonb("last_used_model_json").$type<ModelRef | null>(),
    lastDeviceEventAt: timestamp("last_device_event_at", { withTimezone: true }),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    channelType: channelTypeEnum("channel_type"),
    unread: boolean("unread").notNull().default(false),
    ...timestamps(),
  },
  (table) => [
    index("conversations_owner_kind_idx").on(table.ownerUserId, table.kind),
    uniqueIndex("conversations_owner_automation_key_uidx")
      .on(table.ownerUserId, table.automationKey)
      .where(sql`${table.kind} = 'automation' AND ${table.automationKey} IS NOT NULL`),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: messageRoleEnum("role").notNull(),
    partsJson: jsonb("parts_json").$type<unknown[]>().notNull().default([]),
    supersededBySeq: integer("superseded_by_seq"),
    isCompactedSummary: boolean("is_compacted_summary")
      .notNull()
      .default(false),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("messages_conversation_seq_uidx").on(
      table.conversationId,
      table.seq,
    ),
    index("messages_conversation_idx").on(table.conversationId, table.seq),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: id(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: runStatusEnum("status").notNull().default("queued"),
    triggerSource: triggerSourceEnum("trigger_source").notNull().default("web"),
    sourceRef: text("source_ref"),
    modelJson: jsonb("model_json").$type<ModelRef | null>(),
    permissionMode: permissionModeEnum("permission_mode")
      .notNull()
      .default("build"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    cancelRequested: boolean("cancel_requested").notNull().default(false),
    stepCount: integer("step_count").notNull().default(0),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps(),
  },
  (table) => [
    index("agent_runs_conversation_idx").on(table.conversationId, table.status),
    index("agent_runs_lease_idx").on(table.status, table.leaseExpiresAt),
  ],
);

export const pendingMessages = pgTable(
  "pending_messages",
  {
    id: id(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => agentRuns.id, {
      onDelete: "set null",
    }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    attachmentsJson: jsonb("attachments_json")
      .$type<SendMessageInput["attachments"]>()
      .notNull()
      .default([]),
    modelJson: jsonb("model_json").$type<ModelRef | null>(),
    steer: boolean("steer").notNull().default(false),
    interrupt: boolean("interrupt").notNull().default(false),
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("pending_messages_conversation_idx").on(
      table.conversationId,
      table.status,
    ),
  ],
);

export const pendingApprovals = pgTable(
  "pending_approvals",
  {
    id: id(),
    runId: text("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    toolCallId: text("tool_call_id").notNull(),
    toolName: text("tool_name").notNull(),
    targetDevice: text("target_device"),
    argumentsJson: jsonb("arguments_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    requiredApproverUserId: text("required_approver_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    hmacSignature: text("hmac_signature").notNull(),
    status: approvalStatusEnum("status").notNull().default("pending"),
    decidedByUserId: text("decided_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    decisionReason: text("decision_reason"),
    secretValuesEncrypted: text("secret_values_encrypted"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("pending_approvals_conversation_idx").on(
      table.conversationId,
      table.status,
    ),
    index("pending_approvals_approver_idx").on(
      table.requiredApproverUserId,
      table.status,
    ),
  ],
);

export const backgroundTasks = pgTable(
  "background_tasks",
  {
    id: id(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    parentRunId: text("parent_run_id"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().default("subagent"),
    role: text("role"),
    label: text("label").notNull(),
    modelId: text("model_id"),
    provider: text("provider"),
    targetDevice: text("target_device"),
    commandSummary: text("command_summary"),
    remoteJobId: text("remote_job_id"),
    subagentConversationId: text("subagent_conversation_id").references(
      () => conversations.id,
      { onDelete: "set null" },
    ),
    credentialId: text("credential_id").references(
      () => providerCredentials.id,
      { onDelete: "set null" },
    ),
    reasoning: text("reasoning"),
    systemInstructions: text("system_instructions"),
    permissionMode: permissionModeEnum("permission_mode")
      .notNull()
      .default("build"),
    triggerSource: triggerSourceEnum("trigger_source").notNull().default("web"),
    status: text("status").notNull().default("running"),
    resultSummary: text("result_summary"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    steps: integer("steps").notNull().default(0),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    wakePending: boolean("wake_pending").notNull().default(false),
    logPath: text("log_path"),
    notifyAt: timestamp("notify_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps(),
  },
  (table) => [
    index("background_tasks_conversation_status_idx").on(
      table.conversationId,
      table.status,
    ),
    index("background_tasks_user_status_idx").on(table.userId, table.status),
    index("background_tasks_notify_due_idx")
      .on(table.status, table.notifyAt)
      .where(sql`${table.status} = 'running' AND ${table.notifyAt} IS NOT NULL`),
  ],
);

/* ── Provider credentials, endpoints, pricing, usage ──────────────── */

export const providerCredentials = pgTable(
  "provider_credentials",
  {
    id: id(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    label: text("label").notNull(),
    provider: providerKindEnum("provider").notNull(),
    baseUrl: text("base_url"),
    encryptedApiKey: text("encrypted_api_key").notNull(),
    capability: modelCapabilityEnum("capability").notNull(),
    modelIdsJson: jsonb("model_ids_json").$type<string[]>().notNull().default([]),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps(),
  },
  (table) => [
    index("provider_credentials_user_idx").on(table.userId),
    index("provider_credentials_org_idx").on(table.orgId),
    index("provider_credentials_capability_idx").on(table.capability),
  ],
);

export const modelEndpoints = pgTable(
  "model_endpoints",
  {
    id: id(),
    credentialId: text("credential_id")
      .notNull()
      .references(() => providerCredentials.id, { onDelete: "cascade" }),
    modelId: text("model_id").notNull(),
    displayName: text("display_name"),
    capability: modelCapabilityEnum("capability").notNull(),
    contextWindow: integer("context_window"),
    maxOutputTokens: integer("max_output_tokens"),
    supportsVision: boolean("supports_vision").notNull().default(false),
    supportsTools: boolean("supports_tools").notNull().default(true),
    supportsReasoning: boolean("supports_reasoning").notNull().default(false),
    reasoningLevelsJson: text("reasoning_levels_json"),
    modalitiesJson: jsonb("modalities_json").$type<string[]>().default([]),
    inputCostPerMillion: numeric("input_cost_per_million", { mode: "number" }),
    outputCostPerMillion: numeric("output_cost_per_million", { mode: "number" }),
    cacheReadCostPerMillion: numeric("cache_read_cost_per_million", {
      mode: "number",
    }),
    cacheWriteCostPerMillion: numeric("cache_write_cost_per_million", {
      mode: "number",
    }),
    customPricingUpdatedAt: timestamp("custom_pricing_updated_at", {
      withTimezone: true,
    }),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("model_endpoints_credential_model_uidx").on(
      table.credentialId,
      table.modelId,
    ),
  ],
);

export const modelPricingOverrides = pgTable(
  "model_pricing_overrides",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    modelId: text("model_id").notNull(),
    provider: text("provider"),
    inputCostPerMillion: numeric("input_cost_per_million", { mode: "number" }),
    outputCostPerMillion: numeric("output_cost_per_million", { mode: "number" }),
    cacheReadCostPerMillion: numeric("cache_read_cost_per_million", {
      mode: "number",
    }),
    cacheWriteCostPerMillion: numeric("cache_write_cost_per_million", {
      mode: "number",
    }),
    contextWindow: integer("context_window"),
    updatedByUserId: text("updated_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("model_pricing_overrides_user_model_provider_uidx").on(
      table.userId,
      table.modelId,
      table.provider,
    ),
  ],
);

export const usageLedger = pgTable(
  "usage_ledger",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    runId: text("run_id").references(() => agentRuns.id, {
      onDelete: "set null",
    }),
    credentialId: text("credential_id").references(
      () => providerCredentials.id,
      { onDelete: "set null" },
    ),
    stepIndex: integer("step_index").notNull().default(0),
    provider: text("provider").notNull(),
    modelId: text("model_id").notNull(),
    capability: modelCapabilityEnum("capability").notNull().default("chat"),
    source: text("source").notNull().default("chat"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    reasoningTokens: integer("reasoning_tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { mode: "number" }).notNull().default(0),
    latencyMs: integer("latency_ms"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("usage_ledger_user_created_idx").on(table.userId, table.createdAt),
    index("usage_ledger_run_idx").on(table.runId),
  ],
);

/* ── Memory documents / versions / vector chunks ──────────────────── */

export const memoryDocuments = pgTable(
  "memory_documents",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    docKey: text("doc_key").notNull(),
    content: text("content").notNull().default(""),
    version: integer("version").notNull().default(1),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("memory_documents_user_key_uidx").on(
      table.userId,
      table.docKey,
    ),
  ],
);

export const memoryDocumentVersions = pgTable(
  "memory_document_versions",
  {
    id: id(),
    documentId: text("document_id")
      .notNull()
      .references(() => memoryDocuments.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    docKey: text("doc_key").notNull(),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    createdBy: text("created_by").notNull().default("user"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("memory_versions_doc_version_uidx").on(
      table.documentId,
      table.version,
    ),
  ],
);

export const memoryChunks = pgTable(
  "memory_chunks",
  {
    id: id(),
    documentId: text("document_id")
      .notNull()
      .references(() => memoryDocuments.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: 1536 }),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("memory_chunks_document_idx").on(table.documentId),
    index("memory_chunks_user_idx").on(table.userId),
  ],
);

/* ── Devices, pairing, workspaces, MCP ────────────────────────────── */

export const devices = pgTable(
  "devices",
  {
    id: id(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    capabilitiesJson: jsonb("capabilities_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    appVersion: text("app_version").notNull().default(""),
    deviceTokenHash: text("device_token_hash").notNull().unique(),
    publicKey: text("public_key"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps(),
  },
  (table) => [
    index("devices_owner_idx").on(table.ownerUserId),
    uniqueIndex("devices_owner_lower_name_active_idx")
      .on(table.ownerUserId, sql`lower(${table.name})`)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

export const deviceStatusEvents = pgTable(
  "device_status_events",
  {
    id: id(),
    deviceId: text("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    deviceName: text("device_name").notNull(),
    eventType: deviceStatusEventTypeEnum("event_type").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("device_status_events_occurred_idx").on(table.occurredAt)],
);

export const devicePairingCodes = pgTable(
  "device_pairing_codes",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull().unique(),
    deviceName: text("device_name"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("device_pairing_codes_user_idx").on(table.userId)],
);

export const desktopAuthCodes = pgTable(
  "desktop_auth_codes",
  {
    id: id(),
    codeHash: text("code_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeChallenge: text("code_challenge").notNull(),
    deviceName: text("device_name"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("desktop_auth_codes_user_idx").on(table.userId)],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: id(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, {
        onDelete: "cascade",
      }),
    name: text("name").notNull(),
    storagePrefix: text("storage_prefix").notNull().unique(),
    ...timestamps(),
  },
  (table) => [index("workspaces_owner_idx").on(table.ownerUserId)],
);

// The published private home contains no workspace data. Blocks live in object storage.
export const computerHomes = pgTable("computer_homes", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  revision: text("revision").notNull(),
  platform: text("platform").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  manifest: jsonb("manifest").$type<{
    digest: string; blocks: string[]; toolBlocks?: number;
    prior?: { revision: string; platform: string; sizeBytes: number; digest: string; blocks: string[]; toolBlocks?: number };
  }>().notNull(),
  ...timestamps(),
});

// A folder points into its owner's ordinary S3 tree. No second quota-bearing workspace.
export const sharedFolders = pgTable("shared_folders", {
  id: text("id").primaryKey().$defaultFn(() => "fld_" + crypto.randomUUID()),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  path: text("path").notNull(),
  version: text("version").notNull().$defaultFn(() => crypto.randomUUID()),
  ...timestamps(),
}, (t) => [uniqueIndex("shared_folders_source_uidx").on(t.workspaceId, t.path)]);

// Revocation keeps a version even without an entry so a later regrant cannot revive an old handle.
export const folderEntries = pgTable("folder_entries", {
  folderId: text("folder_id").notNull().references(() => sharedFolders.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  path: text("path"),
  version: text("version").notNull().$defaultFn(() => crypto.randomUUID()),
}, (t) => [
  primaryKey({ columns: [t.folderId, t.userId] }),
  uniqueIndex("folder_entries_user_path_uidx").on(t.userId, t.path),
]);

export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: id(),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    transport: text("transport").notNull().default("http"),
    authType: text("auth_type").notNull().default("none"),
    encryptedSecret: text("encrypted_secret"),
    oauthMetadataJson: jsonb("oauth_metadata_json").$type<
      Record<string, unknown> | null
    >(),
    enabled: boolean("enabled").notNull().default(true),
    ...timestamps(),
  },
  (table) => [
    index("mcp_servers_owner_idx").on(table.ownerUserId),
    index("mcp_servers_org_idx").on(table.orgId),
  ],
);

export const mcpOauthTokens = pgTable(
  "mcp_oauth_tokens",
  {
    id: id(),
    mcpServerId: text("mcp_server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    encryptedAccessToken: text("encrypted_access_token").notNull(),
    encryptedRefreshToken: text("encrypted_refresh_token"),
    tokenType: text("token_type").notNull().default("Bearer"),
    scope: text("scope"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("mcp_oauth_tokens_server_user_uidx").on(
      table.mcpServerId,
      table.userId,
    ),
  ],
);

export const mcpOauthStates = pgTable(
  "mcp_oauth_states",
  {
    id: id(),
    stateHash: text("state_hash").notNull(),
    mcpServerId: text("mcp_server_id").references(() => mcpServers.id, {
      onDelete: "cascade",
    }),
    targetDeviceId: text("target_device_id").references(() => devices.id, {
      onDelete: "cascade",
    }),
    targetServerName: text("target_server_name"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    encryptedCodeVerifier: text("encrypted_code_verifier"),
    tokenEndpoint: text("token_endpoint"),
    clientId: text("client_id"),
    encryptedClientSecret: text("encrypted_client_secret"),
    redirectUri: text("redirect_uri").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("mcp_oauth_states_hash_uidx").on(table.stateHash),
    index("mcp_oauth_states_user_idx").on(table.userId),
  ],
);

/* ── Automations, webhooks, channels, audit, metadata ─────────────── */

export const automationJobs = pgTable(
  "automation_jobs",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().default("cron"),
    name: text("name"),
    cronExpression: text("cron_expression"),
    timezone: text("timezone").notNull().default("UTC"),
    prompt: text("prompt").notNull(),
    modelJson: jsonb("model_json").$type<ModelRef | null>(),
    permissionMode: permissionModeEnum("permission_mode")
      .notNull()
      .default("plan"),
    enabled: boolean("enabled").notNull().default(true),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    configJson: jsonb("config_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    ...timestamps(),
  },
  (table) => [index("automation_jobs_user_idx").on(table.userId, table.kind)],
);

export const inboundWebhooks = pgTable(
  "inbound_webhooks",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    encryptedSigningSecret: text("encrypted_signing_secret"),
    prompt: text("prompt").notNull().default(""),
    modelJson: jsonb("model_json").$type<ModelRef | null>(),
    permissionMode: permissionModeEnum("permission_mode")
      .notNull()
      .default("plan"),
    enabled: boolean("enabled").notNull().default(true),
    lastTriggeredAt: timestamp("last_triggered_at", { withTimezone: true }),
    ...timestamps(),
  },
  (table) => [index("inbound_webhooks_user_idx").on(table.userId)],
);

export const channelConnections = pgTable(
  "channel_connections",
  {
    id: id(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    channelType: channelTypeEnum("channel_type").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull().default("disconnected"),
    configJson: jsonb("config_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    encryptedCredentials: text("encrypted_credentials"),
    ...timestamps(),
  },
  (table) => [index("channel_connections_user_idx").on(table.userId)],
);

export const channelIdentities = pgTable(
  "channel_identities",
  {
    id: id(),
    channelConnectionId: text("channel_connection_id")
      .notNull()
      .references(() => channelConnections.id, { onDelete: "cascade" }),
    platformUserId: text("platform_user_id").notNull(),
    displayName: text("display_name"),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("channel_identities_connection_platform_uidx").on(
      table.channelConnectionId,
      table.platformUserId,
    ),
  ],
);

export const channelConversationBindings = pgTable(
  "channel_conversation_bindings",
  {
    id: id(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    channelConnectionId: text("channel_connection_id")
      .notNull()
      .references(() => channelConnections.id, { onDelete: "cascade" }),
    channelType: channelTypeEnum("channel_type").notNull(),
    platformConversationId: text("platform_conversation_id").notNull(),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    groupPolicy: groupPolicyEnum("group_policy").notNull().default("mention_only"),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("channel_bindings_connection_platform_uidx").on(
      table.channelConnectionId,
      table.platformConversationId,
    ),
    index("channel_bindings_conversation_idx").on(table.conversationId),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    action: text("action").notNull(),
    resourceType: text("resource_type"),
    resourceId: text("resource_id"),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .default({}),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("audit_logs_user_idx").on(table.userId),
    index("audit_logs_created_idx").on(table.createdAt),
  ],
);

export const serverMetadata = pgTable("server_metadata", {
  key: text("key").primaryKey(),
  valueJson: jsonb("value_json").$type<unknown>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => sql`now()`),
});

export const savedApprovals = pgTable(
  "saved_approvals",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    toolPattern: text("tool_pattern").notNull(),
    commandPattern: text("command_pattern"),
    targetDevice: text("target_device"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("saved_approvals_user_idx").on(table.userId)],
);

export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex("push_subscriptions_endpoint_uidx").on(table.endpoint),
    index("push_subscriptions_user_idx").on(table.userId),
  ],
);

/* ── Inferred row types ───────────────────────────────────────────── */

export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type Organization = typeof organizations.$inferSelect;
export type Member = typeof members.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type AgentRun = typeof agentRuns.$inferSelect;
export type PendingApproval = typeof pendingApprovals.$inferSelect;
export type ProviderCredential = typeof providerCredentials.$inferSelect;
export type Device = typeof devices.$inferSelect;
export type DeviceStatusEvent = typeof deviceStatusEvents.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type McpServer = typeof mcpServers.$inferSelect;
export type AutomationJob = typeof automationJobs.$inferSelect;
export type InboundWebhook = typeof inboundWebhooks.$inferSelect;
export type MemoryDocument = typeof memoryDocuments.$inferSelect;
export type SavedApprovalRow = typeof savedApprovals.$inferSelect;
export type ChannelConnection = typeof channelConnections.$inferSelect;
export type ChannelIdentity = typeof channelIdentities.$inferSelect;
export type ChannelConversationBinding =
  typeof channelConversationBindings.$inferSelect;

export const voiceCalls = pgTable(
  "voice_calls",
  {
    id: id(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    orgId: text("org_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    credentialId: text("credential_id").references(() => providerCredentials.id, {
      onDelete: "set null",
    }),
    provider: text("provider").notNull(),
    modelId: text("model_id").notNull(),
    protocol: text("protocol").notNull(),
    voice: text("voice"),
    permissionMode: permissionModeEnum("permission_mode")
      .notNull()
      .default("plan"),
    status: voiceCallStatusEnum("status").notNull().default("active"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    durationSeconds: integer("duration_seconds"),
    ...timestamps(),
  },
  (table) => [
    index("voice_calls_conversation_started_idx").on(
      table.conversationId,
      table.startedAt,
    ),
    index("voice_calls_user_status_idx").on(table.userId, table.status),
  ],
);

// Durable IM receipts. Drop encrypted payloads at terminal states, retain the
// opaque ID briefly so a provider retry cannot execute an already handled turn.
export const channelInbox = pgTable("channel_inbox", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "bigint" }).notNull(),
  connectionId: text("connection_id").notNull().references(() => channelConnections.id, { onDelete: "cascade" }),
  lane: text("lane").notNull(),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  conversationId: text("conversation_id").references(() => conversations.id, { onDelete: "cascade" }),
  runId: text("run_id"),
  status: text("status", { enum: [
    "queued", "dispatching", "running", "reply", "sending", "done", "cancelled", "uncertain",
  ] }).notNull().default("queued"),
  outcome: text("outcome"),
  encryptedEvent: text("encrypted_event"),
  encryptedReply: text("encrypted_reply"),
  ...timestamps(),
}, (t) => [
  index("channel_inbox_status_seq_idx").on(t.status, t.seq),
  index("channel_inbox_lane_seq_idx").on(t.lane, t.seq),
  index("channel_inbox_connection_idx").on(t.connectionId),
  index("channel_inbox_updated_idx").on(t.updatedAt),
]);

export const schema = {
  users,
  sessions,
  accounts,
  verifications,
  organizations,
  members,
  invitations,
  apiKeys,
  userPreferences,
  orgGroups,
  orgGroupMembers,
  resourceShares,
  conversations,
  messages,
  agentRuns,
  pendingMessages,
  pendingApprovals,
  providerCredentials,
  modelEndpoints,
  modelPricingOverrides,
  voiceCalls,
  usageLedger,
  memoryDocuments,
  memoryDocumentVersions,
  memoryChunks,
  devices,
  deviceStatusEvents,
  devicePairingCodes,
  workspaces,
  mcpServers,
  mcpOauthTokens,
  automationJobs,
  inboundWebhooks,
  channelConnections,
  channelIdentities,
  channelConversationBindings,
  channelInbox,
  computerHomes,
  auditLogs,
  serverMetadata,
  savedApprovals,
  pushSubscriptions,
};

export const authSchema = {
  users,
  sessions,
  accounts,
  verifications,
  organizations,
  members,
  invitations,
};
