/**
 * Electron preload — the MINIMAL secure bridge. contextIsolation: true +
 * nodeIntegration: false + sandbox: true: the renderer and the Co-Browser
 * toolbar only ever see this whitelisted API; no Node globals leak across.
 */

import { contextBridge, ipcRenderer } from "electron";
import { syncHostPanel } from "./host-panel";

import {
  CoBrowserNavigatePayloadSchema,
  CoBrowserSendContextPayloadSchema,
  CoBrowserSetBoundsPayloadSchema,
  CoBrowserSetVisiblePayloadSchema,
  CoBrowserSetWidthPayloadSchema,
  CoBrowserTabIdPayloadSchema,
  CoBrowserTabOpenPayloadSchema,
  DeviceAutoPairPayloadSchema,
  DevicePairPayloadSchema,
  IPC_CHANNELS,
  LaunchAtLoginPayloadSchema,
  McpAuthPayloadSchema,
  ServerUrlPayloadSchema,
  ThemePayloadSchema,
  type AppState,
  type CoBrowserBounds,
  type CoBrowserContextPayload,
  type CoBrowserPickedElement,
  type CoBrowserState,
  type CoBrowserStatusEvent,
  type DeviceAutoPairPayload,
  type DeviceConnectionStatus,
  type DeviceProbeServerResult,
  type DeviceServerInfo,
  type DeviceState,
  type DeviceStatusEvent,
  type LaunchAtLoginState,
  type LocalMcpAuthResult,
  type LocalMcpListResult,
} from "../shared/ipc-contract";

const api = {
  getAppInfo: (): Promise<AppState> => ipcRenderer.invoke(IPC_CHANNELS.appGetInfo),

  getLaunchAtLogin: (): Promise<LaunchAtLoginState> =>
    ipcRenderer.invoke(IPC_CHANNELS.appGetLaunchAtLogin),

  setLaunchAtLogin: (enabled: boolean): Promise<LaunchAtLoginState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.appSetLaunchAtLogin,
      LaunchAtLoginPayloadSchema.parse({ enabled }),
    ),

  setTheme: (theme: "dark" | "light"): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.appSetTheme, ThemePayloadSchema.parse({ theme })),

  startBrowserSignIn: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.appStartBrowserSignIn),

  showServerAddressDialog: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.pairingShowServerAddress),

  getDeviceState: (): Promise<DeviceState | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.deviceGetState),

  pairDevice: (code: string, serverUrl?: string, deviceName?: string) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.devicePair,
      DevicePairPayloadSchema.parse({ code, serverUrl, deviceName }),
    ) as Promise<{ ok: boolean; error?: string }>,

  unpairDevice: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.deviceUnpair),

  deviceGetServerInfo: (): Promise<DeviceServerInfo> =>
    ipcRenderer.invoke(IPC_CHANNELS.deviceGetServerInfo),

  deviceProbeServer: (serverUrl: string): Promise<DeviceProbeServerResult> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.deviceProbeServer,
      ServerUrlPayloadSchema.parse({ serverUrl }),
    ),

  deviceSetServerUrl: (serverUrl: string): Promise<DeviceServerInfo> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.deviceSetServerUrl,
      ServerUrlPayloadSchema.parse({ serverUrl }),
    ),

  deviceAutoPair: (payload: DeviceAutoPairPayload): Promise<DeviceState | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.deviceAutoPair, DeviceAutoPairPayloadSchema.parse(payload)),

  onDeviceStatus: (callback: (event: DeviceStatusEvent) => void): (() => void) => {
    const listener = (_event: unknown, payload: DeviceStatusEvent) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.deviceStatusChanged, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.deviceStatusChanged, listener);
    };
  },

  // -- Co-Browser ----------------------------------------------------------------

  cobrowserState: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserGetState),

  cobrowserToggle: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserToggle),

  cobrowserTakeover: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserTakeover),

  cobrowserHandBack: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserHandBack),

  cobrowserPause: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserPause),

  cobrowserStop: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserStop),

  cobrowserSetVisible: (visible: boolean): Promise<CoBrowserState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserSetVisible,
      CoBrowserSetVisiblePayloadSchema.parse({ visible }),
    ),

  cobrowserSetWidth: (widthPercent: number): Promise<CoBrowserState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserSetWidth,
      CoBrowserSetWidthPayloadSchema.parse({ widthPercent }),
    ),

  cobrowserSetBounds: (bounds: CoBrowserBounds | null): Promise<CoBrowserState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserSetBounds,
      CoBrowserSetBoundsPayloadSchema.parse({ bounds }),
    ),

  cobrowserNavigate: (url: string): Promise<CoBrowserState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserNavigate,
      CoBrowserNavigatePayloadSchema.parse({ url }),
    ),

  cobrowserGoBack: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserGoBack),

  cobrowserGoForward: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserGoForward),

  cobrowserReload: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserReload),

  cobrowserTabOpen: (url = ""): Promise<CoBrowserState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserTabOpen,
      CoBrowserTabOpenPayloadSchema.parse({ url }),
    ),

  cobrowserTabActivate: (tabId: string): Promise<CoBrowserState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserTabActivate,
      CoBrowserTabIdPayloadSchema.parse({ tabId }),
    ),

  cobrowserTabClose: (tabId: string): Promise<CoBrowserState> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserTabClose,
      CoBrowserTabIdPayloadSchema.parse({ tabId }),
    ),

  cobrowserOpenExternal: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserOpenExternal),

  cobrowserSendContext: (kind: "page" | "selection" = "page", selectedText = ""): Promise<boolean> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.cobrowserSendContext,
      CoBrowserSendContextPayloadSchema.parse({ kind, selectedText }),
    ),

  onCoBrowserStatus: (callback: (event: CoBrowserStatusEvent) => void): (() => void) => {
    const listener = (_event: unknown, payload: CoBrowserStatusEvent) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.cobrowserStatusChanged, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.cobrowserStatusChanged, listener);
    };
  },

  onCoBrowserContext: (callback: (payload: CoBrowserContextPayload) => void): (() => void) => {
    const listener = (_event: unknown, payload: CoBrowserContextPayload) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.cobrowserContextToChat, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.cobrowserContextToChat, listener);
    };
  },

  cobrowserInspectStart: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserInspectStart),

  cobrowserInspectCancel: (): Promise<CoBrowserState> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserInspectCancel),

  cobrowserInspectClear: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.cobrowserInspectClear),

  onCoBrowserElementPicked: (callback: (element: CoBrowserPickedElement) => void): (() => void) => {
    const listener = (_event: unknown, payload: CoBrowserPickedElement) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.cobrowserElementPicked, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.cobrowserElementPicked, listener);
    };
  },

  // -- Local MCP ------------------------------------------------------------------

  mcp: {
    list: (): Promise<LocalMcpListResult> => ipcRenderer.invoke(IPC_CHANNELS.mcpList),
    reload: (): Promise<LocalMcpListResult> => ipcRenderer.invoke(IPC_CHANNELS.mcpReload),
    auth: (name: string): Promise<LocalMcpAuthResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.mcpAuth, McpAuthPayloadSchema.parse({ name })),
  },
};

export type DesktopApi = typeof api;
export type { CoBrowserBounds, DeviceConnectionStatus };

contextBridge.exposeInMainWorld("ovoDesktop", api);

// The guest has no preload. The toolbar and offline dialogs are data URLs.
if (location.protocol === "https:" || location.protocol === "http:") {
  // A toolbar click can arrive during a host reload. Replay only the newest width,
  // including zero, as soon as the DOM exists, even if other resources are still loading.
  let pendingWidth: number | null | undefined;
  const flushLayout = () => {
    if (pendingWidth === undefined || !document.body) return;
    syncHostPanel(pendingWidth, api);
    pendingWidth = undefined;
  };
  if (!document.body) document.addEventListener("DOMContentLoaded", flushLayout, { once: true });
  ipcRenderer.on(IPC_CHANNELS.cobrowserLayout, (_event, width: number | null) => {
    pendingWidth = width;
    flushLayout();
  });
}
