import type { PermissionMode, VoiceCallStatus } from "@helloovo/shared";
import type {
  IssueVoiceSessionInput,
  VoiceProtocol,
  VoiceSessionBootstrap,
} from "./adapters.js";

export type {
  IssueVoiceSessionInput,
  VoiceProtocol,
  VoiceSessionBootstrap,
};

export interface VoiceToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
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
  provider: string;
  modelId: string;
  protocol: string;
  voice: string | null;
  permissionMode: PermissionMode;
  status: VoiceCallStatus;
  startedAt: string;
  endedAt: string | null;
  durationSeconds: number | null;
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
  role: string | null;
  label: string;
  modelId: string | null;
  status: string;
  startedAt: string;
}

export interface VoiceToolCallResult {
  ok: boolean;
  result: unknown;
  endCall?: boolean;
}
