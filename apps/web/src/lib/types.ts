import type {
  AutomationRunSummary,
  SubagentThread,
  AskQuestionAnswers,
  AskQuestionOption,
  AskQuestionPrompt,
  ConcreteReasoningTier,
  CreateProviderCredentialInput,
  DiscoveredModel,
  DreamConfig,
  HeartbeatConfig,
  HeartbeatInterval,
  ModelCapability,
  ModelEndpointConfig,
  ModelRef,
  PermissionMode,
  ProviderKind,
  ReasoningTier,
  ResourceRole,
  RunStreamEvent,
  SendMessageInput,
  ShareTargetType,
  SkillSummary,
  TestConnectionInput,
  TodoItem,
  ToolResultImage,
  UpdateProviderCredentialInput,
  UsageBucket,
  UsageDay,
  UsageSeriesPoint,
  VoiceCallStatus,
  VoiceProtocol,
} from "@helloovo/shared";

export type {
  AskQuestionAnswers,
  AskQuestionOption,
  AskQuestionPrompt,
  ConcreteReasoningTier,
  CreateProviderCredentialInput,
  DiscoveredModel,
  DreamConfig,
  HeartbeatConfig,
  HeartbeatInterval,
  ModelCapability,
  ModelEndpointConfig,
  ModelRef,
  PermissionMode,
  ProviderKind,
  ReasoningTier,
  ResourceRole,
  RunStreamEvent,
  SendMessageInput,
  ShareTargetType,
  TestConnectionInput,
  TodoItem,
  ToolResultImage,
  UpdateProviderCredentialInput,
  VoiceCallStatus,
  VoiceProtocol,
};

export interface User {
  id: string;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: string;
}

export interface MeResponse {
  user: User;
  timezone?: string | null;
  lastUsedModel?: ModelRef | null;
  subagentModel?: ModelRef | null;
  favoriteModels?: string[];
  telemetryOptIn?: boolean;
  hasAnyModel?: boolean;
  hasAnyOrg?: boolean;
  needsSetup?: boolean;
  serverFingerprint?: string | null;
  language?: "en" | "zh" | null;
}

export interface AuthConfig {
  inviteRequired: boolean;
  turnstileSiteKey: string | null;
  oauthProviders: string[];
  publicBaseUrl: string;
}

export interface AccountPasswordStatus {
  hasPassword: boolean;
  providers: string[];
  minPasswordLength: number;
  maxPasswordLength: number;
}

export type UpdateAccountPasswordInput =
  | { newPassword: string }
  | { currentPassword: string; newPassword: string; revokeOtherSessions?: boolean };

export interface UpdateAccountPasswordResult {
  ok: true;
  action: "set" | "changed";
  hasPassword: true;
}

export interface Conversation {
  id: string;
  parentConversationId?: string | null;
  status?: string | null;
  kind?: string;
  title?: string | null;
  preview?: string | null;
  orgId?: string | null;
  channelType?: string | null;
  channelName?: string | null;
  isGroup?: boolean;
  groupPolicy?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
  unreadCount?: number;
}

export interface ConversationsResponse {
  main: Conversation | null;
  sideQuests?: Conversation[];
  subagents?: SubagentThread[];
  automations?: Conversation[];
  channelMirrors?: Conversation[];
  unreadAutomations?: number;
}

export type AskQuestionStatus = "answered" | "dismissed" | "expired" | "cancelled";

export interface PendingQuestion {
  questionId: string;
  conversationId: string;
  toolCallId: string;
  questions: AskQuestionPrompt[];
  requiredUserId: string;
  expiresAt: string;
}

export interface AskQuestionRequestedEvent extends PendingQuestion {
  seq: number;
  runId: string;
  type: "ask_question_requested";
}

export interface AskQuestionResolvedEvent {
  seq: number;
  runId: string;
  type: "ask_question_resolved";
  questionId: string;
  conversationId: string;
  status: AskQuestionStatus;
  answers?: AskQuestionAnswers;
  reason?: string | null;
  resolvedByUserId: string | null;
}

export interface AskQuestionSummary {
  questionId?: string;
  status: AskQuestionStatus | "unavailable";
  questions: AskQuestionPrompt[];
  answers?: AskQuestionAnswers;
  reason?: string | null;
  message?: string | null;
}

export interface ToolCallRecord {
  toolCallId: string;
  approvalId?: string;
  toolName: string;
  targetDevice?: string | null;
  args?: unknown;
  ok?: boolean | null;
  durationMs?: number | null;
  summary?: string | null;
  status?: "running" | "ok" | "error" | "pending_approval" | "interrupted";
  images?: ToolResultImage[];
  todos?: TodoItem[];
  askQuestion?: AskQuestionSummary;
}

export interface MessageError {
  code?: string;
  message?: string;
}

export interface ChatAttachment {
  kind: "image" | "file";
  url: string;
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  storageKey?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "system_divider" | string;
  content?: string | null;
  text?: string | null;
  createdAt?: string | null;
  authorName?: string | null;
  userId?: string | null;
  thinking?: string | null;
  reasoning?: string | null;
  toolCalls?: ToolCallRecord[];
  attachments?: ChatAttachment[];
  error?: MessageError | string | null;
  runId?: string | null;
  status?: string | null;
  model?: string | null;
  source?: "voice";
  voiceCallId?: string | null;
  isCompactedSummary?: boolean;
}

export interface PendingApproval {
  id: string;
  toolCallId?: string;
  toolName?: string;
  targetDevice?: string | null;
  argsSummary?: Record<string, unknown>;
  argumentsJson?: Record<string, unknown>;
  status?: string;
  requiredApproverUserId?: string;
  expiresAt?: string | null;
  createdAt?: string | null;
  requiresSecret?: boolean;
  secretFields?: string[];
  secretKeys?: string[];
  secretPrompt?: string | null;
}

export interface MessagesResponse {
  messages: ChatMessage[];
  pendingApprovals?: PendingApproval[];
  pendingQuestions?: PendingQuestion[];
  activeRunId?: string | null;
  lastUsedModel?: ModelRef | null;
  permissionMode?: PermissionMode;
  kind?: string;
  conversation?: Conversation;
}

export type Attachment = SendMessageInput["attachments"][number];

export interface PendingMessageItem {
  id: string;
  content: string;
  attachments: Attachment[];
  steer: boolean;
  createdAt: string;
}

export interface ProviderCredentialEndpoint {
  modelId: string;
  supportsVision: boolean;
  contextWindow: number | null;
  reasoningLevels: ConcreteReasoningTier[] | null;
  inputCostPerMillion?: number | null;
  outputCostPerMillion?: number | null;
  cacheReadCostPerMillion?: number | null;
  cacheWriteCostPerMillion?: number | null;
  customPricingUpdatedAt?: string | null;
  dailyTokenLimit?: number;
  dailyTokensUsed?: number;
}

export interface ProviderCredential {
  id: string;
  label: string;
  orgId?: string | null;
  orgName?: string | null;
  provider: ProviderKind;
  baseUrl?: string | null;
  capability: ModelCapability;
  modelIds?: string[];
  supportsVision?: boolean;
  endpoints?: ProviderCredentialEndpoint[];
  apiKeyMasked?: string | null;
  isShared?: boolean;
  shareRole?: string;
  isGlobal?: boolean;
  isSystemFree?: boolean;
  createdAt?: string | null;
}

export interface OrgCredentials {
  orgId: string;
  orgName: string;
  credentials: ProviderCredential[];
}

export interface CredentialsResponse {
  personal: ProviderCredential[];
  orgs: OrgCredentials[];
  global?: ProviderCredential[];
}

export interface CatalogEntry {
  provider?: string;
  litellmProvider?: string;
  modelId: string;
  name?: string;
  displayName?: string;
  contextWindow?: number;
  capabilities?: string[];
  supportsReasoning?: boolean;
  reasoningLevels?: ReasoningTier[];
  defaultReasoningEffort?: string | null;
}

export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  models?: DiscoveredModel[];
}

export interface PricingOverride {
  id: string;
  modelId: string;
  provider?: string | null;
  inputCostPerMillion?: number | null;
  outputCostPerMillion?: number | null;
  cacheReadCostPerMillion?: number | null;
  cacheWriteCostPerMillion?: number | null;
  contextWindow?: number | null;
  updatedByUserId?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SavedApproval {
  id: string;
  userId?: string;
  toolPattern: string;
  commandPattern?: string | null;
  targetDevice?: string | null;
  createdAt?: string | null;
}

export interface Device {
  id: string;
  name: string;
  platform?: string | null;
  online?: boolean;
  status?: string | null;
  capabilities?: string[];
  sharedShares?: unknown;
  ownerUserId?: string | null;
  ownerName?: string | null;
  isShared?: boolean;
  lastSeenAt?: string | null;
  createdAt?: string | null;
  revokedAt?: string | null;
  appVersion?: string | null;
}

export interface DevicesResponse {
  devices: Device[];
  serverUrl?: string | null;
  serverFingerprint?: string | null;
}

export interface PairingCodeResponse {
  code: string;
  expiresAt: string;
  command?: string;
}

export interface Workspace {
  id: string;
  name: string;
  mountPath?: string | null;
  folder?: import("@helloovo/shared").FolderMount;
  ownerUserId?: string | null;
  ownerName?: string | null;
  role?: string | null;
  readOnly?: boolean;
  isDefault?: boolean;
  shareable?: boolean;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface FileEntry {
  systemEntry?: "directory" | "settings";
  name: string;
  folderId?: string;
  etag?: string;
  path: string;
  type: "file" | "folder" | string;
  size?: number | null;
  updatedAt?: string | null;
  mimeType?: string | null;
}

export interface FileContentResponse {
  content: string;
  etag?: string;
  mimeType?: string | null;
  binary?: boolean;
  truncated?: boolean;
  size?: number | null;
}

export interface CronTask {
  id: string;
  name?: string | null;
  cronExpression?: string | null;
  timezone?: string | null;
  schedule?: string | null;
  cron?: string | null;
  expression?: string | null;
  prompt?: string | null;
  enabled?: boolean;
  permissionMode?: PermissionMode | null;
  nextRunAt?: string | null;
  nextDueAt?: string | null;
  cancelOnTaskId?: string | null;
  model?: ModelRef | null;
  modelJson?: ModelRef | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface WebhookTask {
  id: string;
  name?: string | null;
  enabled?: boolean;
  url?: string | null;
  token?: string | null;
  tokenPrefix?: string | null;
  prompt?: string | null;
  model?: ModelRef | null;
  permissionMode?: PermissionMode | null;
  lastRunAt?: string | null;
  lastTriggeredAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export type AutomationRun = AutomationRunSummary;

export interface AutomationsResponse {
  heartbeat?: HeartbeatConfig | null;
  dream?: DreamConfig | null;
  crons?: CronTask[];
  webhooks?: WebhookTask[];
  runs?: AutomationRun[];
}

export interface McpServer {
  id: string;
  name: string;
  url: string;
  transport: string;
  authType?: string | null;
  oauthConnected?: boolean;
  hasClientId?: boolean;
  isShared?: boolean;
  shareRole?: string;
  orgId?: string | null;
  createdAt?: string | null;
}

export interface Skill extends Pick<SkillSummary, "etag" | "builtinStatus" | "supportingFiles" | "supportingFileCount"> {
  id?: string;
  name: string;
  description?: string | null;
  category?: string | null;
  path?: string | null;
  source?: "builtin" | "user" | "agent" | string | null;
  content?: string | null;
  enabled?: boolean;
}

export interface SkillDetailResponse extends Skill {
  body?: string;
  path?: string;
  etag?: string;
  frontmatterError?: string;
}

export interface OrgMember {
  id?: string;
  userId?: string;
  name?: string | null;
  email?: string | null;
  role?: string | null;
  image?: string | null;
  groups?: string[];
}

export interface OrgGroup {
  id: string;
  name: string;
  memberCount?: number;
  members?: string[];
}

export interface OrgChannel {
  id: string;
  platform?: string | null;
  name?: string | null;
  groupName?: string | null;
  groupPolicy?: string | null;
  conversationId?: string | null;
  enabled?: boolean;
}

export interface ChannelConnectionInfo {
  id: string;
  userId?: string | null;
  orgId?: string | null;
  channelType: "discord" | "telegram" | "slack" | "wecom" | "wechat_ilink" | string;
  name: string;
  status: string;
  config?: Record<string, unknown>;
  hasCredentials?: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface ChannelBindingInfo {
  id: string;
  conversationId: string;
  conversationTitle?: string | null;
  channelConnectionId: string;
  channelType: string;
  platformConversationId: string;
  orgId?: string | null;
  groupPolicy: "mention_only" | string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface OrgChannelsResponse {
  channels: ChannelConnectionInfo[];
  bindings: ChannelBindingInfo[];
}

export interface ChannelIdentityInfo {
  id: string;
  channelConnectionId: string;
  channelType?: string | null;
  connectionName?: string | null;
  platformUserId: string;
  displayName?: string | null;
  userId?: string | null;
  linked?: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface PersonalChannelsResponse {
  connections: ChannelConnectionInfo[];
  identities: ChannelIdentityInfo[];
}

export interface WeChatQrStartResponse {
  sessionId: string;
  qrcodeDataUri: string;
  qrcodeUrl: string;
  expiresAt: string;
}

export interface WeChatQrPollResponse {
  status: "wait" | "scaned" | "confirmed" | "expired" | string;
  connectionId?: string | null;
  connection?: (ChannelConnectionInfo & { config?: Record<string, unknown> }) | null;
}

export interface ChannelBindInfo {
  valid: boolean;
  channelConnectionId: string;
  channelType: string;
  connectionName: string;
  orgId?: string | null;
  orgName?: string | null;
  platformUserId: string;
  displayName?: string | null;
  expiresAt: string;
}

export interface ResourceShareEntry {
  id?: string;
  targetType: ShareTargetType;
  targetId: string;
  role: ResourceRole;
  targetLabel?: string;
  createdAt?: string;
}

export interface ShareTargetsResponse {
  orgs: Array<{ id: string; name: string }>;
  groups: Array<{ id: string; orgId: string; orgName: string; name: string }>;
  users: Array<{ id: string; label: string; email: string }>;
}

export interface OrgGroupMember {
  userId: string;
  name?: string | null;
  email: string;
}

export interface Organization {
  id: string;
  name: string;
  slug?: string | null;
  role?: string | null;
  memberCount?: number;
  createdAt?: string | null;
  inviteCode?: string | null;
  members?: OrgMember[];
  groups?: OrgGroup[];
  channels?: OrgChannel[];
}

export interface UsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  requests?: number;
  runs?: number;
}

export interface UsageByModel {
  model?: string;
  modelId?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  requests?: number;
}

export interface UsageByUser {
  userId?: string;
  user?: string;
  name?: string;
  email?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  requests?: number;
}

export interface UsageBySource {
  sourceKey: string;
  sourceType: "byok" | "org";
  orgId?: string | null;
  orgName?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  requests?: number;
}

export interface UsageResponse {
  bucket?: UsageBucket;
  totals?: UsageTotals;
  dailyHeatmap?: UsageDay[];
  series?: UsageSeriesPoint[];
  byModel?: UsageByModel[];
  bySource?: UsageBySource[];
  byUser?: UsageByUser[];
}

export interface MemoryVersion {
  id?: string;
  docKey: "MEMORY.md";
  version: number;
  createdAt?: string | null;
  preview?: string | null;
  content?: string | null;
  createdBy?: string | null;
}

export interface MemoryResponse {
  soul: { content: string; version: number };
  memory: { content: string; version: number };
  versions?: MemoryVersion[];
}

export interface BackgroundTask {
  id: string;
  conversationId: string;
  kind: string;
  role?: string | null;
  label: string;
  modelId?: string | null;
  provider?: string | null;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted" | string;
  resultSummary?: string | null;
  errorMessage?: string | null;
  steps?: number;
  toolCallCount?: number;
  startedAt: string;
  finishedAt?: string | null;
}

export interface VoiceModelOption {
  credentialId: string;
  label: string;
  provider: "openai" | "google";
  protocol: VoiceProtocol;
  modelId: string;
  scope: "personal" | "org" | "shared";
  orgId: string | null;
  orgName: string | null;
  defaultVoice: string | null;
  voices: string[];
}

export interface VoiceCallRecord {
  id: string;
  conversationId: string;
  provider: "openai" | "google" | string;
  modelId: string;
  protocol: VoiceProtocol;
  voice: string | null;
  permissionMode: PermissionMode;
  status: VoiceCallStatus;
  startedAt: string;
  endedAt?: string | null;
  durationSeconds?: number | null;
}

export interface VoiceSessionBootstrap {
  protocol: VoiceProtocol;
  provider: "openai" | "google";
  modelId: string;
  voice: string | null;
  ephemeralToken: string;
  expiresAt: string | null;
  endpointUrl: string;
}

export interface VoiceToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface StartVoiceCallInput {
  conversationId: string;
  credentialId: string;
  modelId: string;
  voice?: string;
  permissionMode: PermissionMode;
}

export interface StartVoiceCallResponse {
  call: VoiceCallRecord;
  session: VoiceSessionBootstrap;
  instructions: string;
  tools: VoiceToolSpec[];
}

export interface VoiceTaskNotice {
  taskId: string;
  role: string;
  status: string;
  summary: string;
  needsApproval: boolean;
}

export interface VoiceActiveTask {
  id: string;
  role: string;
  label: string;
  modelId: string | null;
  status: string;
  startedAt: string;
}
