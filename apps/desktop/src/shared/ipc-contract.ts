/**
 * IPC contract between the Electron main process and the sandboxed renderer.
 * Minimal surface, typed on both sides — the renderer NEVER sees Node APIs
 * (contextIsolation: true, nodeIntegration: false, sandbox: true).
 */

import { z } from "zod";

export const IPC_CHANNELS = {
  appGetInfo: "ovo:app:get-info",
  appGetLaunchAtLogin: "ovo:app:get-launch-at-login",
  appSetLaunchAtLogin: "ovo:app:set-launch-at-login",
  appStartBrowserSignIn: "ovo:app:start-browser-signin",
  pairingShowServerAddress: "ovo:pairing:show-server-address",
  deviceGetState: "ovo:device:get-state",
  devicePair: "ovo:device:pair",
  deviceUnpair: "ovo:device:unpair",
  deviceGetServerInfo: "ovo:device:get-server-info",
  deviceProbeServer: "ovo:device:probe-server",
  deviceSetServerUrl: "ovo:device:set-server-url",
  deviceAutoPair: "ovo:device:auto-pair",
  deviceStatusChanged: "ovo:device:status-changed",
  cobrowserGetState: "ovo:cobrowser:get-state",
  cobrowserToggle: "ovo:cobrowser:toggle",
  cobrowserTakeover: "ovo:cobrowser:takeover",
  cobrowserHandBack: "ovo:cobrowser:hand-back",
  cobrowserPause: "ovo:cobrowser:pause",
  cobrowserStop: "ovo:cobrowser:stop",
  cobrowserSetVisible: "ovo:cobrowser:set-visible",
  cobrowserSetWidth: "ovo:cobrowser:set-width",
  cobrowserSetBounds: "ovo:cobrowser:set-bounds",
  cobrowserNavigate: "ovo:cobrowser:navigate",
  cobrowserGoBack: "ovo:cobrowser:go-back",
  cobrowserGoForward: "ovo:cobrowser:go-forward",
  cobrowserReload: "ovo:cobrowser:reload",
  cobrowserTabOpen: "ovo:cobrowser:tab-open",
  cobrowserTabActivate: "ovo:cobrowser:tab-activate",
  cobrowserTabClose: "ovo:cobrowser:tab-close",
  cobrowserOpenExternal: "ovo:cobrowser:open-external",
  cobrowserSendContext: "ovo:cobrowser:send-context",
  cobrowserInspectStart: "ovo:cobrowser:inspect-start",
  cobrowserInspectCancel: "ovo:cobrowser:inspect-cancel",
  cobrowserInspectClear: "ovo:cobrowser:inspect-clear",
  cobrowserStatusChanged: "ovo:cobrowser:status-changed",
  cobrowserContextToChat: "ovo:cobrowser:context-to-chat",
  cobrowserElementPicked: "ovo:cobrowser:element-picked",
  mcpList: "ovo:mcp:list",
  mcpReload: "ovo:mcp:reload",
  mcpAuth: "ovo:mcp:auth",
  deskdiveGetStatus: "ovo:deskdive:get-status",
  deskdiveInstall: "ovo:deskdive:install",
  deskdiveSetEnabled: "ovo:deskdive:set-enabled",
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

// -- validation schemas (main process validates every IPC payload) -----------

export const ServerUrlPayloadSchema = z.object({
  serverUrl: z.string().trim().min(1).max(2048),
});
export type ServerUrlPayload = z.infer<typeof ServerUrlPayloadSchema>;

export const DevicePairPayloadSchema = z.object({
  code: z.string().trim().min(4).max(64),
  serverUrl: z.string().trim().min(1).max(2048).optional(),
  deviceName: z.string().trim().min(1).max(80).optional(),
});
export type DevicePairPayload = z.infer<typeof DevicePairPayloadSchema>;

export const DeviceAutoPairPayloadSchema = z.object({
  serverUrl: z.string().trim().min(1).max(2048),
  pairingCode: z.string().trim().min(4).max(64),
  token: z.string().max(4096).optional().default(""),
  deviceName: z.string().trim().min(1).max(80).optional(),
});
export type DeviceAutoPairPayload = z.input<typeof DeviceAutoPairPayloadSchema>;

export const LaunchAtLoginPayloadSchema = z.object({ enabled: z.boolean() });
export type LaunchAtLoginState = { enabled: boolean };

export const CoBrowserSetVisiblePayloadSchema = z.object({ visible: z.boolean() });
export type CoBrowserSetVisiblePayload = z.infer<typeof CoBrowserSetVisiblePayloadSchema>;

export const CoBrowserSetWidthPayloadSchema = z.object({
  widthPercent: z.number().finite().min(15).max(80),
});
export type CoBrowserSetWidthPayload = z.infer<typeof CoBrowserSetWidthPayloadSchema>;

export const CoBrowserBoundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
});
export type CoBrowserBounds = z.infer<typeof CoBrowserBoundsSchema>;

export const CoBrowserSetBoundsPayloadSchema = z.object({
  bounds: CoBrowserBoundsSchema.nullable(),
});
export type CoBrowserSetBoundsPayload = z.infer<typeof CoBrowserSetBoundsPayloadSchema>;

export const CoBrowserNavigatePayloadSchema = z.object({
  url: z.string().trim().min(1).max(4096),
});
export type CoBrowserNavigatePayload = z.infer<typeof CoBrowserNavigatePayloadSchema>;

export const CoBrowserTabOpenPayloadSchema = z.object({
  url: z.string().max(4096).optional(),
});
export type CoBrowserTabOpenPayload = z.infer<typeof CoBrowserTabOpenPayloadSchema>;

export const CoBrowserTabIdPayloadSchema = z.object({
  tabId: z.string().trim().min(1).max(100),
});
export type CoBrowserTabIdPayload = z.infer<typeof CoBrowserTabIdPayloadSchema>;

export const CoBrowserSendContextPayloadSchema = z.object({
  kind: z.enum(["page", "selection"]).default("page"),
  selectedText: z.string().max(100_000).default(""),
});
export type CoBrowserSendContextPayload = z.infer<typeof CoBrowserSendContextPayloadSchema>;

export const McpAuthPayloadSchema = z.object({ name: z.string().trim().min(1).max(120) });
export type McpAuthPayload = z.infer<typeof McpAuthPayloadSchema>;

export const DeskDiveSetEnabledPayloadSchema = z.object({ enabled: z.boolean() });
export type DeskDiveSetEnabledPayload = z.infer<typeof DeskDiveSetEnabledPayloadSchema>;

// -- shared state shapes -----------------------------------------------------

export type DeviceConnectionStatus =
  | "idle"
  | "connecting"
  | "pairing"
  | "online"
  | "reconnecting"
  | "needs_pairing"
  | "error";

export interface SecurityAlert {
  code: string;
  message: string;
  serverUrl: string;
  host: string;
  pinnedFingerprint: string | null;
  presentedFingerprint: string | null;
  occurredAt: string;
}

export interface AppState {
  version: string;
  platform: string;
  webDist: string;
  defaultServerUrl: string;
}

export interface DeviceState {
  status: DeviceConnectionStatus;
  deviceName: string | null;
  deviceId: string | null;
  serverUrl: string | null;
  paired: boolean;
  serverFingerprint: string | null;
  lastError: string | null;
  securityAlert: SecurityAlert | null;
}

export interface DeviceStatusEvent {
  status: DeviceConnectionStatus;
  detail?: string;
  deviceName?: string | null;
  securityAlert?: SecurityAlert | null;
}

export interface DeviceServerInfo {
  serverUrl: string;
  defaultServerUrl: string;
  pinnedFingerprint: string | null;
  status: DeviceConnectionStatus;
  paired: boolean;
  deviceName: string | null;
  deviceId: string | null;
  lastError: string | null;
  securityAlert: SecurityAlert | null;
}

export interface DeviceProbeServerResult {
  ok: boolean;
  normalizedUrl: string;
  host: string;
  fingerprint?: string | null;
  identitySupported?: boolean;
  error?: string | null;
}

export type CoBrowserTakeoverState = "cooperative" | "human_takeover";

export interface CoBrowserTabInfo {
  id: string;
  url: string;
  title: string;
  active: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface CoBrowserContextPayload {
  kind: "page" | "selection" | "element";
  url: string;
  title: string;
  text: string;
  eref?: string;
  selector?: string;
  comment?: string;
  textSnippet?: string;
}

export interface CoBrowserPickedElement {
  tabId: string;
  eref: string;
  backendNodeId: number;
  selector: string;
  tagName: string;
  label: string;
  role?: string | null;
  name?: string | null;
  textSnippet?: string | null;
  url: string;
  title: string;
  rect?: { x: number; y: number; width: number; height: number } | null;
}

export interface CoBrowserState {
  visible: boolean;
  widthPercent: number;
  takeover: CoBrowserTakeoverState;
  takeoverReason?: string | null;
  takeoverDetail?: string | null;
  agentLabel?: string | null;
  tabs: CoBrowserTabInfo[];
  activeTabId?: string | null;
  inspectActive?: boolean;
}

export interface CoBrowserStatusEvent extends CoBrowserState {}

export interface LocalMcpToolSummary {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LocalMcpServerSummary {
  name: string;
  transport: "stdio" | "http" | "sse";
  status: "connected" | "error" | "auth_required" | "disabled";
  error?: string;
  authUrl?: string;
  toolCount: number;
  tools: LocalMcpToolSummary[];
}

export interface LocalMcpListResult {
  configPath: string;
  warnings: string[];
  servers: LocalMcpServerSummary[];
}

export interface LocalMcpAuthResult {
  ok: boolean;
  status: string;
  tools?: string[];
  authUrl?: string;
  error?: string;
}

export interface DeskDiveStatus {
  supported: boolean;
  installed: boolean;
  enabled: boolean;
  version: string;
  binaryPath: string | null;
  doctor: Record<string, unknown> | null;
  error?: string;
}
