/**
 * Electron main process — secure app lifecycle, live server shell, tray,
 * embedded @helloovo/daemon client, secure pairing (deep link + manual dialog
 * with full-hostname confirmation), TOFU re-verification alerts, isolated
 * Co-Browser (WebContentsView + CDP 1.3) and its MCP tools.
 *
 * Security baseline: contextIsolation: true, nodeIntegration: false,
 * sandbox: true; the renderer only sees the whitelisted preload API.
 */

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  type IpcMainInvokeEvent,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
} from "electron";
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";

import {
  DaemonClient,
  LocalMcpManager,
  defaultLocalMcpConfigPath,
  pairDevice,
  type DeviceConfig,
  type DaemonConfigAdapter,
  type DaemonSecurityErrorInfo,
} from "@helloovo/daemon";
import { buildSanitizedEnv } from "@helloovo/daemon/security";

import { CobrowserManager } from "./cobrowser/cobrowser";
import { createCobrowserToolDefinitions } from "./cobrowser/mcp-tools";
import {
  emptyConfigStore,
  getActiveProfile,
  getProfile,
  loadConfigStoreFromFile,
  normalizeServerOrigin,
  removeServerProfile,
  setActiveServer,
  upsertServerProfile,
  writeConfigStoreToFile,
  type ConfigStore,
  type DeviceProfile,
  type SafeStorageLike,
} from "./config-store";
import {
  DIALOG_APPROVE_URL,
  DIALOG_CONNECT_URL,
  DIALOG_RETRY_URL,
  DIALOG_SUBMIT_URL,
  buildServerAddressDialogDataUrl,
  buildOfflineConnectDataUrl,
  buildPairingConfirmDataUrl,
} from "./pairing";
import {
  buildSecurityAlertDataUrl,
  type SecurityAlertInput,
} from "./security";
import {
  PAIRING_CODE_RE,
  extractDeepLinksFromArgv,
  looksLikeLookalikeHost,
  parseAuthDeepLink,
  parseDeepLink,
  validateServerUrl,
} from "./server-url";
import {
  createPkceRequest,
  validatePendingPkceCallback,
  type PendingDesktopAuth,
} from "./desktop-auth";
import { isToggleCobrowserShortcut, statusToTrayDot, trayIconPath, trayIconSize, trayTooltip } from "./tray-status";
import {
  CoBrowserBoundsSchema,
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
  type CoBrowserState,
  type DeviceConnectionStatus,
  type DeviceProbeServerResult,
  type DeviceServerInfo,
  type DeviceState,
  type DeviceStatusEvent,
  type LocalMcpAuthResult,
  type LocalMcpListResult,
  type SecurityAlert,
} from "../shared/ipc-contract";

declare const __OVO_DESKTOP_DEFAULT_SERVER_URL__: string | undefined;

const ENV_SERVER_URL = process.env.OVO_DESKTOP_SERVER_URL?.trim() ?? "";
const BUILD_SERVER_URL =
  typeof __OVO_DESKTOP_DEFAULT_SERVER_URL__ === "string"
    ? __OVO_DESKTOP_DEFAULT_SERVER_URL__.trim()
    : "";
const DEFAULT_SERVER_URL = (() => {
  const candidate = ENV_SERVER_URL || BUILD_SERVER_URL || "https://app.helloovo.com";
  const validation = validateServerUrl(candidate);
  return validation.ok ? validation.normalizedUrl : "https://app.helloovo.com";
})();

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let cobrowser: CobrowserManager | null = null;
let daemon: DaemonClient | null = null;
let localMcpManager: LocalMcpManager | null = null;
let store: ConfigStore = emptyConfigStore();
let activeServerUrl = DEFAULT_SERVER_URL;
let deviceStatus: DeviceConnectionStatus = "idle";
let deviceLastError: string | null = null;
let securityAlert: SecurityAlert | null = null;
let pendingDeepLink: string | null = null;
let securityAlertDialogOpen = false;
let showingOfflineScreen = false;
let offlineFallbackPending = false;
let dragBounds: CoBrowserBounds | null = null;

function configFilePath(): string {
  return path.join(app.getPath("userData"), "helloovo-desktop-config.json");
}

function getSafeStorage(): SafeStorageLike | null {
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    return {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (value) => safeStorage.encryptString(value),
      decryptString: (buffer) => safeStorage.decryptString(buffer),
    };
  } catch {
    return null;
  }
}

async function loadStore(): Promise<void> {
  store = await loadConfigStoreFromFile(configFilePath(), getSafeStorage());
  const persistedActive = store.activeServerOrigin
    ? validateServerUrl(store.activeServerOrigin)
    : null;
  activeServerUrl =
    persistedActive && persistedActive.ok ? persistedActive.normalizedUrl : DEFAULT_SERVER_URL;
}

async function persistStore(): Promise<void> {
  await writeConfigStoreToFile(configFilePath(), store, getSafeStorage());
}

function profileToDaemonConfig(profile: DeviceProfile): DeviceConfig {
  return {
    serverUrl: profile.serverUrl,
    deviceId: profile.deviceId,
    deviceToken: profile.deviceToken,
    deviceName: profile.deviceName || hostname() || "helloovo-desktop",
    serverFingerprint: profile.serverFingerprint,
    workspaceRoots:
      profile.workspaceRoots && profile.workspaceRoots.length > 0
        ? profile.workspaceRoots
        : [homedir()],
    localMcpConfigPath: profile.localMcpConfigPath ?? defaultLocalMcpConfigPath(),
  };
}

function emptyProfile(serverUrl: string): DeviceProfile {
  return {
    serverUrl,
    deviceId: null,
    deviceToken: null,
    deviceName: hostname() || "helloovo-desktop",
    serverFingerprint: null,
  };
}

function createConfigAdapter(serverUrl: string): DaemonConfigAdapter {
  return {
    load: async () => {
      const profile = getProfile(store, serverUrl) ?? emptyProfile(serverUrl);
      return profileToDaemonConfig(profile);
    },
    save: async (config) => {
      const resolvedUrl = config.serverUrl ?? serverUrl;
      const existing = getProfile(store, resolvedUrl);
      const next: DeviceProfile = {
        serverUrl: resolvedUrl,
        deviceId: config.deviceId ?? existing?.deviceId ?? null,
        deviceToken: config.deviceToken ?? existing?.deviceToken ?? null,
        deviceName:
          config.deviceName || existing?.deviceName || hostname() || "helloovo-desktop",
        serverFingerprint:
          config.serverFingerprint ?? existing?.serverFingerprint ?? null,
        ...(config.workspaceRoots?.length ? { workspaceRoots: config.workspaceRoots } : {}),
        ...(config.localMcpConfigPath
          ? { localMcpConfigPath: config.localMcpConfigPath }
          : {}),
      };
      store = upsertServerProfile(store, next);
      await persistStore();
    },
  };
}

// ---------------------------------------------------------------------------
// Window / web shell / dialogs
// ---------------------------------------------------------------------------

function resolveWebDist(): string {
  const candidates = [
    process.env.OVO_DESKTOP_WEB_DIST ?? "",
    path.join(app.getAppPath(), "..", "web", "dist"),
    path.join(process.resourcesPath ?? "", "web-dist"),
    path.join(app.getAppPath(), "web-dist"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(path.join(candidate, "index.html"))) return candidate;
  }
  return candidates[1] ?? "";
}

function resolveAsset(filename: string): string {
  const candidates = [
    path.join(app.getAppPath(), "assets", filename),
    path.join(process.resourcesPath ?? "", "assets", filename),
    path.join(app.getAppPath(), "..", "..", "apps", "desktop", "assets", filename),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "";
}

function resolveTrayIcon(state: ReturnType<typeof statusToTrayDot>): string {
  return resolveAsset(trayIconPath(state)) || resolveAsset("ovo-logo.png");
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function openExternalSafely(rawUrl: string): void {
  if (!isSafeExternalUrl(rawUrl)) return;
  void shell.openExternal(rawUrl).catch(() => undefined);
}

function shellUrl(): string {
  const validation = validateServerUrl(activeServerUrl);
  return validation.ok ? validation.normalizedUrl : DEFAULT_SERVER_URL;
}

async function showOfflineConnectScreen(
  options: { serverUrl?: string; error?: string | null } = {},
): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (offlineFallbackPending) return;
  offlineFallbackPending = true;
  showingOfflineScreen = true;
  try {
    const dataUrl = buildOfflineConnectDataUrl({
      serverUrl: options.serverUrl ?? activeServerUrl,
      error: options.error ?? null,
    });
    await mainWindow.loadURL(dataUrl).catch(() => undefined);
  } finally {
    offlineFallbackPending = false;
  }
}

async function handleOfflineConnectSubmit(rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  const server = parsed.searchParams.get("server") ?? "";
  const validation = validateServerUrl(server);
  if (!validation.ok) {
    await showOfflineConnectScreen({ serverUrl: server, error: validation.error });
    return;
  }
  await setActiveServerUrl(validation.normalizedUrl);
}

async function loadShellInWindow(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const target = shellUrl();
  // Probe via Chromium's network stack (respects OS proxy/VPN/TLS) BEFORE
  // calling mainWindow.loadURL(target): Electron 36 on Linux can SIGSEGV when
  // an initial uncommitted load fails with ERR_CONNECTION_CLOSED and triggers
  // an immediate data: URL reload inside did-fail-load.
  const probe = await probeServer(target, 3500);
  if (!probe.ok) {
    await showOfflineConnectScreen({
      serverUrl: target,
      error: probe.error ?? `Unable to reach ${target}`,
    });
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  showingOfflineScreen = false;
  try {
    await mainWindow.loadURL(target);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setImmediate(() => {
      void showOfflineConnectScreen({ serverUrl: target, error: message });
    });
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleCobrowserFromShell(): void {
  const wasWindowAlive = Boolean(mainWindow && !mainWindow.isDestroyed());
  if (!cobrowser) {
    showMainWindow();
    return;
  }
  const nextVisible = !wasWindowAlive ? true : !cobrowser.isVisible();
  if (nextVisible || !wasWindowAlive) {
    showMainWindow();
  }
  cobrowser.setVisible(nextVisible);
  pushCoBrowserStatus();
}

function dialogParentWindow(): BrowserWindow | undefined {
  return mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
    ? mainWindow
    : undefined;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "helloovo",
    backgroundColor: "#0b0f12",
    icon: resolveAsset("ovo-logo.png") || undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (process.platform !== "darwin") mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) openExternalSafely(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (isToggleCobrowserShortcut(input)) {
      event.preventDefault();
      toggleCobrowserFromShell();
    }
  });
  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    if (showingOfflineScreen || validatedURL.startsWith("data:")) return;
    const failedUrl = validatedURL || shellUrl();
    const errorText = `${errorDescription || "Failed to load server"} (ERR ${errorCode})`;
    setImmediate(() => {
      void showOfflineConnectScreen({ serverUrl: failedUrl, error: errorText });
    });
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url.startsWith(DIALOG_CONNECT_URL)) {
      event.preventDefault();
      if (showingOfflineScreen) {
        void handleOfflineConnectSubmit(url);
      }
      return;
    }
    if (url === DIALOG_RETRY_URL) {
      event.preventDefault();
      if (showingOfflineScreen) {
        void loadShellInWindow();
      }
      return;
    }
    if (url.startsWith("data:")) {
      if (!showingOfflineScreen && !offlineFallbackPending) {
        event.preventDefault();
      }
      return;
    }
    try {
      const currentOrigin = new URL(shellUrl()).origin;
      const target = new URL(url);
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        event.preventDefault();
        return;
      }
      if (target.origin !== currentOrigin) {
        event.preventDefault();
        if (isSafeExternalUrl(url)) openExternalSafely(url);
      }
    } catch {
      event.preventDefault();
    }
  });

  void loadShellInWindow();

  mainWindow.on("closed", () => {
    mainWindow = null;
    dragBounds = null;
    cobrowser?.detach();
  });

  cobrowser?.attach(mainWindow);
}

let activeDialogWindow: BrowserWindow | null = null;
let manualPairingInFlight: Promise<{ ok: boolean; error?: string }> | null = null;

function openDialogWindow(
  dataUrl: string,
  options: { width: number; height: number },
): Promise<string | null> {
  return new Promise((resolve) => {
    const parent = dialogParentWindow();
    const win = new BrowserWindow({
      width: options.width,
      height: options.height,
      show: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: "#0e1113",
      ...(parent ? { parent, modal: true } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: false,
        spellcheck: false,
      },
    });
    activeDialogWindow = win;
    win.setMenuBarVisibility(false);
    let settled = false;
    const timer = setTimeout(() => finish(null), 5 * 60 * 1000);
    timer.unref?.();
    const finish = (result: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeDialogWindow === win) activeDialogWindow = null;
      if (!win.isDestroyed()) win.close();
      resolve(result);
    };
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      if (url.startsWith("https://helloovo-dialog.invalid/")) {
        event.preventDefault();
        finish(url);
        return;
      }
      if (!url.startsWith("data:")) event.preventDefault();
    });
    win.on("closed", () => finish(null));
    win.once("ready-to-show", () => {
      if (!settled) win.show();
    });
    void win.loadURL(dataUrl).catch(() => finish(null));
  });
}

function buildSecurityAlertInput(info: DaemonSecurityErrorInfo): SecurityAlertInput {
  const validation = validateServerUrl(info.serverUrl || activeServerUrl);
  const host = validation.ok ? validation.host : info.serverUrl;
  const pinned = validation.ok ? getProfile(store, validation.normalizedUrl)?.serverFingerprint ?? null : null;
  return {
    code: info.code,
    message: info.message,
    serverUrl: validation.ok ? validation.normalizedUrl : info.serverUrl,
    host,
    pinnedFingerprint: pinned,
    presentedFingerprint: info.presentedFingerprint ?? null,
  };
}

async function showSecurityAlertDialog(input: SecurityAlertInput): Promise<void> {
  if (securityAlertDialogOpen) return;
  securityAlertDialogOpen = true;
  try {
    await openDialogWindow(buildSecurityAlertDataUrl(input), { width: 600, height: 620 });
  } finally {
    securityAlertDialogOpen = false;
  }
}

function showMessageError(title: string, message: string): void {
  const options = {
    type: "error" as const,
    title,
    message: title,
    detail: message,
    buttons: ["OK"],
  };
  const parent = dialogParentWindow();
  const result = parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options);
  void result.catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Tray + status
// ---------------------------------------------------------------------------

function serverInfoOut(): DeviceServerInfo {
  const profile = getProfile(store, activeServerUrl);
  return {
    serverUrl: activeServerUrl,
    defaultServerUrl: DEFAULT_SERVER_URL,
    pinnedFingerprint: profile?.serverFingerprint ?? null,
    status: deviceStatus,
    paired: Boolean(profile?.deviceToken),
    deviceName: profile?.deviceName ?? null,
    deviceId: profile?.deviceId ?? null,
    lastError: deviceLastError,
    securityAlert,
  };
}

function deviceStateOut(): DeviceState {
  const info = serverInfoOut();
  return {
    status: info.status,
    deviceName: info.deviceName,
    deviceId: info.deviceId,
    serverUrl: info.serverUrl,
    paired: info.paired,
    serverFingerprint: info.pinnedFingerprint,
    lastError: info.lastError,
    securityAlert: info.securityAlert,
  };
}

function pushDeviceStatus(detail?: string): void {
  const event: DeviceStatusEvent = {
    status: deviceStatus,
    ...(detail ? { detail } : {}),
    deviceName: getProfile(store, activeServerUrl)?.deviceName ?? null,
    securityAlert,
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_CHANNELS.deviceStatusChanged, event);
  }
}

let lastTrayMenuKey = "";

function buildTrayMenuTemplate(): Electron.MenuItemConstructorOptions[] {
  const profile = getProfile(store, activeServerUrl);
  const paired = Boolean(profile?.deviceToken);
  const statusLabel = trayTooltip(deviceStatus, profile?.deviceName);
  const cobrowserVisible = cobrowser?.isVisible() ?? false;
  return [
    {
      label: statusLabel,
      enabled: false,
    },
    { type: "separator" },
    {
      label: "Open helloovo",
      click: () => {
        showMainWindow();
      },
    },
    {
      label: "Change server address…",
      click: () => {
        void openServerAddressFlow();
      },
    },
    {
      label: cobrowserVisible ? "Hide Co-Browser" : "Show Co-Browser",
      click: () => {
        toggleCobrowserFromShell();
      },
    },
    ...(paired
      ? [
          { type: "separator" as const },
          {
            label: "Unpair this device",
            click: () => {
              void unpairFromTray();
            },
          },
        ]
      : []),
    { type: "separator" },
    {
      label: "Quit helloovo",
      click: () => {
        app.quit();
      },
    },
  ];
}

function rebuildTrayMenu(force = false): void {
  if (!tray) return;
  const profile = getProfile(store, activeServerUrl);
  const paired = Boolean(profile?.deviceToken);
  const statusLabel = trayTooltip(deviceStatus, profile?.deviceName);
  const cobrowserVisible = cobrowser?.isVisible() ?? false;
  const key = `${statusLabel}|${paired ? "1" : "0"}|${cobrowserVisible ? "1" : "0"}`;
  if (!force && key === lastTrayMenuKey) return;
  lastTrayMenuKey = key;
  // On Windows 11, let our right-click handler clamp popup position inside the
  // display workArea so the bottom item isn't clipped behind the taskbar.
  if (process.platform === "win32") {
    tray.setContextMenu(null);
    return;
  }
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate()));
}

function showWindowsTrayMenu(): void {
  if (!tray) return;
  const template = buildTrayMenuTemplate();
  const menu = Menu.buildFromTemplate(template);
  const cursor = screen.getCursorScreenPoint();
  const trayBounds = tray.getBounds();
  const display = screen.getDisplayNearestPoint(cursor);
  const area = display.workArea;
  const itemCount = template.filter((item) => item.type !== "separator").length;
  const sepCount = template.filter((item) => item.type === "separator").length;
  const estimatedHeight = itemCount * 36 + sepCount * 12 + 24;
  const estimatedWidth = 280;
  const anchorX =
    trayBounds.width > 0 ? trayBounds.x : cursor.x;
  const x = Math.max(
    area.x + 8,
    Math.min(anchorX, area.x + area.width - estimatedWidth - 8),
  );
  const y = Math.max(
    area.y + 8,
    Math.min(
      trayBounds.height > 0 ? trayBounds.y - estimatedHeight : cursor.y - estimatedHeight,
      area.y + area.height - estimatedHeight - 8,
    ),
  );
  tray.popUpContextMenu(menu, { x: Math.round(x), y: Math.round(y) });
}

function applyDeviceStatus(status: DeviceConnectionStatus, detail?: string): void {
  deviceStatus = status;
  if (detail) deviceLastError = detail;
  else if (status === "online") deviceLastError = null;
  if (tray) {
    const dot = statusToTrayDot(status);
    const iconPath = resolveTrayIcon(dot);
    if (iconPath) {
      try {
        const image = loadTrayImage(iconPath);
        if (!image.isEmpty()) tray.setImage(image);
      } catch {
        // best effort
      }
    }
    tray.setToolTip(trayTooltip(status, getProfile(store, activeServerUrl)?.deviceName));
    rebuildTrayMenu();
  }
  pushDeviceStatus(detail);
}

function loadTrayImage(iconPath: string): Electron.NativeImage {
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) return image;
  const size = trayIconSize();
  if (process.platform === "darwin") {
    // Provide both 1x (18pt) and 2x (36px) representations for sharp Retina menu bars.
    const out = nativeImage.createEmpty();
    const img1x = image.resize({ width: size, height: size });
    const img2x = image.resize({ width: size * 2, height: size * 2 });
    out.addRepresentation({ scaleFactor: 1, width: size, height: size, buffer: img1x.toPNG() });
    out.addRepresentation({ scaleFactor: 2, width: size * 2, height: size * 2, buffer: img2x.toPNG() });
    return out;
  }
  return image.resize({ width: size, height: size });
}

function createTray(): void {
  const iconPath = resolveTrayIcon("idle");
  if (!iconPath) return;
  const image = loadTrayImage(iconPath);
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.setToolTip(trayTooltip(deviceStatus));
  rebuildTrayMenu(true);
  tray.on("click", () => {
    showMainWindow();
  });
  if (process.platform === "win32") {
    tray.on("right-click", () => {
      showWindowsTrayMenu();
    });
  }
}

// ---------------------------------------------------------------------------
// Co-Browser
// ---------------------------------------------------------------------------

function cobrowserStateOut(): CoBrowserState {
  if (cobrowser) return cobrowser.getState();
  return {
    visible: false,
    widthPercent: 42,
    takeover: "cooperative",
    takeoverReason: null,
    takeoverDetail: null,
    agentLabel: null,
    tabs: [],
    activeTabId: null,
    inspectActive: false,
  };
}

function pushCoBrowserStatus(): void {
  const state = cobrowserStateOut();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_CHANNELS.cobrowserStatusChanged, state);
  }
  const toolbarWc = cobrowser?.getToolbarWebContents();
  if (toolbarWc && !toolbarWc.isDestroyed()) {
    toolbarWc.send(IPC_CHANNELS.cobrowserStatusChanged, state);
  }
  rebuildTrayMenu();
}

function initCobrowser(): void {
  cobrowser = new CobrowserManager({
    preloadPath: path.join(__dirname, "preload.cjs"),
    onStateChange: () => pushCoBrowserStatus(),
    onContextToChat: (ctx) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.cobrowserContextToChat, ctx);
      }
    },
    onElementPicked: (element) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.cobrowserElementPicked, element);
      }
    },
    onBeforeInputShortcut: (input) => {
      if (!isToggleCobrowserShortcut(input)) return false;
      toggleCobrowserFromShell();
      return true;
    },
    openExternalUrl: openExternalSafely,
  });
}

// ---------------------------------------------------------------------------
// Daemon lifecycle
// ---------------------------------------------------------------------------

function stopDaemon(): void {
  if (daemon) {
    daemon.stop();
    daemon = null;
  }
}

let pendingDesktopAuth: PendingDesktopAuth | null = null;

async function clearMainSessionForOrigin(rawServerUrl: string): Promise<void> {
  const sess =
    mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.webContents.session
      : session.defaultSession;
  let origin: string;
  try {
    origin = new URL(rawServerUrl).origin;
  } catch {
    return;
  }
  await sess
    .clearStorageData({
      origin,
      storages: ["cookies", "localstorage"],
    })
    .catch(() => undefined);
  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.webContents
      .executeJavaScript(
        `try { sessionStorage.removeItem(${JSON.stringify(`ovo:desktop-autopair:${origin}`)}); } catch {}`,
        true,
      )
      .catch(() => undefined);
  }
}

async function handleDeviceRevoked(serverUrl: string): Promise<void> {
  stopDaemon();
  store = removeServerProfile(store, serverUrl);
  await persistStore();
  securityAlert = null;
  deviceLastError = "device_revoked";
  applyDeviceStatus("needs_pairing", "device_revoked");
  updateTrayTooltip();
  await clearMainSessionForOrigin(serverUrl);
  const validation = validateServerUrl(serverUrl);
  const targetOrigin = validation.ok ? new URL(validation.normalizedUrl).origin : new URL(shellUrl()).origin;
  if (mainWindow && !mainWindow.isDestroyed()) {
    showingOfflineScreen = false;
    await mainWindow.loadURL(`${targetOrigin}/auth?tab=login`).catch(() => undefined);
    mainWindow.show();
    mainWindow.focus();
  }
}

function startDaemonFor(serverUrl: string): void {
  stopDaemon();
  const profile = getProfile(store, serverUrl);
  if (!profile?.deviceToken) {
    applyDeviceStatus(profile ? "needs_pairing" : "idle");
    return;
  }
  if (localMcpManager) {
    localMcpManager.setConfigPath(profile.localMcpConfigPath ?? defaultLocalMcpConfigPath());
  }
  const sanitizedEnv = buildSanitizedEnv(process.env);
  const extraTools = cobrowser ? createCobrowserToolDefinitions(cobrowser) : [];
  daemon = new DaemonClient({
    configAdapter: createConfigAdapter(serverUrl),
    env: sanitizedEnv,
    extraTools,
    ...(localMcpManager ? { localMcp: localMcpManager } : {}),
    log: (message) => console.log(`[helloovo-desktop] ${message}`),
    onStatus: (status, detail) => {
      if (detail?.startsWith("security_error:") || detail?.startsWith("revoked:")) return;
      if (status === "connecting") {
        applyDeviceStatus("connecting");
      } else if (status === "connected") {
        securityAlert = null;
        applyDeviceStatus("online");
      } else {
        const current = getProfile(store, serverUrl);
        applyDeviceStatus(current?.deviceToken ? "reconnecting" : "needs_pairing");
      }
    },
    onRevoked: () => {
      void handleDeviceRevoked(serverUrl);
    },
    onSecurityError: (info) => {
      const input = buildSecurityAlertInput(info);
      securityAlert = {
        code: input.code,
        message: input.message,
        serverUrl: input.serverUrl,
        host: input.host,
        pinnedFingerprint: input.pinnedFingerprint ?? null,
        presentedFingerprint: input.presentedFingerprint ?? null,
        occurredAt: new Date().toISOString(),
      };
      applyDeviceStatus("error", `${info.code}: ${info.message}`);
      void showSecurityAlertDialog(input);
    },
  });
  void daemon.start();
}

// ---------------------------------------------------------------------------
// Pairing (deep link + manual dialog, always full-hostname confirmation)
// ---------------------------------------------------------------------------

async function confirmPairing(
  serverUrl: string,
  code: string,
  mode: "deeplink" | "manual",
): Promise<boolean> {
  const validation = validateServerUrl(serverUrl);
  if (!validation.ok) return false;
  const existing = getProfile(store, validation.normalizedUrl);
  const result = await openDialogWindow(
    buildPairingConfirmDataUrl({
      serverUrl: validation.normalizedUrl,
      host: validation.host,
      code,
      existingFingerprint: existing?.serverFingerprint ?? null,
      isLoopback: validation.isLoopback,
      mode,
    }),
    { width: 620, height: 560 },
  );
  return result === DIALOG_APPROVE_URL;
}

async function performPairFlow(
  rawServerUrl: string,
  rawCode: string,
  mode: "deeplink" | "manual",
  options?: { skipConfirmIfSameOrigin?: boolean },
): Promise<{ ok: boolean; error?: string }> {
  const validation = validateServerUrl(rawServerUrl);
  if (!validation.ok) {
    return { ok: false, error: validation.error };
  }
  const code = rawCode.trim();
  if (!PAIRING_CODE_RE.test(code)) {
    return { ok: false, error: "invalid_pairing_code: pairing code has an invalid format" };
  }
  const normalizedUrl = validation.normalizedUrl;
  const previousShellOrigin = new URL(shellUrl()).origin;
  const skipConfirm =
    Boolean(options?.skipConfirmIfSameOrigin) &&
    !showingOfflineScreen &&
    new URL(normalizedUrl).origin === previousShellOrigin &&
    !looksLikeLookalikeHost(validation.host);
  if (!skipConfirm) {
    const confirmed = await confirmPairing(normalizedUrl, code, mode);
    if (!confirmed) return { ok: false, error: "cancelled" };
  }
  try {
    stopDaemon();
    const pairedConfig = await pairDevice({
      serverUrl: normalizedUrl,
      code,
      deviceName: hostname() || "helloovo-desktop",
      workspaceRoots: [homedir()],
      persist: async (config) => {
        const existing = getProfile(store, normalizedUrl);
        const profile: DeviceProfile = {
          serverUrl: normalizedUrl,
          deviceId: config.deviceId ?? null,
          deviceToken: config.deviceToken ?? null,
          deviceName: config.deviceName || existing?.deviceName || hostname() || "helloovo-desktop",
          serverFingerprint: config.serverFingerprint ?? null,
          workspaceRoots: config.workspaceRoots,
          localMcpConfigPath: config.localMcpConfigPath,
        };
        store = upsertServerProfile(store, profile);
        await persistStore();
      },
    });
    activeServerUrl = normalizedUrl;
    store = setActiveServer(store, normalizedUrl);
    await persistStore();
    deviceLastError = null;
    securityAlert = null;
    updateTrayTooltip();
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
    else if (
      showingOfflineScreen ||
      new URL(pairedConfig.serverUrl ?? normalizedUrl).origin !== previousShellOrigin
    ) {
      await loadShellInWindow();
    }
    startDaemonFor(normalizedUrl);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deviceLastError = message;
    applyDeviceStatus("needs_pairing", message);
    return { ok: false, error: message };
  }
}

function updateTrayTooltip(): void {
  if (!tray) return;
  tray.setToolTip(trayTooltip(deviceStatus, getProfile(store, activeServerUrl)?.deviceName));
  rebuildTrayMenu();
}

function openServerAddressFlow(): Promise<{ ok: boolean; error?: string }> {
  if (manualPairingInFlight) {
    if (activeDialogWindow && !activeDialogWindow.isDestroyed()) {
      activeDialogWindow.show();
      activeDialogWindow.focus();
    }
    return manualPairingInFlight;
  }
  const run = async (): Promise<{ ok: boolean; error?: string }> => {
    let errorText: string | null = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await openDialogWindow(
        buildServerAddressDialogDataUrl({
          defaultServerUrl: activeServerUrl || DEFAULT_SERVER_URL,
          error: errorText,
        }),
        { width: 520, height: 340 },
      );
      if (!result || !result.startsWith(DIALOG_SUBMIT_URL)) {
        return { ok: false, error: "cancelled" };
      }
      let parsed: URL;
      try {
        parsed = new URL(result);
      } catch {
        errorText = "invalid_server_url";
        continue;
      }
      const serverUrl = parsed.searchParams.get("server") ?? "";
      const validation = validateServerUrl(serverUrl);
      if (!validation.ok) {
        errorText = validation.error;
        continue;
      }
      await setActiveServerUrl(validation.normalizedUrl);
      showMainWindow();
      return { ok: true };
    }
    return { ok: false, error: errorText ?? "server_update_failed" };
  };
  manualPairingInFlight = run().finally(() => {
    manualPairingInFlight = null;
  });
  return manualPairingInFlight;
}

async function handleAuthDeepLink(rawUrl: string): Promise<void> {
  const parsed = parseAuthDeepLink(rawUrl);
  if (!parsed.ok) {
    showMessageError("Invalid helloovo sign-in link", parsed.error);
    return;
  }
  const check = validatePendingPkceCallback(pendingDesktopAuth, {
    serverUrl: parsed.serverUrl,
    state: parsed.state,
  });
  if (!check.ok) {
    showMessageError("Sign-in verification failed", check.error);
    return;
  }
  const pending = check.pending;
  // Consume immediately so the PKCE verifier can never be replayed.
  pendingDesktopAuth = null;
  try {
    const fetcher = typeof net?.fetch === "function" ? net.fetch.bind(net) : fetch;
    const response = await fetcher(`${pending.serverUrl}/api/desktop-auth/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        code: parsed.code,
        codeVerifier: pending.codeVerifier,
      }),
    });
    if (!response.ok) {
      throw new Error(`Authorization exchange failed (HTTP ${response.status})`);
    }
    const data = (await response.json()) as {
      cookie?: {
        name?: string;
        value?: string;
        path?: string;
        httpOnly?: boolean;
        secure?: boolean;
        sameSite?: "lax" | "strict" | "no_restriction" | "unspecified";
        maxAge?: number;
      };
    };
    const cookie = data.cookie;
    if (!cookie?.name || !cookie?.value) {
      throw new Error("Server did not return a desktop session cookie");
    }
    const targetUrl = pending.serverUrl;
    const sess =
      mainWindow && !mainWindow.isDestroyed()
        ? mainWindow.webContents.session
        : session.defaultSession;
    await sess.cookies.set({
      url: targetUrl,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path ?? "/",
      httpOnly: cookie.httpOnly !== false,
      secure: cookie.secure ?? targetUrl.startsWith("https://"),
      sameSite: cookie.sameSite ?? "lax",
      ...(typeof cookie.maxAge === "number" && cookie.maxAge > 0
        ? { expirationDate: Math.floor(Date.now() / 1000) + cookie.maxAge }
        : {}),
    });
    activeServerUrl = targetUrl;
    store = setActiveServer(store, targetUrl);
    await persistStore();
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      showingOfflineScreen = false;
      await mainWindow.webContents
        .executeJavaScript(
          `try { sessionStorage.removeItem(${JSON.stringify(`ovo:desktop-autopair:${pending.origin}`)}); } catch {}`,
          true,
        )
        .catch(() => undefined);
      await mainWindow.loadURL(`${pending.origin}/`);
      mainWindow.show();
      mainWindow.focus();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showMessageError("Browser sign-in failed", message);
  }
}

async function handleDeepLink(rawUrl: string): Promise<void> {
  try {
    const url = new URL(rawUrl.trim());
    const action = (url.hostname || url.pathname.replace(/^\/+|\/+$/g, "")).toLowerCase();
    if (url.protocol.toLowerCase() === "helloovo:" && action === "auth") {
      await handleAuthDeepLink(rawUrl);
      return;
    }
  } catch {
    // Fall through to parseDeepLink for consistent error handling.
  }
  const parsed = parseDeepLink(rawUrl);
  if (!parsed.ok) {
    showMessageError("Invalid helloovo pairing link", parsed.error);
    return;
  }
  const outcome = await performPairFlow(parsed.serverUrl, parsed.code, "deeplink");
  if (!outcome.ok && outcome.error && outcome.error !== "cancelled") {
    showMessageError("Pairing failed", outcome.error);
  }
}

async function unpairDevice(): Promise<{ ok: boolean }> {
  stopDaemon();
  store = removeServerProfile(store, activeServerUrl);
  await persistStore();
  securityAlert = null;
  deviceLastError = null;
  applyDeviceStatus("idle");
  updateTrayTooltip();
  return { ok: true };
}

async function unpairFromTray(): Promise<void> {
  const targetServerUrl = activeServerUrl;
  const profile = getProfile(store, targetServerUrl);
  if (!profile?.deviceToken) return;
  const parent = dialogParentWindow();
  const options = {
    type: "question" as const,
    title: "Unpair this device",
    message: `Unpair ${profile.deviceName || "this device"} and sign out?`,
    detail: `This disconnects this computer from ${targetServerUrl} and clears the desktop app session.`,
    buttons: ["Cancel", "Unpair & Sign out"],
    defaultId: 0,
    cancelId: 0,
  };
  const answer = await (parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
  if (answer.response !== 1) return;

  const sess =
    mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.webContents.session
      : session.defaultSession;
  let origin: string | null = null;
  try {
    origin = new URL(targetServerUrl).origin;
  } catch {
    origin = null;
  }
  // Stop daemon first so revoking server-side does not race onRevoked.
  stopDaemon();
  if (origin && typeof sess.fetch === "function") {
    const headers = { Origin: origin, "Content-Type": "application/json" };
    if (profile.deviceId) {
      await sess
        .fetch(`${origin}/api/devices/${encodeURIComponent(profile.deviceId)}`, {
          method: "DELETE",
          headers: { Origin: origin },
          signal: AbortSignal.timeout(5000),
        })
        .catch(() => undefined);
    }
    await sess
      .fetch(`${origin}/api/auth/sign-out`, {
        method: "POST",
        headers,
        body: "{}",
        signal: AbortSignal.timeout(5000),
      })
      .catch(() => undefined);
  }
  await unpairDevice();
  await clearMainSessionForOrigin(targetServerUrl);
  if (origin && mainWindow && !mainWindow.isDestroyed()) {
    showingOfflineScreen = false;
    await mainWindow.loadURL(`${origin}/auth?tab=login`).catch(() => undefined);
  }
}

async function setActiveServerUrl(raw: string): Promise<DeviceServerInfo> {
  const validation = validateServerUrl(raw);
  if (!validation.ok) {
    deviceLastError = validation.error;
    return serverInfoOut();
  }
  const normalized = validation.normalizedUrl;
  activeServerUrl = normalized;
  store = setActiveServer(store, normalized);
  await persistStore();
  securityAlert = null;
  deviceLastError = null;
  stopDaemon();
  if (mainWindow && !mainWindow.isDestroyed()) {
    await loadShellInWindow();
  }
  updateTrayTooltip();
  startDaemonFor(normalized);
  return serverInfoOut();
}

async function probeServer(raw: string, timeoutMs = 8000): Promise<DeviceProbeServerResult> {
  const validation = validateServerUrl(raw);
  if (!validation.ok) {
    let host = "";
    let normalizedUrl = raw;
    try {
      const parsed = new URL(raw);
      host = parsed.host;
      normalizedUrl = parsed.origin;
    } catch {
      // keep raw
    }
    return { ok: false, normalizedUrl, host, error: validation.error };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const fetcher = typeof net?.fetch === "function" ? net.fetch.bind(net) : fetch;
    const response = await fetcher(`${validation.normalizedUrl}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        normalizedUrl: validation.normalizedUrl,
        host: validation.host,
        error: `Could not reach the server (HTTP ${response.status}).`,
      };
    }
    return {
      ok: true,
      normalizedUrl: validation.normalizedUrl,
      host: validation.host,
      fingerprint: null,
      identitySupported: true,
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.name === "AbortError"
          ? "server probe timed out"
          : error.message
        : String(error);
    return {
      ok: false,
      normalizedUrl: validation.normalizedUrl,
      host: validation.host,
      error: `Could not reach the server (${message.replace(/^net::/, "")}).`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Local MCP IPC
// ---------------------------------------------------------------------------

function localMcpConfigPath(): string {
  const profile = getProfile(store, activeServerUrl);
  return profile?.localMcpConfigPath ?? defaultLocalMcpConfigPath();
}

async function listLocalMcp(): Promise<LocalMcpListResult> {
  localMcpManager?.setConfigPath(localMcpConfigPath());
  if (!localMcpManager) {
    return { configPath: localMcpConfigPath(), warnings: [], servers: [] };
  }
  const result = await localMcpManager.list();
  return {
    configPath: localMcpConfigPath(),
    warnings: result.errors,
    servers: result.servers.map((server) => ({
      name: server.name,
      transport: server.transport,
      status: server.status,
      ...(server.error ? { error: server.error } : {}),
      ...(server.authUrl ? { authUrl: server.authUrl } : {}),
      toolCount: server.tools.length,
      tools: server.tools,
    })),
  };
}

async function authorizeLocalMcp(_name: string): Promise<LocalMcpAuthResult> {
  return {
    ok: false,
    status: "error",
    error: "Local MCP OAuth now uses Server-Relayed OAuth via the Devices page.",
  };
}

// ---------------------------------------------------------------------------
// IPC registration (every payload validated with zod)
// ---------------------------------------------------------------------------

function assertTrustedMainSender(event: IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error("Untrusted IPC sender");
  }
  const senderUrl = event.senderFrame?.url || event.sender.getURL();
  if (showingOfflineScreen && senderUrl.startsWith("data:")) return;
  try {
    const expectedOrigin = new URL(shellUrl()).origin;
    const actualOrigin = new URL(senderUrl).origin;
    if (actualOrigin !== expectedOrigin) {
      throw new Error("IPC sender origin mismatch");
    }
  } catch {
    throw new Error("Untrusted IPC sender origin");
  }
}

function assertTrustedCobrowserSender(event: IpcMainInvokeEvent): void {
  const toolbarWc = cobrowser?.getToolbarWebContents();
  if (toolbarWc && !toolbarWc.isDestroyed() && event.sender === toolbarWc) {
    return;
  }
  assertTrustedMainSender(event);
}

function registerIpc(): void {
  ipcMain.handle(IPC_CHANNELS.appGetInfo, (event): AppState => {
    assertTrustedMainSender(event);
    return {
      version: app.getVersion(),
      platform: process.platform,
      webDist: resolveWebDist(),
      defaultServerUrl: DEFAULT_SERVER_URL,
    };
  });

  ipcMain.handle(IPC_CHANNELS.appGetLaunchAtLogin, (event) => {
    assertTrustedMainSender(event);
    return {
      enabled: app.getLoginItemSettings().openAtLogin,
    };
  });

  ipcMain.handle(IPC_CHANNELS.appSetLaunchAtLogin, (event, payload: unknown) => {
    assertTrustedMainSender(event);
    const { enabled } = LaunchAtLoginPayloadSchema.parse(payload);
    app.setLoginItemSettings({ openAtLogin: enabled });
    return { enabled };
  });

  ipcMain.handle(IPC_CHANNELS.appSetTheme, (event, payload: unknown) => {
    assertTrustedMainSender(event);
    const { theme } = ThemePayloadSchema.parse(payload);
    nativeTheme.themeSource = theme;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(theme === "light" ? "#f6f8fa" : "#0b0f12");
    }
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.appStartBrowserSignIn, async (event) => {
    assertTrustedMainSender(event);
    const target = shellUrl();
    const validation = validateServerUrl(target);
    if (!validation.ok) {
      return { ok: false, error: validation.error };
    }
    pendingDesktopAuth = createPkceRequest(validation.normalizedUrl);
    await shell.openExternal(pendingDesktopAuth.authorizeUrl);
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.pairingShowServerAddress, async (event) => {
    assertTrustedMainSender(event);
    const result = await openServerAddressFlow();
    return { ok: result.ok };
  });

  ipcMain.handle(IPC_CHANNELS.deviceGetState, (event) => {
    assertTrustedMainSender(event);
    return deviceStateOut();
  });

  ipcMain.handle(IPC_CHANNELS.deviceGetServerInfo, (event) => {
    assertTrustedMainSender(event);
    return serverInfoOut();
  });

  ipcMain.handle(IPC_CHANNELS.deviceProbeServer, async (event, payload: unknown) => {
    assertTrustedMainSender(event);
    const { serverUrl } = ServerUrlPayloadSchema.parse(payload);
    return await probeServer(serverUrl);
  });

  ipcMain.handle(IPC_CHANNELS.deviceSetServerUrl, async (event, payload: unknown) => {
    assertTrustedMainSender(event);
    const { serverUrl } = ServerUrlPayloadSchema.parse(payload);
    return await setActiveServerUrl(serverUrl);
  });

  ipcMain.handle(IPC_CHANNELS.devicePair, async (event, payload: unknown) => {
    assertTrustedMainSender(event);
    const parsed = DevicePairPayloadSchema.parse(payload);
    const serverUrl = parsed.serverUrl ?? activeServerUrl;
    const result = await performPairFlow(serverUrl, parsed.code, "manual");
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.deviceAutoPair, async (event, payload: unknown) => {
    assertTrustedMainSender(event);
    const parsed = DeviceAutoPairPayloadSchema.parse(payload);
    const senderUrl = event.senderFrame?.url || event.sender.getURL();
    try {
      if (new URL(parsed.serverUrl).origin !== new URL(senderUrl).origin) {
        return null;
      }
    } catch {
      return null;
    }
    const result = await performPairFlow(parsed.serverUrl, parsed.pairingCode, "manual", {
      skipConfirmIfSameOrigin: true,
    });
    if (!result.ok) return null;
    return deviceStateOut();
  });

  ipcMain.handle(IPC_CHANNELS.deviceUnpair, async (event) => {
    assertTrustedMainSender(event);
    return await unpairDevice();
  });

  // -- Co-Browser channels ------------------------------------------------------

  ipcMain.handle(IPC_CHANNELS.cobrowserGetState, (event) => {
    assertTrustedCobrowserSender(event);
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserToggle, (event) => {
    assertTrustedCobrowserSender(event);
    const state = cobrowser ? cobrowser.toggleVisible() : cobrowserStateOut();
    pushCoBrowserStatus();
    return state;
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserTakeover, (event) => {
    assertTrustedCobrowserSender(event);
    cobrowser?.takeover("manual", "Human takeover");
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserHandBack, (event) => {
    assertTrustedCobrowserSender(event);
    cobrowser?.handBack();
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserPause, (event) => {
    assertTrustedCobrowserSender(event);
    const state = cobrowser ? cobrowser.pauseByUser() : cobrowserStateOut();
    pushCoBrowserStatus();
    return state;
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserStop, (event) => {
    assertTrustedCobrowserSender(event);
    const state = cobrowser ? cobrowser.stopByUser() : cobrowserStateOut();
    pushCoBrowserStatus();
    return state;
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserSetVisible, (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const { visible } = CoBrowserSetVisiblePayloadSchema.parse(payload);
    cobrowser?.setVisible(visible);
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserSetWidth, (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const { widthPercent } = CoBrowserSetWidthPayloadSchema.parse(payload);
    cobrowser?.setWidthPercent(widthPercent);
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserSetBounds, (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const parsed = CoBrowserSetBoundsPayloadSchema.parse(payload);
    dragBounds = parsed.bounds ? CoBrowserBoundsSchema.parse(parsed.bounds) : null;
    cobrowser?.setViewportBounds(dragBounds);
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserNavigate, async (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const { url } = CoBrowserNavigatePayloadSchema.parse(payload);
    if (cobrowser) {
      try {
        await cobrowser.navigateTab(url);
      } catch {
        // invalid URL / navigation failure reflected in state
      }
    }
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserGoBack, (event) => {
    assertTrustedCobrowserSender(event);
    cobrowser?.goBack();
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserGoForward, (event) => {
    assertTrustedCobrowserSender(event);
    cobrowser?.goForward();
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserReload, (event) => {
    assertTrustedCobrowserSender(event);
    cobrowser?.reload();
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserTabOpen, async (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const { url } = CoBrowserTabOpenPayloadSchema.parse(payload);
    if (cobrowser) {
      try {
        await cobrowser.newTab(url || "about:blank");
      } catch {
        // reflected via state
      }
    }
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserTabActivate, (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const { tabId } = CoBrowserTabIdPayloadSchema.parse(payload);
    cobrowser?.activateTab(tabId);
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserTabClose, (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const { tabId } = CoBrowserTabIdPayloadSchema.parse(payload);
    cobrowser?.closeTab(tabId);
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserOpenExternal, (event) => {
    assertTrustedCobrowserSender(event);
    cobrowser?.openInSystemBrowser();
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserSendContext, async (event, payload: unknown) => {
    assertTrustedCobrowserSender(event);
    const parsed = CoBrowserSendContextPayloadSchema.parse(payload);
    if (!cobrowser) return false;
    return await cobrowser.sendActiveContextToChat(parsed.kind, parsed.selectedText);
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserInspectStart, async (event) => {
    assertTrustedCobrowserSender(event);
    try {
      await cobrowser?.startInspect();
    } catch {
      // no active tab / CDP failure
    }
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserInspectCancel, async (event) => {
    assertTrustedCobrowserSender(event);
    await cobrowser?.cancelInspect();
    pushCoBrowserStatus();
    return cobrowserStateOut();
  });
  ipcMain.handle(IPC_CHANNELS.cobrowserInspectClear, async (event) => {
    assertTrustedCobrowserSender(event);
    await cobrowser?.clearInspectHighlight();
    pushCoBrowserStatus();
    return { ok: true };
  });

  // -- Local MCP ------------------------------------------------------------------

  ipcMain.handle(IPC_CHANNELS.mcpList, async (event) => {
    assertTrustedMainSender(event);
    return await listLocalMcp();
  });
  ipcMain.handle(IPC_CHANNELS.mcpReload, async (event) => {
    assertTrustedMainSender(event);
    localMcpManager?.setConfigPath(localMcpConfigPath());
    return await listLocalMcp();
  });
  ipcMain.handle(IPC_CHANNELS.mcpAuth, async (event, payload: unknown) => {
    assertTrustedMainSender(event);
    const { name } = McpAuthPayloadSchema.parse(payload);
    return await authorizeLocalMcp(name);
  });
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

// Match X11 WM_CLASS and Wayland app_id with StartupWMClass=helloovo so
// Linux docks associate running windows with the installed .desktop icon.
app.setName("helloovo");
if (process.platform === "linux") {
  app.commandLine.appendSwitch("class", "helloovo");
  (app as unknown as { setDesktopName?: (name: string) => void }).setDesktopName?.(
    "helloovo.desktop",
  );
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    showMainWindow();
    const link = extractDeepLinksFromArgv(argv)[0];
    if (link) {
      if (app.isReady()) void handleDeepLink(link);
      else pendingDeepLink = link;
    }
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (app.isReady()) {
      showMainWindow();
      void handleDeepLink(url);
    } else {
      pendingDeepLink = url;
    }
  });

  app.on("window-all-closed", () => {
    // Tray app stays resident.
  });

  app.on("activate", () => {
    showMainWindow();
  });

  app.on("before-quit", () => {
    stopDaemon();
    void localMcpManager?.close().catch(() => undefined);
    localMcpManager = null;
    if (activeDialogWindow && !activeDialogWindow.isDestroyed()) {
      try {
        activeDialogWindow.close();
      } catch {
        // ignore
      }
      activeDialogWindow = null;
    }
    try {
      cobrowser?.detach();
    } catch {
      // ignore
    }
    cobrowser = null;
    try {
      tray?.destroy();
    } catch {
      // ignore
    }
    tray = null;
    lastTrayMenuKey = "";
  });

  void app.whenReady().then(async () => {
    await loadStore();
    const activeValidation = validateServerUrl(activeServerUrl);
    if (activeValidation.ok) activeServerUrl = activeValidation.normalizedUrl;

    try {
      const isAllowedMainWindowAudioRequest = (
        wc: Electron.WebContents | null,
        permission: string,
        rawUrl: string | undefined,
        audioOnly: boolean,
        isMainFrame?: boolean,
      ): boolean => {
        if (!mainWindow || mainWindow.isDestroyed() || showingOfflineScreen) return false;
        if (!wc || wc !== mainWindow.webContents) return false;
        if (isMainFrame === false) return false;
        if (permission !== "media" || !audioOnly) return false;
        if (!rawUrl) return false;
        try {
          const expectedOrigin = new URL(shellUrl()).origin;
          const actualOrigin = new URL(rawUrl).origin;
          return actualOrigin === expectedOrigin;
        } catch {
          return false;
        }
      };

      session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
        if (permission !== "media") {
          callback(false);
          return;
        }
        const mediaDetails = details as Electron.MediaAccessPermissionRequest;
        const mediaTypes = mediaDetails.mediaTypes;
        const audioOnly =
          Array.isArray(mediaTypes) &&
          mediaTypes.length > 0 &&
          mediaTypes.every((type) => type === "audio");
        const rawUrl = mediaDetails.securityOrigin || mediaDetails.requestingUrl;
        callback(
          isAllowedMainWindowAudioRequest(
            wc,
            permission,
            rawUrl,
            audioOnly,
            mediaDetails.isMainFrame,
          ),
        );
      });

      session.defaultSession.setPermissionCheckHandler(
        (wc, permission, requestingOrigin, details) => {
          if (permission !== "media") return false;
          const audioOnly = details.mediaType === "audio";
          if (details.embeddingOrigin) {
            try {
              if (new URL(details.embeddingOrigin).origin !== new URL(shellUrl()).origin) {
                return false;
              }
            } catch {
              return false;
            }
          }
          const rawUrl = details.securityOrigin || requestingOrigin || details.requestingUrl;
          return isAllowedMainWindowAudioRequest(
            wc,
            permission,
            rawUrl,
            audioOnly,
            details.isMainFrame,
          );
        },
      );
    } catch {
      // best effort
    }

    try {
      if (process.defaultApp && process.argv[1]) {
        app.setAsDefaultProtocolClient("helloovo", process.execPath, [path.resolve(process.argv[1])]);
      } else {
        app.setAsDefaultProtocolClient("helloovo");
      }
    } catch {
      // protocol registration is best effort
    }

    localMcpManager = new LocalMcpManager({
      configPath: localMcpConfigPath(),
      env: buildSanitizedEnv(process.env),
    });
    initCobrowser();
    registerIpc();
    createWindow();
    createTray();
    pushCoBrowserStatus();

    const initialProfile = getActiveProfile(store) ?? getProfile(store, activeServerUrl);
    if (initialProfile?.deviceToken) startDaemonFor(initialProfile.serverUrl);
    else applyDeviceStatus(initialProfile ? "needs_pairing" : "idle");

    const initialLink = pendingDeepLink ?? extractDeepLinksFromArgv(process.argv)[0] ?? null;
    pendingDeepLink = null;
    if (initialLink) void handleDeepLink(initialLink);
  });
}
