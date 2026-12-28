import type {
  VoiceActiveTask,
  VoiceCallRecord,
  VoiceSessionBootstrap,
  VoiceTaskNotice,
  VoiceToolSpec,
} from "../types";

export type VoiceCallStatus =
  | "idle"
  | "connecting"
  | "active"
  | "ending"
  | "error";

export interface VoiceToolCallPayload {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface VoiceToolCallResult {
  ok: boolean;
  result: unknown;
  endCall?: boolean;
}

export interface VoiceTransportCallbacks {
  onUserTranscriptDelta?: (text: string) => void;
  onUserTranscriptDone: (text: string) => void;
  onAssistantTranscriptDelta: (delta: string) => void;
  onAssistantTranscriptDone: (text: string) => void;
  onToolCall: (call: VoiceToolCallPayload) => Promise<VoiceToolCallResult>;
  onError: (message: string) => void;
  onClosed?: () => void;
}

export interface VoiceTransportConnectParams {
  session: VoiceSessionBootstrap;
  instructions: string;
  tools: VoiceToolSpec[];
  callbacks: VoiceTransportCallbacks;
}

export interface VoiceTransport {
  injectNotice(text: string): void;
  setMuted(muted: boolean): void;
  close(): void;
}

export interface VoiceTaskEntry {
  id: string;
  role: string;
  label: string;
  modelId: string | null;
  status: string;
  startedAt: string | null;
  summary?: string | null;
  needsApproval?: boolean;
}

export interface StartVoiceParams {
  credentialId: string;
  modelId: string;
  voice?: string;
  permissionMode: VoiceCallRecord["permissionMode"];
}

export interface UseVoiceCallOptions {
  conversationId: string | null | undefined;
  onMessagesUpdated?: () => void;
}

export interface UseVoiceCallState {
  status: VoiceCallStatus;
  error: string | null;
  activeCall: VoiceCallRecord | null;
  muted: boolean;
  userCaption: string;
  assistantCaption: string;
  tasks: VoiceTaskEntry[];
  durationSeconds: number;
  start: (params: StartVoiceParams) => Promise<void>;
  stop: () => Promise<void>;
  toggleMute: () => void;
}

export function formatVoiceBackgroundNoticePrompt(combined: string): string {
  return `[Background task update] ${combined}\nPlease briefly tell the user in 1-2 short spoken sentences.`;
}

export type { VoiceActiveTask, VoiceTaskNotice };
