import type { CommandOutput, ComputerStatus, DirectoryPage, FolderInfo, FolderLookupResult, SettingsDocument, SkillDetail } from "@helloovo/shared";
import type {
  AccountPasswordStatus,
  AskQuestionAnswers,
  Attachment,
  AuthConfig,
  AutomationsResponse,
  BackgroundTask,
  CatalogEntry,
  ChatMessage,
  ConversationsResponse,
  CreateProviderCredentialInput,
  CredentialsResponse,
  CronTask,
  Device,
  DevicesResponse,
  DreamConfig,
  FileContentResponse,
  FileEntry,
  HeartbeatConfig,
  McpServer,
  MeResponse,
  MemoryResponse,
  MessagesResponse,
  ModelCapability,
  ModelRef,
  ChannelBindInfo,
  ChannelBindingInfo,
  ChannelConnectionInfo,
  ChannelIdentityInfo,
  OrgChannelsResponse,
  OrgGroup,
  OrgGroupMember,
  OrgMember,
  Organization,
  ResourceShareEntry,
  ShareTargetsResponse,
  PairingCodeResponse,
  PersonalChannelsResponse,
  WeChatQrPollResponse,
  WeChatQrStartResponse,
  PendingApproval,
  PendingMessageItem,
  PermissionMode,
  PricingOverride,
  ProviderCredential,
  SavedApproval,
  SendMessageInput,
  Skill,
  SkillDetailResponse,
  StartVoiceCallInput,
  StartVoiceCallResponse,
  TestConnectionInput,
  TestConnectionResult,
  UpdateAccountPasswordInput,
  UpdateAccountPasswordResult,
  UpdateProviderCredentialInput,
  UsageResponse,
  VoiceActiveTask,
  VoiceCallRecord,
  VoiceModelOption,
  VoiceTaskNotice,
  WebhookTask,
  Workspace,
} from "./types";

import { asArray, fetchResponse, getList, normalizeConversation, normalizeMessage, normalizeMessagesWithToolResults, request } from "./api-core";
export { ApiError, attachmentRawUrl, errorText } from "./api-core";

export const api = {
  commandOutput: (id: string) => request<CommandOutput>("/api/computer/commands/" + encodeURIComponent(id)),
  computer: (usage = false) => request<ComputerStatus>("/api/computer" + (usage ? "?usage=1" : "")),
  settings: () => request<SettingsDocument>("/api/me/settings"),
  saveSettings: (document: SettingsDocument, secrets: Record<string, string>) =>
    request<SettingsDocument>("/api/me/settings", { method: "PUT", body: { document, secrets } }),
  // Auth
  getAuthConfig: () => request<AuthConfig>("/api/auth/config"),
  signInEmail: (email: string, password: string) =>
    request<unknown>("/api/auth/sign-in/email", { method: "POST", body: { email, password } }),
  signUpEmail: (input: {
    email: string;
    password: string;
    name: string;
    inviteCode?: string;
    turnstileToken?: string;
  }) => request<unknown>("/api/auth/sign-up/email", { method: "POST", body: input }),
  sendVerificationOtp: (email: string, turnstileToken?: string) =>
    request<unknown>("/api/auth/email-otp/send-verification-otp", {
      method: "POST",
      body: { email, type: "email-verification", turnstileToken },
    }),
  verifyEmailOtp: (email: string, otp: string) =>
    request<unknown>("/api/auth/email-otp/verify-email", { method: "POST", body: { email, otp } }),
  requestPasswordReset: (email: string, turnstileToken?: string) =>
    request<unknown>("/api/auth/request-password-reset", {
      method: "POST",
      body: { email, redirectTo: "/auth?tab=login", turnstileToken },
    }),
  oauthSignIn: (
    provider: string,
    callbackURL = "/",
    errorCallbackURL?: string,
    inviteCode?: string,
  ) =>
    request<{ url?: string }>("/api/auth/sign-in/social", {
      method: "POST",
      body: {
        provider,
        callbackURL,
        ...(errorCallbackURL ? { errorCallbackURL } : {}),
        ...(inviteCode ? { inviteCode } : {}),
      },
    }),
  signOut: () => request<unknown>("/api/auth/sign-out", { method: "POST", body: {} }),
  authorizeDesktop: (payload: {
    codeChallenge: string;
    state: string;
    deviceName?: string;
  }) =>
    request<{ code: string; expiresAt: string; redirectUrl: string }>(
      "/api/desktop-auth/authorize",
      { method: "POST", body: payload },
    ),

  // Profile & setup
  getMe: () => request<MeResponse>("/api/me"),
  patchMe: (input: {
    timezone?: string;
    lastUsedModel?: ModelRef | null;
    subagentModel?: ModelRef | null;
    favoriteModels?: string[];
    telemetryOptIn?: boolean;
    name?: string;
    language?: "en" | "zh";
  }) => request<MeResponse>("/api/me", { method: "PATCH", body: input }),
  deleteMe: (confirmEmail: string) =>
    request<{ ok: true }>("/api/me", { method: "DELETE", body: { confirmEmail } }),
  uploadAvatar: (file: File) =>
    request<{ image: string }>("/api/me/avatar", {
      method: "PUT",
      rawBody: file,
      headers: { "Content-Type": file.type || "application/octet-stream" },
    }),
  deleteAvatar: () =>
    request<{ image: null }>("/api/me/avatar", { method: "DELETE" }),
  getPasswordStatus: () =>
    request<AccountPasswordStatus>("/api/account/password-status"),
  updatePassword: (input: UpdateAccountPasswordInput) =>
    request<UpdateAccountPasswordResult>("/api/account/password", {
      method: "POST",
      body: input,
    }),

  // Memory
  getMemory: async (): Promise<MemoryResponse> => {
    const raw = await request<Partial<MemoryResponse>>("/api/me/memory");
    return {
      soul: { content: raw.soul?.content ?? "", version: raw.soul?.version ?? 1 },
      memory: { content: raw.memory?.content ?? "", version: raw.memory?.version ?? 1 },
      versions: asArray(raw.versions),
    };
  },
  putSoul: (content: string) =>
    request<unknown>("/api/me/memory/soul", { method: "PUT", body: { content } }),
  putMemory: (content: string) =>
    request<unknown>("/api/me/memory/memory", { method: "PUT", body: { content } }),
  rollbackMemory: (version: number) =>
    request<unknown>("/api/me/memory/rollback", { method: "POST", body: { doc: "memory", version } satisfies import("@helloovo/shared").MemoryRollback }),

  // Conversations & runs
  getConversations: async (): Promise<ConversationsResponse> => {
    const raw = await request<Partial<ConversationsResponse>>("/api/conversations");
    return {
      main: normalizeConversation(raw.main),
      sideQuests: asArray(raw.sideQuests),
      subagents: asArray(raw.subagents),
      automations: asArray(raw.automations),
      channelMirrors: asArray(raw.channelMirrors),
      unreadAutomations: raw.unreadAutomations ?? 0,
    };
  },
  createSideQuest: (input: { parentConversationId?: string; title?: string } = {}) =>
    request<{ id?: string; conversationId?: string }>("/api/conversations/side-quest", {
      method: "POST",
      body: input,
    }),
  getMessages: async (conversationId: string, signal?: AbortSignal): Promise<MessagesResponse> => {
    const raw = await request<Partial<MessagesResponse>>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      { signal },
    );
    return {
      messages: normalizeMessagesWithToolResults(asArray(raw.messages)),
      pendingApprovals: asArray<PendingApproval>(raw.pendingApprovals),
      activeRunId: raw.activeRunId ?? null,
      lastUsedModel: raw.lastUsedModel ?? null,
      permissionMode: raw.permissionMode,
      kind: raw.kind,
      conversation: raw.conversation,
    };
  },
  patchConversation: (
    conversationId: string,
    patch: { permissionMode?: PermissionMode },
  ) =>
    request<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}`, {
      method: "PATCH",
      body: patch,
    }),
  sendMessage: (conversationId: string, input: SendMessageInput) =>
    request<{ runId: string; messageId: string; queued: boolean }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      { method: "POST", body: input },
    ),
  getPendingMessages: async (conversationId: string, signal?: AbortSignal): Promise<PendingMessageItem[]> => {
    const raw = await request<{ items?: PendingMessageItem[] }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/pending-messages`,
      { signal },
    );
    return asArray<PendingMessageItem>(raw.items);
  },
  updatePendingMessage: (
    conversationId: string,
    pendingId: string,
    patch: { content?: string; steer?: boolean },
  ) =>
    request<{ item: PendingMessageItem }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/pending-messages/${encodeURIComponent(pendingId)}`,
      { method: "PATCH", body: patch },
    ),
  deletePendingMessage: (conversationId: string, pendingId: string) =>
    request<{ ok: boolean }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/pending-messages/${encodeURIComponent(pendingId)}`,
      { method: "DELETE" },
    ),
  sendCommand: (
    conversationId: string,
    command: "/new" | "/compact" | "/undo" | "/help",
    args?: string,
    instruction?: string,
  ) =>
    request<{
      ok?: boolean;
      message?: string;
      content?: string;
      help?: string[];
      compacted?: boolean;
      summarizedCount?: number;
      keptCount?: number;
      undone?: number;
    }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/commands`,
      {
        method: "POST",
        body: {
          command,
          ...(args !== undefined ? { args } : {}),
          ...(instruction ? { instruction } : {}),
        },
      },
    ),
  postOnboarding: async (
    conversationId: string,
    input:
      | { action: "seed"; language: "en" | "zh" }
      | {
          action: "soul_reply";
          nickname?: string;
          note?: string;
          skipped?: boolean;
          language: "en" | "zh";
        },
  ): Promise<{ seeded?: boolean; ok?: boolean; soulSaved?: boolean; messages: ChatMessage[] }> => {
    const raw = await request<{
      seeded?: boolean;
      ok?: boolean;
      soulSaved?: boolean;
      messages?: unknown[];
    }>(`/api/conversations/${encodeURIComponent(conversationId)}/onboarding`, {
      method: "POST",
      body: input,
    });
    return {
      seeded: raw.seeded,
      ok: raw.ok,
      soulSaved: raw.soulSaved,
      messages: asArray(raw.messages).map(normalizeMessage),
    };
  },
  cancelRun: (runId: string) =>
    request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      body: {},
    }),
  getConversationTasks: async (conversationId: string): Promise<BackgroundTask[]> => {
    const raw = await request<{ tasks?: BackgroundTask[] }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/tasks`,
    );
    return asArray<BackgroundTask>(raw.tasks);
  },
  killTask: (taskId: string) =>
    request<{ ok: boolean; status?: string }>(
      `/api/tasks/${encodeURIComponent(taskId)}/kill`,
      { method: "POST", body: {} },
    ),

  // Approvals
  decideApproval: (
    approvalId: string,
    input: {
      decision: "approved" | "rejected";
      reason?: string;
      secretValues?: Record<string, string>;
      alwaysAllow?: boolean;
    },
  ) =>
    request<unknown>(`/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
      method: "POST",
      body: input,
    }),

  // Interactive questions
  answerQuestion: (
    conversationId: string,
    questionId: string,
    answers: AskQuestionAnswers,
  ) =>
    request<{
      ok: true;
      status: "answered";
      questionId: string;
      answers: AskQuestionAnswers;
      formatted: string;
    }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/questions/${encodeURIComponent(questionId)}/answer`,
      { method: "POST", body: { answers } },
    ),
  dismissQuestion: (
    conversationId: string,
    questionId: string,
    reason?: string,
  ) =>
    request<{
      ok: true;
      status: "dismissed";
      questionId: string;
      reason: string | null;
    }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/questions/${encodeURIComponent(questionId)}/dismiss`,
      { method: "POST", body: reason ? { reason } : {} },
    ),

  // Saved always-allow rules
  getSavedApprovals: async (): Promise<SavedApproval[]> => {
    const raw = await request<{ savedApprovals?: SavedApproval[] }>(
      "/api/approvals/saved",
    );
    return asArray<SavedApproval>(raw.savedApprovals);
  },
  deleteSavedApproval: (id: string) =>
    request<{ ok: boolean }>(
      `/api/approvals/saved/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  // Models & credentials
  getCatalog: (capability: ModelCapability) =>
    getList<CatalogEntry>(
      `/api/models/catalog?capability=${encodeURIComponent(capability)}`,
      ["models", "catalog", "entries"],
    ),
  getCredentials: async (): Promise<CredentialsResponse> => {
    const raw = await request<Partial<CredentialsResponse>>("/api/models/credentials");
    return {
      personal: asArray<ProviderCredential>(raw.personal),
      orgs: asArray<CredentialsResponse["orgs"][number]>(raw.orgs).map((org) => ({
        orgId: org.orgId,
        orgName: org.orgName,
        credentials: asArray<ProviderCredential>(org.credentials),
      })),
      global: asArray<ProviderCredential>(raw.global),
    };
  },
  createCredential: (input: CreateProviderCredentialInput) =>
    request<ProviderCredential>("/api/models/credentials", { method: "POST", body: input }),
  startOpenRouterOAuth: (input: {
    orgId?: string | null;
    returnTo?: "/setup" | "/settings?tab=models";
  }) =>
    request<{ authorizeUrl: string }>("/api/models/openrouter/start", {
      method: "POST",
      body: input,
    }),
  updateCredential: (id: string, patch: UpdateProviderCredentialInput) =>
    request<ProviderCredential>(`/api/models/credentials/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: patch,
    }),
  deleteCredential: (id: string) =>
    request<{ ok: boolean }>(`/api/models/credentials/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  testConnection: (input: TestConnectionInput) =>
    request<TestConnectionResult>("/api/models/test-connection", { method: "POST", body: input }),

  // Model pricing overrides (global catalog pricing; writes scoped to last editor)
  getPricingOverrides: async (): Promise<PricingOverride[]> => {
    const raw = await request<{ overrides?: PricingOverride[] }>(
      "/api/models/pricing-overrides",
    );
    return asArray<PricingOverride>(raw.overrides);
  },
  putPricingOverride: (input: {
    modelId: string;
    provider?: string | null;
    inputCostPerMillion?: number | null;
    outputCostPerMillion?: number | null;
    cacheReadCostPerMillion?: number | null;
    cacheWriteCostPerMillion?: number | null;
    contextWindow?: number | null;
  }) =>
    request<PricingOverride>("/api/models/pricing-overrides", {
      method: "PUT",
      body: input,
    }),
  deletePricingOverride: (id: string) =>
    request<{ ok: boolean }>(
      `/api/models/pricing-overrides/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  // Usage
  getUsage: async (
    days = 30,
    orgId?: string,
    bucket: "day" | "week" | "month" = "day",
    signal?: AbortSignal,
  ): Promise<UsageResponse> => {
    const params = new URLSearchParams({ days: String(days), bucket });
    if (orgId) params.set("orgId", orgId);
    const raw = await request<Partial<UsageResponse>>(`/api/usage?${params.toString()}`, { signal });
    return {
      bucket: raw.bucket ?? bucket,
      totals: raw.totals ?? {},
      dailyHeatmap: asArray(raw.dailyHeatmap),
      series: asArray(raw.series),
      byModel: asArray(raw.byModel),
      bySource: asArray(raw.bySource),
      byUser: asArray(raw.byUser),
    };
  },

  // Devices
  getDevices: async (): Promise<DevicesResponse> => {
    const raw = await request<Partial<DevicesResponse>>("/api/devices");
    return {
      devices: asArray<Device>(raw.devices),
      serverUrl: raw.serverUrl ?? null,
      serverFingerprint: raw.serverFingerprint ?? null,
    };
  },
  createPairingCode: () =>
    request<PairingCodeResponse>("/api/devices/pairing-codes", { method: "POST", body: {} }),
  updateDevice: (id: string, patch: { name?: string; sharedShares?: unknown }) =>
    request<Device>(`/api/devices/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  transferDevice: (id: string, targetUserId: string, name?: string) =>
    request<Device>(`/api/devices/${encodeURIComponent(id)}/transfer`, {
      method: "POST",
      body: name?.trim() ? { targetUserId, name: name.trim() } : { targetUserId },
    }),
  deleteDevice: (id: string) =>
    request<{ ok: boolean }>(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getDeviceLocalMcp: (deviceId: string) =>
    request<{
      servers: Array<{
        name: string;
        transport: "stdio" | "http" | "sse";
        oauth?: boolean;
        status: "connected" | "error" | "auth_required" | "disabled";
        error?: string;
        authUrl?: string;
        tools: Array<{ name: string; description?: string }>;
      }>;
      errors?: string[];
    }>(`/api/devices/${encodeURIComponent(deviceId)}/local-mcp`),
  upsertDeviceLocalMcp: (
    deviceId: string,
    input: {
      name: string;
      transport: "stdio" | "http" | "sse";
      command?: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      url?: string;
      headers?: Record<string, string>;
      oauth?: boolean;
      disabled?: boolean;
    },
  ) =>
    request<{
      ok: boolean;
      server: { name: string; status: string; error?: string; tools: Array<{ name: string }> };
    }>(`/api/devices/${encodeURIComponent(deviceId)}/local-mcp`, {
      method: "PUT",
      body: input,
    }),
  startDeviceLocalMcpOAuth: (deviceId: string, name: string) =>
    request<{
      ok: boolean;
      status: string;
      authUrl?: string;
      tools?: string[];
      error?: string;
    }>(
      `/api/devices/${encodeURIComponent(deviceId)}/local-mcp/${encodeURIComponent(name)}/oauth/start`,
      { method: "POST", body: {} },
    ),
  deleteDeviceLocalMcp: (deviceId: string, name: string) =>
    request<{ ok: boolean; removed: boolean }>(
      `/api/devices/${encodeURIComponent(deviceId)}/local-mcp/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),

  // Workspaces
  getWorkspaces: () => getList<Workspace>("/api/workspaces", ["workspaces"]),
  getFolder: async (id: string, path: string): Promise<FolderInfo | null> =>
    (await request<FolderLookupResult>(
      `/api/workspaces/${encodeURIComponent(id)}/folders?path=${encodeURIComponent(path)}`,
    )).folder ?? null,
  ensureFolder: (id: string, path: string) =>
    request<FolderInfo>(`/api/workspaces/${encodeURIComponent(id)}/folders`, { method: "POST", body: { path } }),
  moveFolder: (id: string, path: string, to: string) =>
    request<FolderInfo>(`/api/workspaces/${encodeURIComponent(id)}/folders`, { method: "PATCH", body: { path, to } }),
  deleteFolder: (id: string, path: string) =>
    request<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/folders?path=${encodeURIComponent(path)}`, { method: "DELETE" }),
  setFolderEntry: (id: string, path: string | null) =>
    request<{ ok: boolean; entryPath: string | null }>(`/api/folders/${encodeURIComponent(id)}/entry`,
      { method: "PUT", body: { path } }),
  createWorkspace: (input: { name: string }) =>
    request<Workspace>("/api/workspaces", { method: "POST", body: input }),
  transferWorkspace: (id: string, targetUserId: string) =>
    request<Workspace>(`/api/workspaces/${encodeURIComponent(id)}/transfer`, {
      method: "POST",
      body: { targetUserId },
    }),
  deleteWorkspace: (id: string) =>
    request<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listFiles: async (workspaceId: string, path = "", q = "", signal?: AbortSignal) => {
    const params = new URLSearchParams({ compact: "1" });
    if (path) params.set("path", path);
    if (q) params.set("q", q);
    const seen = new Set<string>();
    const entries: FileEntry[] = [];
    // Fetch metadata for this directory only. Global sorting and filtering
    // should include the last file even when the provider paginates the list.
    for (;;) {
      signal?.throwIfAborted();
      const raw = await request<(Partial<DirectoryPage> & { files?: FileEntry[]; items?: FileEntry[] }) | FileEntry[]>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files?${params}`, { signal },
      );
      if (Array.isArray(raw)) return raw;
      entries.push(...asArray<FileEntry>(raw.entries ?? raw.files ?? raw.items));
      if (!raw.nextAfter) return entries;
      if (seen.has(raw.nextAfter)) throw new Error("The directory cursor did not advance.");
      seen.add(raw.nextAfter);
      params.set("after", raw.nextAfter);
    }
  },
  getFileRawUrl: (workspaceId: string, path: string, download = false): string =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/files/raw?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`,
  getFileContent: async (workspaceId: string, path: string, signal?: AbortSignal): Promise<FileContentResponse> => {
    const res = await fetchResponse(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/content?path=${encodeURIComponent(path)}`,
      { signal },
    );
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const data = (await res.json()) as Record<string, unknown>;
      return {
        content: String(data.content ?? data.text ?? ""),
        etag: typeof data.etag === "string" ? data.etag : undefined,
        mimeType: (data.mimeType ?? data.mime_type ?? null) as string | null,
        binary: Boolean(data.binary),
        truncated: Boolean(data.truncated),
        size: (data.size ?? null) as number | null,
      };
    }
    return {
      content: await res.text(),
      mimeType: contentType || null,
    };
  },
  putFileContent: async (
    workspaceId: string,
    path: string,
    content: Blob | string,
    mimeType = "application/octet-stream",
    expected?: string | null,
  ): Promise<{ storageKey?: string; etag?: string }> => {
    const raw = await request<{ storageKey?: string; etag?: string }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/content?path=${encodeURIComponent(path)}`,
      {
        method: "PUT",
        rawBody: content,
        headers: { "Content-Type": mimeType, ...(expected === null ? { "If-None-Match": "*" }
          : expected ? { "If-Match": expected } : {}) },
      },
    );
    return raw ?? {};
  },
  deleteFile: (workspaceId: string, path: string, etag?: string) =>
    request<{ ok: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files?path=${encodeURIComponent(path)}`,
      { method: "DELETE", headers: etag ? { "If-Match": etag } : {} },
    ),
  uploadAttachment: async (
    workspaceId: string,
    file: File,
  ): Promise<Attachment> => {
    const safeName = file.name.replace(/[^\w.\-() ]+/g, "_");
    const path = `attachments/${Date.now()}-${safeName}`;
    const result = await api.putFileContent(
      workspaceId,
      path,
      file,
      file.type || "application/octet-stream",
    );
    return {
      storageKey: result.storageKey ?? path,
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
    };
  },

  // MCP & skills
  getMcpServers: (scope: "personal" | string) =>
    getList<McpServer>(`/api/mcp/servers?scope=${encodeURIComponent(scope)}`, ["servers"]),
  createMcpServer: (input: {
    name: string;
    url: string;
    transport: "http" | "sse";
    authType: "none" | "bearer" | "oauth";
    secret?: string;
    clientId?: string;
    clientSecret?: string;
    orgId?: string | null;
  }) => request<McpServer>("/api/mcp/servers", { method: "POST", body: input }),
  startMcpOAuth: (serverId: string) =>
    request<{ authorizeUrl: string }>(
      `/api/mcp/${encodeURIComponent(serverId)}/oauth/start`,
      { method: "POST", body: {} },
    ),
  deleteMcpServer: (id: string) =>
    request<{ ok: boolean }>(`/api/mcp/servers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  initializeSkills: () => request<import("@helloovo/shared").SkillsInitialization>(
    "/api/skills/builtin/initialize", { method: "POST" },
  ),
  getSkills: () => getList<Skill>("/api/skills", ["skills"]),
  createSkill: (input: {
    name: string;
    description: string;
    category: string;
    content: string;
  }) => request<SkillDetailResponse>("/api/skills", { method: "POST", body: input }),
  updateSkill: async (
    id: string,
    patch: {
      name?: string;
      description?: string;
      category?: string;
      content?: string;
      enabled?: boolean;
    },
    expectedEtag?: string,
  ): Promise<SkillDetailResponse> => {
    const res = await fetchResponse(`/api/skills/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: patch,
      headers: expectedEtag ? { "If-Match": `"${expectedEtag.replace(/^"+|"+$/g, "")}"` } : {},
    });
    const data = (await res.json()) as SkillDetailResponse;
    const rawHeader = res.headers.get("etag")?.trim();
    const headerEtag = rawHeader && /^"[^"]+"$/.test(rawHeader) ? rawHeader.slice(1, -1) : undefined;
    return { ...data, etag: headerEtag ?? data.etag };
  },
  getSkillDetail: async (id: string, signal?: AbortSignal): Promise<SkillDetailResponse> => {
    const res = await fetchResponse(`/api/skills/${encodeURIComponent(id)}`, { signal });
    const data = (await res.json()) as SkillDetailResponse & Pick<SkillDetail, "etag" | "frontmatterError">;
    const rawHeader = res.headers.get("etag")?.trim();
    const headerEtag = rawHeader && /^"[^"]+"$/.test(rawHeader) ? rawHeader.slice(1, -1) : undefined;
    return { ...data, etag: headerEtag ?? data.etag };
  },
  resetBuiltinSkill: (id: string) =>
    request<{ ok: boolean; id: string }>(
      `/api/skills/builtin/${encodeURIComponent(id)}/reset`,
      { method: "POST", body: {} },
    ),
  resetAllBuiltinSkills: () =>
    request<{ ok: boolean; count: number }>("/api/skills/builtin/reset-all", {
      method: "POST",
      body: {},
    }),
  deleteSkill: (id: string, etag?: string) =>
    request<{ ok: boolean }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: "DELETE", ...(etag && { headers: { "If-Match": `"${etag}"` } }),
    }),

  // Automations
  getAutomations: async (): Promise<AutomationsResponse> => {
    const raw = await request<Partial<AutomationsResponse>>("/api/automations");
    return {
      heartbeat: raw.heartbeat ?? null,
      dream: raw.dream ?? null,
      crons: asArray<CronTask>(raw.crons),
      webhooks: asArray<WebhookTask>(raw.webhooks),
      runs: asArray(raw.runs),
    };
  },
  putHeartbeat: (config: HeartbeatConfig) =>
    request<HeartbeatConfig>("/api/automations/heartbeat", { method: "PUT", body: config }),
  putDream: (config: DreamConfig) =>
    request<DreamConfig>("/api/automations/dream", { method: "PUT", body: config }),
  createCron: (input: {
    name?: string;
    cronExpression: string;
    timezone?: string;
    prompt: string;
    model?: ModelRef | null;
    permissionMode?: PermissionMode;
    cancelOnTaskId?: string | null;
  }) => request<CronTask>("/api/automations/crons", { method: "POST", body: input }),
  updateCron: (
    id: string,
    patch: {
      name?: string | null;
      cronExpression?: string;
      timezone?: string;
      prompt?: string;
      model?: ModelRef | null;
      permissionMode?: PermissionMode;
      enabled?: boolean;
      cancelOnTaskId?: string | null;
    },
  ) =>
    request<CronTask>(`/api/automations/crons/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: patch,
    }),
  deleteCron: (id: string) =>
    request<{ ok: boolean }>(`/api/automations/crons/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  createWebhook: (input: { name: string; prompt: string; enabled?: boolean }) =>
    request<WebhookTask>("/api/automations/webhooks", { method: "POST", body: input }),
  updateWebhook: (id: string, patch: { name?: string; enabled?: boolean; prompt?: string }) =>
    request<WebhookTask>(`/api/automations/webhooks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: patch,
    }),
  deleteWebhook: (id: string) =>
    request<{ ok: boolean }>(`/api/automations/webhooks/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  // Organizations
  getOrganizations: () => getList<Organization>("/api/organizations", ["organizations", "orgs"]),
  createOrganization: (name: string) =>
    request<Organization>("/api/organizations", { method: "POST", body: { name } }),
  updateOrganization: (id: string, patch: { name?: string }) =>
    request<Organization>(`/api/organizations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: patch,
    }),
  deleteOrganization: (id: string) =>
    request<{ ok: boolean }>(`/api/organizations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  joinOrganization: (inviteCode: string) =>
    request<Organization>("/api/organizations/join", {
      method: "POST",
      body: { inviteCode },
    }),
  createOrgInvite: (id: string, role = "member") =>
    request<{ code?: string; inviteCode?: string; url?: string }>(
      `/api/organizations/${encodeURIComponent(id)}/invites`,
      { method: "POST", body: { role } },
    ),
  getOrgMembers: (id: string) =>
    getList<OrgMember>(`/api/organizations/${encodeURIComponent(id)}/members`, ["members"]),
  getOrgGroups: (id: string) =>
    getList<OrgGroup>(`/api/organizations/${encodeURIComponent(id)}/groups`, ["groups"]),
  createOrgGroup: (id: string, name: string) =>
    request<OrgGroup>(`/api/organizations/${encodeURIComponent(id)}/groups`, {
      method: "POST",
      body: { name },
    }),
  deleteOrgGroup: (id: string, groupId: string) =>
    request<{ ok: boolean }>(
      `/api/organizations/${encodeURIComponent(id)}/groups/${encodeURIComponent(groupId)}`,
      { method: "DELETE" },
    ),
  leaveOrganization: (orgId: string) =>
    request<{ ok: boolean }>(
      `/api/organizations/${encodeURIComponent(orgId)}/leave`,
      { method: "POST", body: {} },
    ),
  updateOrgMemberRole: (orgId: string, userId: string, role: "member" | "admin") =>
    request<{ id: string; userId: string; role: string }>(
      `/api/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: { role } },
    ),
  removeOrgMember: (orgId: string, userId: string) =>
    request<{ ok: boolean }>(
      `/api/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  getOrgGroupMembers: async (orgId: string, groupId: string): Promise<OrgGroupMember[]> => {
    const raw = await request<{ members?: OrgGroupMember[] }>(
      `/api/organizations/${encodeURIComponent(orgId)}/groups/${encodeURIComponent(groupId)}/members`,
    );
    return asArray<OrgGroupMember>(raw?.members);
  },
  addOrgGroupMember: (orgId: string, groupId: string, userId: string) =>
    request<{ ok: boolean }>(
      `/api/organizations/${encodeURIComponent(orgId)}/groups/${encodeURIComponent(groupId)}/members`,
      { method: "POST", body: { userId } },
    ),
  removeOrgGroupMember: (orgId: string, groupId: string, userId: string) =>
    request<{ ok: boolean }>(
      `/api/organizations/${encodeURIComponent(orgId)}/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),

  // Fine-grained resource sharing
  getShareTargets: () => request<ShareTargetsResponse>("/api/shares/targets"),
  getResourceShares: async (
    resourceType: "device" | "workspace" | "folder" | "mcp_server" | "provider_credential",
    resourceId: string,
  ): Promise<ResourceShareEntry[]> => {
    const raw = await request<{ shares?: ResourceShareEntry[] }>(
      `/api/shares/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceId)}`,
    );
    return asArray<ResourceShareEntry>(raw?.shares);
  },
  putResourceShares: (
    resourceType: "device" | "workspace" | "folder" | "mcp_server" | "provider_credential",
    resourceId: string,
    shares: Array<{
      targetType: "user" | "org" | "org_group";
      targetId: string;
      role: "viewer" | "editor" | "operator" | "admin";
    }>,
    onlyIfUnshared = false,
  ) =>
    request<{ ok: boolean; shares: ResourceShareEntry[] }>(
      `/api/shares/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceId)}`,
      { method: "PUT", body: { shares }, ...(onlyIfUnshared && { headers: { "If-None-Match": "*" } }) },
    ),
  getOrgChannelsDetailed: async (orgId: string): Promise<OrgChannelsResponse> => {
    const raw = await request<Partial<OrgChannelsResponse>>(
      `/api/orgs/${encodeURIComponent(orgId)}/channels`,
    );
    return {
      channels: asArray<ChannelConnectionInfo>(raw.channels),
      bindings: asArray<ChannelBindingInfo>(raw.bindings),
    };
  },
  createOrgChannel: (
    orgId: string,
    input: {
      channelType: "discord" | "telegram" | "slack" | "wecom";
      name: string;
      credentials: Record<string, unknown>;
      config?: {
        groupPolicy?: "mention_only";
        bindHintCooldownSeconds?: number;
        botUsername?: string;
        botUserId?: string;
      };
    },
  ) =>
    request<ChannelConnectionInfo>(`/api/orgs/${encodeURIComponent(orgId)}/channels`, {
      method: "POST",
      body: input,
    }),
  updateOrgChannel: (
    orgId: string,
    connectionId: string,
    input: {
      name?: string;
      credentials?: Record<string, unknown>;
      config?: {
        groupPolicy?: "mention_only";
        bindHintCooldownSeconds?: number;
        botUsername?: string;
        botUserId?: string;
      };
    },
  ) =>
    request<ChannelConnectionInfo>(
      `/api/orgs/${encodeURIComponent(orgId)}/channels/${encodeURIComponent(connectionId)}`,
      { method: "PATCH", body: input },
    ),
  deleteOrgChannel: (orgId: string, connectionId: string) =>
    request<{ ok: boolean }>(
      `/api/orgs/${encodeURIComponent(orgId)}/channels/${encodeURIComponent(connectionId)}`,
      { method: "DELETE" },
    ),
  updateOrgChannelBinding: (
    orgId: string,
    connectionId: string,
    bindingId: string,
    patch: {
      groupPolicy?: "mention_only";
    },
  ) =>
    request<{ ok: boolean; binding: ChannelBindingInfo; config?: Record<string, unknown> }>(
      `/api/orgs/${encodeURIComponent(orgId)}/channels/${encodeURIComponent(connectionId)}/bindings/${encodeURIComponent(bindingId)}`,
      { method: "PATCH", body: patch },
    ),

  // Personal channels (WeChat iLink)
  getPersonalChannels: async (): Promise<PersonalChannelsResponse> => {
    const raw = await request<Partial<PersonalChannelsResponse>>("/api/channels/personal");
    return {
      connections: asArray<ChannelConnectionInfo>(raw.connections),
      identities: asArray<ChannelIdentityInfo>(raw.identities),
    };
  },
  deletePersonalChannel: (id: string) =>
    request<{ ok: boolean }>(`/api/channels/personal/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  startWechatQr: () =>
    request<WeChatQrStartResponse>("/api/channels/wechat/qr", {
      method: "POST",
      body: {},
    }),
  pollWechatQr: (sessionId: string) =>
    request<WeChatQrPollResponse>(
      `/api/channels/wechat/qr/${encodeURIComponent(sessionId)}`,
    ),

  // Signed channel bind confirmation
  getBindInfo: (token: string) =>
    request<ChannelBindInfo>(
      `/api/channels/bind?token=${encodeURIComponent(token)}`,
    ),
  confirmBind: (token: string) =>
    request<{
      ok: boolean;
      channelConnectionId: string;
      channelType: string;
      platformUserId: string;
      linkedUserId: string;
    }>("/api/channels/bind", { method: "POST", body: { token } }),

  // Realtime Voice
  getVoiceModels: async (): Promise<{ models: VoiceModelOption[] }> => {
    const raw = await request<{ models?: VoiceModelOption[] }>("/api/voice/models");
    return { models: asArray<VoiceModelOption>(raw.models) };
  },
  startVoiceCall: (input: StartVoiceCallInput) =>
    request<StartVoiceCallResponse>("/api/voice/calls", {
      method: "POST",
      body: input,
    }),
  appendVoiceTurns: (
    callId: string,
    turns: Array<{ role: "user" | "assistant"; text: string }>,
  ) =>
    request<{ saved: number; messageIds: string[] }>(
      `/api/voice/calls/${encodeURIComponent(callId)}/turns`,
      { method: "POST", body: { turns } },
    ),
  executeVoiceToolCall: (
    callId: string,
    input: {
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      spokenText?: string;
    },
  ) =>
    request<{ ok: boolean; result: unknown; endCall?: boolean }>(
      `/api/voice/calls/${encodeURIComponent(callId)}/tool-call`,
      { method: "POST", body: input },
    ),
  getVoiceCallNotices: async (
    callId: string,
  ): Promise<{ notices: VoiceTaskNotice[]; activeTasks: VoiceActiveTask[] }> => {
    const raw = await request<{
      notices?: VoiceTaskNotice[];
      activeTasks?: VoiceActiveTask[];
    }>(`/api/voice/calls/${encodeURIComponent(callId)}/notices`);
    return {
      notices: asArray<VoiceTaskNotice>(raw.notices),
      activeTasks: asArray<VoiceActiveTask>(raw.activeTasks),
    };
  },
  endVoiceCall: (callId: string, status?: "ended" | "failed") =>
    request<{ call: VoiceCallRecord }>(
      `/api/voice/calls/${encodeURIComponent(callId)}/end`,
      { method: "POST", body: status ? { status } : {} },
    ),

  // PWA Web Push notifications
  getPushConfig: () =>
    request<{ enabled: boolean; publicKey: string }>("/api/push/config"),
  subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    request<{ ok: boolean }>("/api/push/subscribe", { method: "POST", body: sub }),
  unsubscribePush: (endpoint: string) =>
    request<{ ok: boolean }>("/api/push/subscribe", { method: "DELETE", body: { endpoint } }),
  sendTestPush: () =>
    request<{ ok: boolean; sent: number; pruned: number }>("/api/push/test", {
      method: "POST",
      body: {},
    }),
};
