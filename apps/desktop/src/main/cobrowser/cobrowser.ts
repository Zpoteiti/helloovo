/**
 * CobrowserManager — isolated human-collaborative browser panel built on
 * Electron WebContentsView + webContents.debugger (CDP 1.3).
 *
 * Isolation: a dedicated persistent partition `persist:ovo-cobrowser`, never
 * the user's main browser profile. There is ZERO cookie import and ZERO
 * remote-debugging-port exposure.
 *
 * UX guarantees:
 * - Manual open/collapse button (toolbar + launcher pill + tray/shortcut),
 *   and the host renderer reserves right-side space so chat is never covered.
 * - A real toolbar WebContentsView shows the tab list, active tab, URL bar,
 *   and instant Pause / Takeover / Stop kill-switch controls.
 * - Navigation and clicks explicitly wait for page load before inspecting.
 * - Snapshots include stable ref IDs plus bounding-box coordinates.
 * - Screenshots return base64 data + mime/format/width/height/byte metadata.
 */

import { BrowserWindow, Menu, WebContentsView, session, shell } from "electron";
import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";

import type {
  CoBrowserBounds,
  CoBrowserContextPayload,
  CoBrowserPickedElement,
  CoBrowserState,
  CoBrowserTabInfo,
  CoBrowserStatusEvent,
} from "../../shared/ipc-contract";
import {
  LOAD_CONDITION_EXPRESSION,
  boxModelToBounds,
  buildSelectorValidityExpression,
  buildWaitConditionExpression,
  condenseAxTree,
  isCobrowserAction,
  normalizeUserAgent,
  parseRefFromPayload,
  planAction,
  truncateEvaluateValue,
  wrapEvaluateExpression,
  type CdpCommand,
  type CondensedAxNode,
  type CobrowserAction,
} from "./cdp-actions";
import { detectSensitivePage } from "./heuristics";
import { clearInspect, inspectNodeToElement, startInspect } from "./inspector";
import { computeCobrowserLayout, clampCobrowserWidthPercent, type CobrowserLayout } from "./layout";
import {
  buildClearOverlayExpression,
  buildExtractPageContextExpression,
  buildShowOverlayExpression,
  type OverlayShowParams,
} from "./overlay";
import { TakeoverLock, type TakeoverReason, type TakeoverState } from "./takeover";
import { buildCobrowserToolbarDataUrl } from "./toolbar-html";

export interface CobrowserActionResult {
  ok: boolean;
  result: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface CobrowserOptions {
  /** Preload script for the toolbar WebContentsView. */
  preloadPath?: string;
  onVisibilityChange?: (visible: boolean) => void;
  onTakeoverChange?: (state: TakeoverState) => void;
  onStateChange?: (state: CoBrowserState) => void;
  onAgentAction?: (label: string | null) => void;
  onContextToChat?: (ctx: CoBrowserContextPayload) => void;
  onElementPicked?: (element: CoBrowserPickedElement) => void;
  onBeforeInputShortcut?: (input: Electron.Input) => boolean;
  openExternalUrl?: (url: string) => void | Promise<void>;
}

interface RefEntry {
  backendDOMNodeId?: number;
  role?: string;
  name?: string;
  bounds?: CoBrowserBounds;
}

export interface Tab {
  id: string;
  view: WebContentsView;
  attached: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  refMap: Map<string, RefEntry>;
  lastError: string | null;
}

interface ExtractedPageContext {
  url: string;
  title: string;
  selection: string;
  excerpt: string;
  hasPasswordField: boolean;
}

const MAX_ENRICHED_NODES = 120;
const NAVIGATION_TIMEOUT_MS = 15_000;
const PAGE_READY_TIMEOUT_MS = 6_000;
const CLICK_PREVIEW_MS = 160;
const MAX_EVALUATE_SCRIPT_CHARS = 16 * 1024;
const EVALUATE_TIMEOUT_MS = 10_000;
const MAX_EVALUATE_RESULT_BYTES = 32_768;
const CONDITION_POLL_INTERVAL_MS = 200;
const DEFAULT_WAIT_MS = 15_000;
const MAX_WAIT_MS = 30_000;
const MAX_SCREENSHOT_BASE64_CHARS = 450_000;
const SCREENSHOT_QUALITY = 75;
const SCREENSHOT_QUALITY_LARGE = 45;
const LAUNCHER_ID = "__helloovo_cobrowser_launcher__";
const configuredPartitions = new Set<string>();

const BARE_MODIFIER_KEYS = new Set([
  "shift",
  "control",
  "ctrl",
  "alt",
  "meta",
  "command",
  "cmd",
  "capslock",
  "altgraph",
  "os",
  "super",
  "fn",
]);

function isBareModifier(key: string | undefined): boolean {
  if (!key) return true;
  return BARE_MODIFIER_KEYS.has(key.toLowerCase());
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Accept bare domains (prepend https://) and reject non-http(s) schemes. */
export function normalizeNavigableUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (hasScheme && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\d+(?:[/?#]|$)/.test(trimmed)) return null;
    candidate = `https://${trimmed}`;
  } else if (!hasScheme) {
    candidate = trimmed.startsWith("//") ? `https:${trimmed}` : `https://${trimmed}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function payloadString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function remoteBoolean(response: Record<string, unknown>): boolean | null {
  const value = (response.result as { value?: unknown } | undefined)?.value;
  return typeof value === "boolean" ? value : null;
}

function evaluateException(details: unknown): { code: string; message: string } | null {
  if (!details || typeof details !== "object") return null;
  const record = details as {
    text?: unknown;
    exception?: { description?: unknown };
    lineNumber?: unknown;
  };
  const description = record.exception?.description;
  const message =
    typeof description === "string" && description
      ? description
      : typeof record.text === "string" && record.text
        ? record.text
        : "script threw an exception";
  const line = typeof record.lineNumber === "number" ? ` (line ${record.lineNumber + 1})` : "";
  return { code: "script_exception", message: `${message}${line}` };
}

export class CobrowserManager {
  readonly lock = new TakeoverLock();

  private readonly options: CobrowserOptions;
  private readonly partition = "persist:ovo-cobrowser";
  private hostWindow: BrowserWindow | null = null;
  private toolbarView: WebContentsView | null = null;
  private readonly tabs: Tab[] = [];
  private activeTabId: string | null = null;
  private visible = false;
  private widthPercent = 42;
  private tabSequence = 0;
  private viewportBounds: CoBrowserBounds | null = null;
  private agentLabel: string | null = null;
  private agentDispatchDepth = 0;
  private _inspectActive = false;
  private _inspectTabId: string | null = null;
  private inspectSequence = 0;
  private insertedCssKey: string | null = null;
  private layoutSync: Promise<void> = Promise.resolve();
  private hostDidFinishLoadListener: (() => void) | null = null;

  private readonly _onHostResize = (): void => {
    this._relayout();
  };

  constructor(options: CobrowserOptions = {}) {
    this.options = options;
  }

  // -- window attachment / layout -------------------------------------------------

  private _isViewAlive(view: WebContentsView | null | undefined): view is WebContentsView {
    if (!view) return false;
    try {
      return !view.webContents.isDestroyed();
    } catch {
      return false;
    }
  }

  private _detachHostListeners(): void {
    const win = this.hostWindow;
    if (win && !win.isDestroyed()) {
      win.removeListener("resize", this._onHostResize);
      if (this.hostDidFinishLoadListener) {
        try {
          if (!win.webContents.isDestroyed()) {
            win.webContents.removeListener("did-finish-load", this.hostDidFinishLoadListener);
          }
        } catch {
          // webContents already destroyed
        }
      }
    }
    this.hostDidFinishLoadListener = null;
  }

  attach(hostWindow: BrowserWindow): void {
    if (hostWindow.isDestroyed()) return;
    if (this.hostWindow && this.hostWindow !== hostWindow) {
      if (!this.hostWindow.isDestroyed()) {
        for (const tab of this.tabs) this._detachView(tab);
        this._detachToolbarView();
      } else {
        for (const tab of this.tabs) tab.attached = false;
        this.toolbarAttached = false;
      }
    }
    this._detachHostListeners();
    if (this.toolbarView && !this._isViewAlive(this.toolbarView)) {
      this.toolbarView = null;
      this.toolbarAttached = false;
    }
    for (let i = this.tabs.length - 1; i >= 0; i -= 1) {
      const tab = this.tabs[i];
      if (!tab || !this._isViewAlive(tab.view)) {
        if (tab && this.activeTabId === tab.id) this.activeTabId = null;
        if (tab && this._inspectTabId === tab.id) {
          this._inspectTabId = null;
          this._inspectActive = false;
        }
        this.tabs.splice(i, 1);
      }
    }
    if (!this.activeTabId && this.tabs.length > 0) {
      this.activeTabId = this.tabs[0]!.id;
    }
    this.hostWindow = hostWindow;
    hostWindow.on("resize", this._onHostResize);
    this.hostDidFinishLoadListener = () => {
      void this._syncHostChrome();
    };
    hostWindow.webContents.on("did-finish-load", this.hostDidFinishLoadListener);
    this._ensureToolbarView();
    if (this.visible && this.activeTabId === null) {
      void this.newTab("about:blank").catch(() => undefined);
    } else {
      this._relayout();
      void this._syncHostChrome();
    }
  }

  detach(): void {
    this._detachHostListeners();
    for (const tab of this.tabs) {
      this._detachView(tab);
      try {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
      } catch {
        // already destroyed
      }
    }
    this.tabs.length = 0;
    this.activeTabId = null;
    this._inspectActive = false;
    this._inspectTabId = null;
    if (this.toolbarView) {
      this._detachToolbarView();
      try {
        if (!this.toolbarView.webContents.isDestroyed()) this.toolbarView.webContents.close();
      } catch {
        // already destroyed
      }
      this.toolbarView = null;
    }
    this.toolbarAttached = false;
    this.visible = false;
    this.agentLabel = null;
    this.viewportBounds = null;
    this.hostWindow = null;
    this._emitState();
  }

  setVisible(visible: boolean): void {
    const next = Boolean(visible);
    if (this.visible === next) {
      this._relayout();
      return;
    }
    this.visible = next;
    if (!next) {
      this._resetInspectFor(this._activeTab());
    } else if (this.tabs.length === 0 && this.hostWindow && !this.hostWindow.isDestroyed()) {
      void this.newTab("about:blank").catch(() => undefined);
    }
    this._relayout();
    this.options.onVisibilityChange?.(next);
    this._emitState();
  }

  toggleVisible(): CoBrowserState {
    this.setVisible(!this.visible);
    return this.getState();
  }

  isVisible(): boolean {
    return this.visible;
  }

  getToolbarWebContents(): Electron.WebContents | null {
    return this.toolbarView?.webContents ?? null;
  }

  setWidthPercent(percent: number): void {
    this.widthPercent = clampCobrowserWidthPercent(Number(percent));
    this._relayout();
    this._emitState();
  }

  getWidthPercent(): number {
    return this.widthPercent;
  }

  setViewportBounds(bounds: CoBrowserBounds | null): void {
    this.viewportBounds = bounds
      ? {
          x: Number.isFinite(bounds.x) ? bounds.x : 0,
          y: Number.isFinite(bounds.y) ? bounds.y : 0,
          width: Math.max(0, Number.isFinite(bounds.width) ? bounds.width : 0),
          height: Math.max(0, Number.isFinite(bounds.height) ? bounds.height : 0),
        }
      : null;
    this._relayout();
  }

  private getLayout(): CobrowserLayout {
    const host = this.hostWindow;
    if (!host || host.isDestroyed()) {
      return computeCobrowserLayout({
        windowWidth: 0,
        windowHeight: 0,
        widthPercent: this.widthPercent,
        visible: false,
      });
    }
    const [width, height] = host.getContentSize();
    if (this.viewportBounds) {
      const layout = computeCobrowserLayout({
        windowWidth: width ?? 0,
        windowHeight: height ?? 0,
        widthPercent: this.widthPercent,
        visible: this.visible,
      });
      if (!this.visible) return layout;
      const panelWidth = Math.round(this.viewportBounds.width);
      const panelX = Math.round(this.viewportBounds.x);
      const panelY = Math.round(this.viewportBounds.y);
      const panelHeight = Math.round(this.viewportBounds.height);
      const toolbarHeight = Math.min(panelHeight, layout.toolbar.height);
      return {
        visible: true,
        panelWidthPx: panelWidth,
        reservedRightPx: Math.max(0, Math.round((width ?? 0) - panelX)),
        panel: { x: panelX, y: panelY, width: panelWidth, height: panelHeight },
        toolbar: { x: panelX, y: panelY, width: panelWidth, height: toolbarHeight },
        page: {
          x: panelX,
          y: panelY + toolbarHeight,
          width: panelWidth,
          height: Math.max(0, panelHeight - toolbarHeight),
        },
      };
    }
    return computeCobrowserLayout({
      windowWidth: width ?? 0,
      windowHeight: height ?? 0,
      widthPercent: this.widthPercent,
      visible: this.visible,
    });
  }

  private _relayout(): void {
    const host = this.hostWindow;
    if (!host || host.isDestroyed()) return;
    const layout = this.getLayout();
    const active = this._activeTab();
    if (!this.visible) {
      for (const tab of this.tabs) this._detachView(tab);
      this._detachToolbarView();
      void this._syncHostChrome();
      return;
    }
    if (this._isViewAlive(this.toolbarView)) {
      this.toolbarView.setBounds(layout.toolbar);
      if (!this.toolbarAttached) {
        host.contentView.addChildView(this.toolbarView);
        this.toolbarAttached = true;
      }
    }
    if (active && this._isViewAlive(active.view)) {
      active.view.setBounds(layout.page);
      if (!active.attached) {
        host.contentView.addChildView(active.view);
        active.attached = true;
      }
    }
    for (const tab of this.tabs) {
      if (tab !== active) this._detachView(tab);
    }
    void this._syncHostChrome();
  }

  private toolbarAttached = false;

  private _detachToolbarView(): void {
    if (
      this.toolbarAttached &&
      this.toolbarView &&
      this.hostWindow &&
      !this.hostWindow.isDestroyed()
    ) {
      try {
        this.hostWindow.contentView.removeChildView(this.toolbarView);
      } catch {
        // already detached
      }
    }
    this.toolbarAttached = false;
  }

  /**
   * Reserve space on the host renderer so the Co-Browser panel never covers
   * the chat/content area, and show a small launcher pill while collapsed.
   */
  private async _syncHostChrome(): Promise<void> {
    const host = this.hostWindow;
    if (!host || host.isDestroyed()) return;
    const layout = this.getLayout();
    const reserved = layout.visible ? layout.panelWidthPx : 0;
    this.layoutSync = this.layoutSync
      .then(async () => {
        if (!this.hostWindow || this.hostWindow.isDestroyed()) return;
        const script = this._syncHostChromeScript(reserved, layout.visible);
        await this.hostWindow.webContents.executeJavaScript(script, true).catch(() => undefined);
      })
      .catch(() => undefined);
    await this.layoutSync;
  }

  private _syncHostChromeScript(reserved: number, visible: boolean): string {
    const launcherScript = visible
      ? this._removeLauncherScript()
      : this._ensureLauncherScript();
    return `(() => {
      if (location.protocol === "data:") return false;
      const styleId = "ovo-cobrowser-layout-style";
      let style = document.getElementById(styleId);
      if (${reserved} > 0) {
        if (!style) {
          style = document.createElement("style");
          style.id = styleId;
          document.head.appendChild(style);
        }
        style.textContent = "#root { padding-right: ${reserved}px !important; box-sizing: border-box; } body { overflow-x: hidden; }";
      } else if (style) {
        style.remove();
      }
      const resizerId = "ovo-cobrowser-resizer";
      const existingResizer = document.getElementById(resizerId);
      if (${visible ? "true" : "false"} && ${reserved} > 0 && window.ovoDesktop && typeof window.ovoDesktop.cobrowserSetWidth === "function") {
        let handle = existingResizer;
        if (!handle) {
          handle = document.createElement("div");
          handle.id = resizerId;
          handle.title = "Drag to resize Co-Browser";
          handle.style.cssText = "position:fixed;top:0;bottom:0;width:6px;z-index:9999;cursor:col-resize;background:#1e293b;transition:background .12s ease;touch-action:none;";
          handle.addEventListener("pointerenter", () => { if (!handle.dataset.dragging) handle.style.background = "#14b8a6"; });
          handle.addEventListener("pointerleave", () => { if (!handle.dataset.dragging) handle.style.background = "#1e293b"; });
          let rafPending = false;
          let latestPct = 42;
          let overlay = null;
          const cleanupDrag = (ev) => {
            if (!handle.dataset.dragging) return;
            delete handle.dataset.dragging;
            handle.style.background = "#1e293b";
            if (overlay) { overlay.remove(); overlay = null; }
            try { if (ev && ev.pointerId !== undefined) handle.releasePointerCapture(ev.pointerId); } catch {}
          };
          const updateWidth = (clientX) => {
            const w = window.innerWidth || 1;
            const pct = Math.min(80, Math.max(15, ((w - clientX) / w) * 100));
            latestPct = pct;
            if (rafPending) return;
            rafPending = true;
            requestAnimationFrame(() => {
              rafPending = false;
              void window.ovoDesktop.cobrowserSetWidth(latestPct);
            });
          };
          handle.addEventListener("pointerdown", (ev) => {
            if (ev.button !== 0) return;
            ev.preventDefault();
            handle.dataset.dragging = "1";
            handle.style.background = "#2dd4bf";
            overlay = document.createElement("div");
            overlay.style.cssText = "position:fixed;inset:0;z-index:10000;cursor:col-resize;background:transparent;";
            document.body.appendChild(overlay);
            try { handle.setPointerCapture(ev.pointerId); } catch {}
          });
          handle.addEventListener("pointermove", (ev) => {
            if (!handle.dataset.dragging) return;
            updateWidth(ev.clientX);
          });
          handle.addEventListener("pointerup", cleanupDrag);
          handle.addEventListener("pointercancel", cleanupDrag);
          window.addEventListener("blur", () => cleanupDrag(null));
          document.body.appendChild(handle);
        }
        handle.style.right = Math.max(0, ${reserved} - 6) + "px";
      } else if (existingResizer) {
        existingResizer.remove();
      }
      ${launcherScript}
      return true;
    })()`;
  }

  private _ensureLauncherScript(): string {
    return `(() => {
      if (location.protocol === "data:") return false;
      const existing = window.ovoDesktop;
      if (!existing || typeof existing.cobrowserSetVisible !== "function") return false;
      const id = ${JSON.stringify(LAUNCHER_ID)};
      const observerKey = "__ovoCobrowserLauncherObserver";
      const applyTheme = (el) => {
        const isLight = document.documentElement.dataset.theme === "light";
        el.style.background = isLight ? "#ffffff" : "#0e1113";
        el.style.color = isLight ? "#0f172a" : "#f8fafc";
        el.style.boxShadow = isLight ? "0 6px 18px rgba(15,23,42,.12)" : "0 8px 24px rgba(0,0,0,.35)";
      };
      const syncVisibility = () => {
        const el = document.getElementById(id);
        if (!el) return;
        const hasInline = Boolean(document.querySelector('[data-ovo-cobrowser-trigger="1"]'));
        el.style.display = hasInline ? "none" : "flex";
        applyTheme(el);
      };
      let btn = document.getElementById(id);
      if (!btn) {
        btn = document.createElement("button");
        btn.id = id;
        btn.type = "button";
        btn.textContent = "🌐 Browser";
        btn.title = "Open helloovo Co-Browser";
        btn.style.cssText = "position:fixed;right:12px;top:62px;z-index:9998;display:flex;align-items:center;gap:6px;padding:6px 11px;border-radius:8px;border:1px solid #14b8a6;font:600 12px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;cursor:pointer;";
        applyTheme(btn);
        btn.addEventListener("click", () => { window.ovoDesktop.cobrowserSetVisible(true); });
        document.body.appendChild(btn);
      }
      syncVisibility();
      if (!window[observerKey]) {
        let scheduled = false;
        const observer = new MutationObserver(() => {
          if (scheduled) return;
          scheduled = true;
          requestAnimationFrame(() => {
            scheduled = false;
            syncVisibility();
          });
        });
        observer.observe(document.body, { childList: true, subtree: true });
        window[observerKey] = observer;
      }
      return true;
    })()`;
  }

  private _removeLauncherScript(): string {
    return `(() => {
      const observerKey = "__ovoCobrowserLauncherObserver";
      const observer = window[observerKey];
      if (observer && typeof observer.disconnect === "function") {
        observer.disconnect();
        delete window[observerKey];
      }
      const el = document.getElementById(${JSON.stringify(LAUNCHER_ID)});
      if (el) el.remove();
      return true;
    })()`;
  }

  private _ensureToolbarView(): void {
    if (this._isViewAlive(this.toolbarView) || !this.hostWindow || this.hostWindow.isDestroyed()) {
      return;
    }
    this.toolbarView = null;
    this.toolbarAttached = false;
    const view = new WebContentsView({
      webPreferences: {
        ...(this.options.preloadPath ? { preload: this.options.preloadPath } : {}),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    this.toolbarView = view;
    view.webContents.on("before-input-event", (event, input) => {
      if (this.options.onBeforeInputShortcut?.(input)) {
        event.preventDefault();
      }
    });
    void view.webContents.loadURL(buildCobrowserToolbarDataUrl()).catch(() => undefined);
  }

  // -- tabs -----------------------------------------------------------------------

  private _ensurePartitionPermissions(): void {
    if (configuredPartitions.has(this.partition)) return;
    configuredPartitions.add(this.partition);
    const ses = session.fromPartition(this.partition);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
  }

  private _createTab(url: string, afterTabId?: string): Tab {
    this._ensurePartitionPermissions();
    const view = new WebContentsView({
      webPreferences: {
        partition: this.partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    const normalizedUa = normalizeUserAgent(view.webContents.getUserAgent());
    if (normalizedUa) {
      try {
        view.webContents.setUserAgent(normalizedUa);
      } catch {
        // Best effort.
      }
    }
    try {
      view.webContents.debugger.attach("1.3");
    } catch {
      // Already attached; CDP calls surface errors later.
    }
    const initialUrl = url || "about:blank";
    const tab: Tab = {
      id: `tab-${++this.tabSequence}`,
      view,
      attached: false,
      url: initialUrl,
      title: "",
      loading: initialUrl !== "about:blank",
      canGoBack: false,
      canGoForward: false,
      refMap: new Map(),
      lastError: null,
    };
    this._wireTabEvents(tab);
    if (afterTabId) {
      const anchorIndex = this.tabs.findIndex((item) => item.id === afterTabId);
      if (anchorIndex !== -1) this.tabs.splice(anchorIndex + 1, 0, tab);
      else this.tabs.push(tab);
    } else {
      this.tabs.push(tab);
    }
    return tab;
  }

  private _wireTabEvents(tab: Tab): void {
    const wc = tab.view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (isHttpUrl(url)) {
        void this.newTab(url, tab.id).catch(() => undefined);
      }
      return { action: "deny" };
    });
    wc.on("did-navigate", (_event, url) => {
      tab.url = url;
      tab.refMap.clear();
      this._refreshTab(tab);
      this._emitState();
    });
    wc.on("did-navigate-in-page", (_event, url) => {
      tab.url = url;
      this._refreshTab(tab);
      this._emitState();
    });
    wc.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
    wc.on("will-navigate", (event, navUrl) => {
      if (navUrl === "about:blank") return;
      try {
        const parsed = new URL(navUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          event.preventDefault();
        }
      } catch {
        event.preventDefault();
      }
    });
    wc.on("page-title-updated", (_event, title) => {
      if (title) tab.title = title;
      this._refreshTab(tab);
      this._emitState();
    });
    wc.on("did-start-loading", () => {
      tab.loading = true;
      this._refreshTab(tab);
      this._emitState();
    });
    wc.on("did-stop-loading", () => {
      tab.loading = false;
      this._refreshTab(tab);
      this._emitState();
    });
    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      tab.loading = false;
      if (errorCode !== -3) {
        tab.lastError = errorDescription || `load failed (${errorCode}) for ${validatedURL}`;
      }
      this._refreshTab(tab);
      this._emitState();
    });
    wc.on("before-input-event", (event, input) => {
      if (this.options.onBeforeInputShortcut?.(input)) {
        event.preventDefault();
        return;
      }
      if (
        this.agentDispatchDepth === 0 &&
        this.visible &&
        this.lock.state === "cooperative" &&
        (input.type === "mouseDown" ||
          (input.type === "keyDown" && !isBareModifier(input.key)))
      ) {
        this.takeover("human_input", "Human input detected in the co-browser; agent paused");
      }
    });
    wc.on("context-menu", (_event, params) => {
      this._showContextMenu(tab, params);
    });
    wc.debugger.on("message", (_event, method: string, params: unknown) => {
      if (method === "Overlay.inspectNodeRequested") {
        const backendNodeId = (params as { backendNodeId?: unknown } | undefined)?.backendNodeId;
        if (typeof backendNodeId === "number" && Number.isFinite(backendNodeId)) {
          void this._handleInspectNodePicked(tab, backendNodeId);
        }
        return;
      }
      if (method === "Overlay.inspectModeCanceled") {
        if (this._inspectActive && this._inspectTabId === tab.id) {
          this._inspectActive = false;
          this._inspectTabId = null;
          this._emitState();
        }
      }
    });
  }

  private _showContextMenu(tab: Tab, params: ContextMenuParams): void {
    const wc = tab.view.webContents;
    const selection = (params.selectionText ?? "").trim();
    const template: MenuItemConstructorOptions[] = [];
    if (selection) {
      template.push({
        label: "Send selection to helloovo",
        click: () => {
          this.options.onContextToChat?.({
            kind: "selection",
            url: wc.getURL() || tab.url,
            title: wc.getTitle() || tab.title,
            text: selection,
          });
        },
      });
    }
    template.push({
      label: "Send current page to helloovo",
      click: () => {
        void this._sendPageContext(tab, "page").catch(() => undefined);
      },
    });
    if (selection) {
      template.push({
        label: "Copy",
        click: () => {
          try {
            wc.copy();
          } catch {
            // clipboard unavailable
          }
        },
      });
    }
    template.push(
      {
        label: "Back",
        enabled: tab.canGoBack,
        click: () => this._goBackTab(tab),
      },
      {
        label: "Forward",
        enabled: tab.canGoForward,
        click: () => this._goForwardTab(tab),
      },
      {
        label: "Reload",
        click: () => {
          try {
            wc.reload();
          } catch {
            // best effort
          }
        },
      },
    );
    if (params.linkURL && isHttpUrl(params.linkURL)) {
      const linkUrl = params.linkURL;
      template.push(
        { type: "separator" },
        {
          label: "Open link in new tab",
          click: () => {
            void this.newTab(linkUrl, tab.id).catch(() => undefined);
          },
        },
        {
          label: "Open link in system browser",
          click: () => this._openExternal(linkUrl),
        },
      );
    }
    template.push(
      { type: "separator" },
      {
        label: "Open page in system browser",
        click: () => this._openExternal(wc.getURL() || tab.url),
      },
    );
    const menu = Menu.buildFromTemplate(template);
    if (this.hostWindow && !this.hostWindow.isDestroyed()) {
      menu.popup({ window: this.hostWindow });
    } else {
      menu.popup();
    }
  }

  async newTab(url = "about:blank", afterTabId?: string): Promise<Tab> {
    let targetUrl = url || "about:blank";
    if (targetUrl !== "about:blank") {
      const normalized = normalizeNavigableUrl(targetUrl);
      if (!normalized) throw new Error("only http/https URLs are allowed");
      targetUrl = normalized;
    }
    const tab = this._createTab(targetUrl, afterTabId);
    this._activateTabObject(tab);
    if (targetUrl !== "about:blank") {
      const result = await this._loadUrlInTab(tab, targetUrl);
      if (!result.ok) tab.lastError = result.error?.message ?? "navigation failed";
      await this._waitForPageReady(tab, PAGE_READY_TIMEOUT_MS);
    } else {
      this._refreshTab(tab);
    }
    this._relayout();
    this._emitState();
    return tab;
  }

  private _detachView(tab: Tab): void {
    if (tab.attached && this.hostWindow && !this.hostWindow.isDestroyed()) {
      try {
        this.hostWindow.contentView.removeChildView(tab.view);
      } catch {
        // already detached
      }
    }
    tab.attached = false;
  }

  private _activeTab(): Tab | null {
    return this.tabs.find((tab) => tab.id === this.activeTabId) ?? null;
  }

  private _activateTabObject(tab: Tab): void {
    const previous = this._activeTab();
    for (const other of this.tabs) {
      if (other !== tab) this._detachView(other);
    }
    this.activeTabId = tab.id;
    if (previous && previous !== tab) this._resetInspectFor(previous);
    this._relayout();
    this._emitState();
  }

  activateTab(tabId: string): boolean {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return false;
    if (this.activeTabId !== tabId) this._activateTabObject(tab);
    else {
      this._relayout();
      this._emitState();
    }
    return true;
  }

  getTabs(): CoBrowserTabInfo[] {
    return this.tabs.map((tab) => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      active: tab.id === this.activeTabId,
      loading: tab.loading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
    }));
  }

  getState(): CoBrowserState {
    return {
      visible: this.visible,
      widthPercent: this.widthPercent,
      takeover: this.lock.state,
      takeoverReason: this.lock.reason,
      takeoverDetail: this.lock.detail,
      agentLabel: this.agentLabel,
      tabs: this.getTabs(),
      activeTabId: this.activeTabId,
      inspectActive: this._inspectActive,
    };
  }

  private _refreshTab(tab: Tab): void {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    const currentUrl = wc.getURL();
    if (currentUrl) tab.url = currentUrl;
    const title = wc.getTitle();
    if (tab.url === "about:blank") {
      tab.title = title && title !== "about:blank" ? title : "";
    } else if (title) {
      tab.title = title;
    }
    tab.loading = wc.isLoading();
    try {
      tab.canGoBack = wc.navigationHistory.canGoBack();
      tab.canGoForward = wc.navigationHistory.canGoForward();
    } catch {
      tab.canGoBack = false;
      tab.canGoForward = false;
    }
  }

  private _loadUrlInTab(
    tab: Tab,
    url: string,
  ): Promise<{ ok: boolean; error?: { code: string; message: string } }> {
    const wc = tab.view.webContents;
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (ok: boolean, message?: string): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        wc.removeListener("did-stop-loading", onStop);
        wc.removeListener("did-fail-load", onFail);
        this._refreshTab(tab);
        this._emitState();
        if (ok) resolve({ ok: true });
        else {
          resolve({
            ok: false,
            error: { code: "navigation_failed", message: message ?? "navigation failed" },
          });
        }
      };
      const onStop = (): void => finish(true);
      const onFail = (
        _event: Electron.Event,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ): void => {
        if (!isMainFrame) return;
        if (errorCode === -3) {
          finish(true);
          return;
        }
        finish(false, errorDescription || `load failed (${errorCode}) for ${validatedURL}`);
      };
      wc.on("did-stop-loading", onStop);
      wc.on("did-fail-load", onFail);
      timer = setTimeout(() => {
        finish(false, `navigation timed out after ${NAVIGATION_TIMEOUT_MS}ms`);
      }, NAVIGATION_TIMEOUT_MS);
      tab.loading = true;
      void wc.loadURL(url).catch((error: unknown) => {
        finish(false, error instanceof Error ? error.message : String(error));
      });
    });
  }

  /**
   * Explicitly wait until loading has stopped AND document.readyState is
   * complete. Run after navigate/click and before snapshot/inspection.
   */
  private async _waitForPageReady(tab: Tab, timeoutMs = PAGE_READY_TIMEOUT_MS): Promise<boolean> {
    const startedAt = Date.now();
    for (;;) {
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) return false;
      if (!wc.isLoading()) {
        try {
          const ready = await wc.executeJavaScript(
            'document.readyState === "complete"',
            true,
          );
          if (ready === true) {
            this._refreshTab(tab);
            return true;
          }
        } catch {
          // Navigation may still be swapping execution contexts.
        }
      }
      if (Date.now() - startedAt >= timeoutMs) {
        this._refreshTab(tab);
        return false;
      }
      await sleep(60);
    }
  }

  async navigateTab(url: string): Promise<void> {
    const normalized = normalizeNavigableUrl(url);
    if (!normalized) throw new Error("only http/https URLs are allowed");
    let tab = this._activeTab();
    if (!tab) {
      tab = await this.newTab(normalized);
      return;
    }
    tab.lastError = null;
    const result = await this._loadUrlInTab(tab, normalized);
    if (!result.ok) tab.lastError = result.error?.message ?? "navigation failed";
    await this._waitForPageReady(tab, PAGE_READY_TIMEOUT_MS);
    this._emitState();
  }

  private _goBackTab(tab: Tab): void {
    try {
      if (tab.view.webContents.navigationHistory.canGoBack()) {
        tab.view.webContents.navigationHistory.goBack();
      }
    } catch {
      // best effort
    }
  }

  private _goForwardTab(tab: Tab): void {
    try {
      if (tab.view.webContents.navigationHistory.canGoForward()) {
        tab.view.webContents.navigationHistory.goForward();
      }
    } catch {
      // best effort
    }
  }

  goBack(): void {
    const tab = this._activeTab();
    if (tab) this._goBackTab(tab);
  }

  goForward(): void {
    const tab = this._activeTab();
    if (tab) this._goForwardTab(tab);
  }

  reload(): void {
    const tab = this._activeTab();
    if (!tab) return;
    try {
      tab.view.webContents.reload();
    } catch {
      // best effort
    }
  }

  closeTab(tabId: string): boolean {
    const index = this.tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1) return false;
    const wasActive = this.activeTabId === tabId;
    const [closed] = this.tabs.splice(index, 1);
    if (closed) {
      this._detachView(closed);
      if (this._inspectTabId === closed.id) {
        this._inspectTabId = null;
        this._inspectActive = false;
      }
      try {
        closed.view.webContents.close();
      } catch {
        // already closed
      }
    }
    if (wasActive) {
      const next = this.tabs[index] ?? this.tabs[index - 1] ?? null;
      this.activeTabId = next?.id ?? null;
      if (next) {
        for (const other of this.tabs) {
          if (other !== next) this._detachView(other);
        }
      }
      this._relayout();
    }
    if (this.tabs.length === 0) {
      this.visible = false;
      this._inspectActive = false;
      this._inspectTabId = null;
      this.options.onVisibilityChange?.(false);
      this._relayout();
    }
    this._emitState();
    return true;
  }

  // -- native CDP element picker ---------------------------------------------------

  async startInspect(): Promise<void> {
    const tab = this._activeTab();
    if (!tab) throw new Error("co-browser has no active tab");
    const view = tab.view;
    try {
      await startInspect((method, params) => this._sendCommand(view, method, params));
    } catch (error) {
      this._inspectActive = false;
      this._emitState();
      throw error;
    }
    this._inspectTabId = tab.id;
    this._inspectActive = true;
    this._emitState();
  }

  async cancelInspect(): Promise<void> {
    const tab = this._inspectTab();
    this._inspectActive = false;
    this._inspectTabId = null;
    if (tab) await this._clearInspectOn(tab);
    this._emitState();
  }

  async clearInspectHighlight(): Promise<void> {
    await this.cancelInspect();
  }

  private _inspectTab(): Tab | null {
    return this.tabs.find((tab) => tab.id === this._inspectTabId) ?? null;
  }

  private async _clearInspectOn(tab: Tab): Promise<void> {
    try {
      if (tab.view.webContents.isDestroyed()) return;
      await clearInspect((method, params) => this._sendCommand(tab.view, method, params));
    } catch {
      // best effort
    }
  }

  private _resetInspectFor(tab: Tab | null): void {
    if (!tab || this._inspectTabId !== tab.id) return;
    this._inspectActive = false;
    this._inspectTabId = null;
    void this._clearInspectOn(tab);
  }

  private async _handleInspectNodePicked(tab: Tab, backendNodeId: number): Promise<void> {
    if (tab.id !== this.activeTabId) return;
    this.inspectSequence += 1;
    try {
      const element = await inspectNodeToElement({
        sendCdp: (method, params) => this._sendCommand(tab.view, method, params),
        backendNodeId,
        tabId: tab.id,
        eref: `@e${this.inspectSequence}`,
        url: tab.view.webContents.getURL() || tab.url,
        title: tab.view.webContents.getTitle() || tab.title,
      });
      this._inspectTabId = tab.id;
      this.options.onElementPicked?.(element);
    } finally {
      this._inspectActive = false;
      this._emitState();
    }
  }

  private _openExternal(url: string): void {
    if (!isHttpUrl(url)) return;
    if (this.options.openExternalUrl) {
      try {
        void Promise.resolve(this.options.openExternalUrl(url)).catch(() => undefined);
      } catch {
        // best effort
      }
      return;
    }
    void shell.openExternal(url).catch(() => undefined);
  }

  openInSystemBrowser(): void {
    const tab = this._activeTab();
    if (!tab) return;
    this._openExternal(tab.view.webContents.getURL() || tab.url);
  }

  // -- takeover / kill-switch lock --------------------------------------------------

  takeover(reason: TakeoverReason = "manual", detail?: string): TakeoverState {
    const state = this.lock.takeover(reason, detail);
    this._clearOverlayBestEffort();
    this._setAgentLabel(null);
    this.options.onTakeoverChange?.(state);
    this._emitState();
    return state;
  }

  pauseByUser(detail = "Paused by user"): CoBrowserState {
    this.takeover("paused", detail);
    return this.getState();
  }

  stopByUser(): CoBrowserState {
    this.takeover("stopped", "Stopped by user — agent actions are blocked");
    return this.getState();
  }

  handBack(): { url: string; title: string } | null {
    const state = this.lock.handBack();
    this._clearOverlayBestEffort();
    this.options.onTakeoverChange?.(state);
    const active = this._activeTab();
    if (!active) {
      this._emitState();
      return null;
    }
    active.refMap.clear();
    this._refreshTab(active);
    this._emitState();
    return { url: active.url, title: active.title };
  }

  private _clearOverlayBestEffort(): void {
    for (const tab of this.tabs) {
      try {
        if (tab.view.webContents.isDestroyed()) continue;
        void tab.view.webContents
          .executeJavaScript(buildClearOverlayExpression(), true)
          .catch(() => undefined);
      } catch {
        // view destroyed
      }
    }
  }

  private async _showOverlay(tab: Tab, params: OverlayShowParams): Promise<void> {
    try {
      await tab.view.webContents.executeJavaScript(buildShowOverlayExpression(params), true);
    } catch {
      // Overlay is best effort.
    }
  }

  private _setAgentLabel(label: string | null): void {
    if (this.agentLabel === label) return;
    this.agentLabel = label;
    this.options.onAgentAction?.(label);
    this._emitState();
  }

  private _emitState(): void {
    this.options.onStateChange?.(this.getState());
  }

  // -- context extraction / send-to-chat ----------------------------------------------

  private async _extractPageContext(tab: Tab): Promise<ExtractedPageContext | null> {
    try {
      const raw = await tab.view.webContents.executeJavaScript(
        buildExtractPageContextExpression(),
        true,
      );
      if (!raw || typeof raw !== "object") return null;
      const record = raw as Record<string, unknown>;
      return {
        url: typeof record.url === "string" && record.url ? record.url : tab.url,
        title: typeof record.title === "string" && record.title ? record.title : tab.title,
        selection: typeof record.selection === "string" ? record.selection : "",
        excerpt: typeof record.excerpt === "string" ? record.excerpt : "",
        hasPasswordField: Boolean(record.hasPasswordField),
      };
    } catch {
      return null;
    }
  }

  private async _sendPageContext(
    tab: Tab,
    kind: "page" | "selection",
    selectedText?: string,
  ): Promise<boolean> {
    const ctx = await this._extractPageContext(tab);
    const url = ctx?.url || tab.url;
    const title = ctx?.title || tab.title;
    const text =
      kind === "selection"
        ? (selectedText ?? ctx?.selection ?? "").trim()
        : (ctx?.excerpt ?? "").trim();
    this.options.onContextToChat?.({ kind, url, title, text });
    return true;
  }

  async sendActiveContextToChat(
    kind: "page" | "selection" = "page",
    selectedText?: string,
  ): Promise<boolean> {
    const tab = this._activeTab();
    if (!tab) return false;
    try {
      return await this._sendPageContext(tab, kind, selectedText);
    } catch {
      return false;
    }
  }

  // -- Browser/MCP action entry point ------------------------------------------------

  async action(action: string, payload: Record<string, unknown> = {}): Promise<CobrowserActionResult> {
    const guard = this.lock.guard();
    if (!guard.allowed) {
      return {
        ok: false,
        result: {
          human_takeover_active: true,
          takeover_reason: this.lock.reason,
          takeover_detail: this.lock.detail,
        },
        error: {
          code: guard.reason?.code ?? "human_takeover_active",
          message: guard.reason?.message ?? "human takeover active",
        },
      };
    }
    if (!isCobrowserAction(action)) {
      return {
        ok: false,
        result: {},
        error: { code: "unknown_action", message: `unknown co-browser action '${action}'` },
      };
    }
    const requestedTabId = typeof payload.tabId === "string" ? payload.tabId : "";
    if (requestedTabId && action !== "tabs.open" && action !== "tabs.close" && !this.activateTab(requestedTabId)) {
      return {
        ok: false,
        result: { action },
        error: { code: "tab_not_found", message: `tab '${requestedTabId}' not found` },
      };
    }
    switch (action) {
      case "open":
      case "navigate":
        return await this._handleNavigateAction(action, payload);
      case "snapshot":
        return await this._handleSnapshotAction(payload);
      case "click":
        return await this._handleClickAction(payload);
      case "type":
      case "press":
      case "scroll":
        return await this._handleSimpleAction(action, payload);
      case "screenshot":
        return await this._handleScreenshot(payload);
      case "wait":
        return await this._handleConditionalWait(payload);
      case "evaluate":
        return await this._handleEvaluate(payload);
      case "tabs.list":
      case "tabs.open":
      case "tabs.close":
        return await this._runManagerLevel(action, payload);
      default: {
        const plan = planAction(action, payload);
        if (plan.managerLevel) return await this._runManagerLevel(action, payload);
        const active = this._activeTab();
        if (!active) {
          return { ok: false, result: {}, error: { code: "no_active_tab", message: "co-browser has no active tab" } };
        }
        try {
          const lastResult = await this._dispatchCommands(active.view, plan.commands);
          return this._shapeResult(action, payload, lastResult);
        } catch (error) {
          return {
            ok: false,
            result: {},
            error: { code: "cdp_error", message: error instanceof Error ? error.message : String(error) },
          };
        }
      }
    }
  }

  private async _sendCommand(
    view: WebContentsView,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = (await view.webContents.debugger.sendCommand(method, params)) as
      | Record<string, unknown>
      | undefined;
    return result ?? {};
  }

  private async _dispatchCommands(
    view: WebContentsView,
    commands: CdpCommand[],
  ): Promise<Record<string, unknown>> {
    let lastResult: Record<string, unknown> = {};
    this.agentDispatchDepth += 1;
    try {
      for (const command of commands) {
        lastResult = await this._sendCommand(view, command.method, command.params);
      }
    } finally {
      this.agentDispatchDepth -= 1;
    }
    return lastResult;
  }

  private async _handleNavigateAction(
    action: "open" | "navigate",
    payload: Record<string, unknown>,
  ): Promise<CobrowserActionResult> {
    const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
    const normalized = normalizeNavigableUrl(rawUrl);
    if (!normalized) {
      return {
        ok: false,
        result: { action, url: rawUrl },
        error: { code: "invalid_url", message: "only http/https URLs are allowed" },
      };
    }
    if (!this.visible) this.setVisible(true);
    let tab = this._activeTab();
    if (!tab) tab = await this.newTab("about:blank");
    tab.lastError = null;
    const outcome = await this._loadUrlInTab(tab, normalized);
    if (!outcome.ok) {
      return {
        ok: false,
        result: { action, url: normalized },
        error: outcome.error ?? { code: "navigation_failed", message: "navigation failed" },
      };
    }
    const ready = await this._waitForPageReady(tab, PAGE_READY_TIMEOUT_MS);
    this._refreshTab(tab);
    const navResult: Record<string, unknown> = {
      action,
      tabId: tab.id,
      url: normalized,
      finalUrl: tab.url,
      title: tab.title,
      navigated: true,
      page_ready: ready,
    };
    const ctx = await this._extractPageContext(tab);
    if (ctx) {
      const sensitive = detectSensitivePage({
        url: ctx.url || tab.url,
        title: ctx.title || tab.title,
        textSnippet: `${ctx.selection}\n${ctx.excerpt}`,
        hasPasswordField: ctx.hasPasswordField,
      });
      if (sensitive.triggered && sensitive.kind) {
        this.takeover(sensitive.kind, sensitive.reason);
        navResult.takeover_triggered = true;
        navResult.takeover_kind = sensitive.kind;
        navResult.takeover_reason = sensitive.reason;
      }
    }
    this._emitState();
    return { ok: true, result: navResult };
  }

  private async _handleSnapshotAction(payload: Record<string, unknown>): Promise<CobrowserActionResult> {
    const tab = this._activeTab();
    if (!tab) {
      return { ok: false, result: {}, error: { code: "no_active_tab", message: "co-browser has no active tab" } };
    }
    await this._waitForPageReady(tab, PAGE_READY_TIMEOUT_MS);
    const view = tab.view;
    try {
      await this._sendCommand(view, "Accessibility.enable");
      const axResult = await this._sendCommand(view, "Accessibility.getFullAXTree");
      const originalNodes = Array.isArray((axResult as { nodes?: unknown }).nodes)
        ? ((axResult as { nodes?: unknown[] }).nodes?.length ?? 0)
        : 0;
      const maxNodes =
        typeof payload.maxNodes === "number" && Number.isFinite(payload.maxNodes)
          ? Math.min(500, Math.max(1, Math.trunc(payload.maxNodes)))
          : undefined;
      const interactive = payload.interactive === true;
      const tree = condenseAxTree(axResult, maxNodes, { interactive });

      // Enrich nodes with bounding boxes so the LLM knows exact click points.
      let enriched = 0;
      for (const node of tree) {
        if (enriched >= MAX_ENRICHED_NODES) break;
        if (node.backendDOMNodeId === undefined) continue;
        enriched += 1;
        try {
          const boxResult = await this._sendCommand(view, "DOM.getBoxModel", {
            backendNodeId: node.backendDOMNodeId,
          });
          const bounds = boxModelToBounds(boxResult);
          if (bounds) node.bounds = bounds;
        } catch {
          // Offscreen/detached/non-box node: keep snapshot going.
        }
      }

      tab.refMap.clear();
      for (const node of tree) {
        const entry: RefEntry = {};
        if (node.backendDOMNodeId !== undefined) entry.backendDOMNodeId = node.backendDOMNodeId;
        if (node.role !== undefined) entry.role = node.role;
        if (node.name !== undefined) entry.name = node.name;
        if (node.bounds !== undefined) entry.bounds = node.bounds;
        tab.refMap.set(node.ref, entry);
      }

      const result: Record<string, unknown> = {
        action: "snapshot",
        tree,
        nodeCount: originalNodes,
        refCount: tree.length,
        enrichedCount: enriched,
        url: tab.url,
        title: tab.title,
      };

      const ctx = await this._extractPageContext(tab);
      if (ctx) {
        const sensitive = detectSensitivePage({
          url: ctx.url || tab.url,
          title: ctx.title || tab.title,
          textSnippet: `${ctx.selection}\n${ctx.excerpt}`,
          hasPasswordField: ctx.hasPasswordField,
        });
        if (sensitive.triggered && sensitive.kind) {
          this.takeover(sensitive.kind, sensitive.reason);
          result.takeover_triggered = true;
          result.takeover_kind = sensitive.kind;
          result.takeover_reason = sensitive.reason;
        }
      }
      this._refreshTab(tab);
      this._emitState();
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        result: {},
        error: { code: "cdp_error", message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  private async _handleClickAction(payload: Record<string, unknown>): Promise<CobrowserActionResult> {
    const tab = this._activeTab();
    if (!tab) {
      return { ok: false, result: {}, error: { code: "no_active_tab", message: "co-browser has no active tab" } };
    }
    const view = tab.view;
    const ref = parseRefFromPayload(payload);
    if (ref) {
      const entry = tab.refMap.get(ref);
      if (!entry) {
        return {
          ok: false,
          result: { action: "click", ref },
          error: { code: "ref_not_found", message: "ref not found; take a fresh snapshot first" },
        };
      }
      let bounds = entry.bounds;
      if (entry.backendDOMNodeId !== undefined) {
        try {
          await this._sendCommand(view, "DOM.scrollIntoViewIfNeeded", {
            backendNodeId: entry.backendDOMNodeId,
          });
        } catch {
          // node may already be visible
        }
        try {
          const boxResult = await this._sendCommand(view, "DOM.getBoxModel", {
            backendNodeId: entry.backendDOMNodeId,
          });
          const fresh = boxModelToBounds(boxResult);
          if (fresh) {
            bounds = fresh;
            entry.bounds = fresh;
          }
        } catch {
          // fall back to cached bounds
        }
      }
      if (!bounds) {
        return {
          ok: false,
          result: { action: "click", ref },
          error: { code: "element_not_visible", message: "element has no visible bounds; take a fresh snapshot" },
        };
      }
      const cx = bounds.x + bounds.width / 2;
      const cy = bounds.y + bounds.height / 2;
      const targetName = entry.name || entry.role || ref;
      this._setAgentLabel(`Clicking ${targetName}`);
      try {
        await this._showOverlay(tab, { label: `Clicking ${targetName}`, box: bounds, point: { x: cx, y: cy } });
        await sleep(CLICK_PREVIEW_MS);
        const recheck = this.lock.guard();
        if (!recheck.allowed) {
          return {
            ok: false,
            result: {
              human_takeover_active: true,
              takeover_reason: this.lock.reason,
              takeover_detail: this.lock.detail,
            },
            error: {
              code: recheck.reason?.code ?? "human_takeover_active",
              message: recheck.reason?.message ?? "human takeover active",
            },
          };
        }
        await this._dispatchCommands(view, [
          {
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 },
          },
          {
            method: "Input.dispatchMouseEvent",
            params: { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 },
          },
        ]);
        await sleep(120);
        const ready = await this._waitForPageReady(tab, PAGE_READY_TIMEOUT_MS);
        this._refreshTab(tab);
        return {
          ok: true,
          result: {
            action: "click",
            ref,
            x: cx,
            y: cy,
            clicked: true,
            page_ready: ready,
            url: tab.url,
            title: tab.title,
            target: { role: entry.role ?? null, name: entry.name ?? null },
          },
        };
      } catch (error) {
        return {
          ok: false,
          result: { action: "click", ref },
          error: { code: "cdp_error", message: error instanceof Error ? error.message : String(error) },
        };
      } finally {
        this._setAgentLabel(null);
      }
    }
    const x = typeof payload.x === "number" && Number.isFinite(payload.x) ? payload.x : undefined;
    const y = typeof payload.y === "number" && Number.isFinite(payload.y) ? payload.y : undefined;
    if (x === undefined || y === undefined) {
      return {
        ok: false,
        result: { action: "click" },
        error: { code: "invalid_click", message: "click requires ref (e.g. e12) or x/y coordinates" },
      };
    }
    this._setAgentLabel("Clicking");
    try {
      await this._showOverlay(tab, { label: "Clicking", point: { x, y } });
      await this._dispatchCommands(view, [
        {
          method: "Input.dispatchMouseEvent",
          params: { type: "mousePressed", x, y, button: "left", clickCount: 1 },
        },
        {
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
        },
      ]);
      await sleep(120);
      const ready = await this._waitForPageReady(tab, PAGE_READY_TIMEOUT_MS);
      this._refreshTab(tab);
      return { ok: true, result: { action: "click", x, y, clicked: true, page_ready: ready, url: tab.url, title: tab.title } };
    } catch (error) {
      return {
        ok: false,
        result: { action: "click" },
        error: { code: "cdp_error", message: error instanceof Error ? error.message : String(error) },
      };
    } finally {
      this._setAgentLabel(null);
    }
  }

  private async _handleSimpleAction(
    action: "type" | "press" | "scroll",
    payload: Record<string, unknown>,
  ): Promise<CobrowserActionResult> {
    const tab = this._activeTab();
    if (!tab) {
      return { ok: false, result: {}, error: { code: "no_active_tab", message: "co-browser has no active tab" } };
    }
    const label = action === "type" ? "Typing" : action === "press" ? "Pressing key" : "Scrolling";
    const plan = planAction(action, payload);
    this._setAgentLabel(label);
    try {
      if (payload.ref && action === "type") {
        // Optional convenience: focus the referenced element before typing.
        const ref = parseRefFromPayload(payload);
        const entry = ref ? tab.refMap.get(ref) : undefined;
        if (entry?.bounds) {
          const cx = entry.bounds.x + entry.bounds.width / 2;
          const cy = entry.bounds.y + entry.bounds.height / 2;
          await this._dispatchCommands(tab.view, [
            { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 } },
            { method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 } },
          ]);
        }
      }
      await this._showOverlay(tab, { label });
      const lastResult = await this._dispatchCommands(tab.view, plan.commands);
      return this._shapeResult(action, payload, lastResult);
    } catch (error) {
      return {
        ok: false,
        result: {},
        error: { code: "cdp_error", message: error instanceof Error ? error.message : String(error) },
      };
    } finally {
      this._setAgentLabel(null);
    }
  }

  private _evaluateJson(
    view: WebContentsView,
    expression: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`evaluate timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    const evaluation = this._sendCommand(view, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: timeoutMs,
    });
    return Promise.race([evaluation, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private async _handleEvaluate(payload: Record<string, unknown>): Promise<CobrowserActionResult> {
    const tab = this._activeTab();
    if (!tab) {
      return { ok: false, result: {}, error: { code: "no_active_tab", message: "co-browser has no active tab" } };
    }
    const script = typeof payload.script === "string" ? payload.script : "";
    if (!script.trim()) {
      return {
        ok: false,
        result: { action: "evaluate" },
        error: { code: "invalid_script", message: "evaluate requires a non-empty 'script'" },
      };
    }
    if (script.length > MAX_EVALUATE_SCRIPT_CHARS) {
      return {
        ok: false,
        result: { action: "evaluate" },
        error: { code: "script_too_large", message: `script is ${script.length} characters; the limit is ${MAX_EVALUATE_SCRIPT_CHARS}` },
      };
    }
    this._refreshTab(tab);
    const context = { url: tab.url, title: tab.title };
    try {
      const response = await this._evaluateJson(tab.view, wrapEvaluateExpression(script), EVALUATE_TIMEOUT_MS);
      const failure = evaluateException(response.exceptionDetails);
      if (failure !== null) return { ok: true, result: { ok: false, error: failure, ...context } };
      const remote = (response.result ?? {}) as { type?: string; value?: unknown };
      const { value, truncated } = truncateEvaluateValue(
        remote.type === "undefined" ? null : remote.value,
        MAX_EVALUATE_RESULT_BYTES,
      );
      return { ok: true, result: { ok: true, value, truncated, ...context } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const timedOut = message.startsWith("evaluate timed out");
      return {
        ok: true,
        result: {
          ok: false,
          error: { code: timedOut ? "evaluate_timeout" : "evaluate_error", message },
          ...context,
        },
      };
    }
  }

  private async _handleConditionalWait(payload: Record<string, unknown>): Promise<CobrowserActionResult> {
    const selector = payloadString(payload.selector);
    const text = payloadString(payload.wait_text) || payloadString(payload.text);
    const url = payloadString(payload.wait_url) || payloadString(payload.url);
    const hasCondition = selector !== "" || text !== "" || url !== "";
    const requestedMs = typeof payload.ms === "number" && Number.isFinite(payload.ms) ? payload.ms : undefined;
    if (!hasCondition && requestedMs !== undefined) {
      const ms = Math.min(requestedMs, MAX_WAIT_MS);
      await sleep(ms);
      return { ok: true, result: { waited: ms } };
    }
    const tab = this._activeTab();
    if (!tab) {
      return { ok: false, result: {}, error: { code: "no_active_tab", message: "co-browser has no active tab" } };
    }
    const view = tab.view;
    const budgetMs = Math.min(requestedMs ?? DEFAULT_WAIT_MS, MAX_WAIT_MS);
    const condition = hasCondition
      ? [selector && `selector:${selector}`, text && `text:${text}`, url && `url:${url}`].filter(Boolean).join(" + ")
      : "load";
    const expression = hasCondition ? buildWaitConditionExpression({ selector, text, url }) : LOAD_CONDITION_EXPRESSION;
    if (selector) {
      let definitivelyInvalid = false;
      try {
        const validity = await this._evaluateJson(view, buildSelectorValidityExpression(selector), 2_000);
        definitivelyInvalid = remoteBoolean(validity) === false;
      } catch {
        definitivelyInvalid = false;
      }
      if (definitivelyInvalid) {
        return {
          ok: false,
          result: { action: "wait", condition },
          error: { code: "invalid_selector", message: `invalid CSS selector: '${selector}'` },
        };
      }
    }
    const startedAt = Date.now();
    let met = false;
    for (;;) {
      try {
        met = remoteBoolean(await this._evaluateJson(view, expression, 2_000)) === true;
      } catch {
        met = false;
      }
      if (met) break;
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= budgetMs) break;
      await sleep(Math.min(CONDITION_POLL_INTERVAL_MS, budgetMs - elapsedMs));
    }
    const elapsedMs = Date.now() - startedAt;
    this._refreshTab(tab);
    return {
      ok: true,
      result: {
        action: "wait",
        condition,
        met,
        elapsedMs,
        waited: elapsedMs,
        url: tab.url,
        title: tab.title,
      },
    };
  }

  private async _handleScreenshot(payload: Record<string, unknown>): Promise<CobrowserActionResult> {
    const tab = this._activeTab();
    if (!tab) {
      return { ok: false, result: {}, error: { code: "no_active_tab", message: "co-browser has no active tab" } };
    }
    const view = tab.view;
    const capture = async (params: Record<string, unknown>): Promise<string> => {
      const last = await this._dispatchCommands(view, [{ method: "Page.captureScreenshot", params }]);
      return typeof last.data === "string" ? last.data : "";
    };
    const requestedQuality =
      typeof payload.quality === "number" && Number.isFinite(payload.quality)
        ? Math.min(100, Math.max(1, Math.round(payload.quality)))
        : undefined;
    const jpegParams = (quality: number): Record<string, unknown> =>
      planAction("screenshot", { quality }).commands[0]?.params ?? { format: "jpeg", quality };
    let format: "jpeg" | "png" = "jpeg";
    let data = "";
    try {
      data = await capture(jpegParams(requestedQuality ?? SCREENSHOT_QUALITY));
      if (data.length > MAX_SCREENSHOT_BASE64_CHARS && requestedQuality === undefined) {
        data = await capture(jpegParams(SCREENSHOT_QUALITY_LARGE));
      }
    } catch {
      try {
        data = await capture({ format: "png" });
        format = "png";
      } catch (pngError) {
        return {
          ok: false,
          result: { action: "screenshot" },
          error: { code: "cdp_error", message: pngError instanceof Error ? pngError.message : String(pngError) },
        };
      }
    }
    if (!data) {
      return {
        ok: false,
        result: { action: "screenshot" },
        error: { code: "screenshot_failed", message: "Page.captureScreenshot returned no image data" },
      };
    }
    this._refreshTab(tab);
    const bounds = view.getBounds();
    const bytes = Buffer.from(data, "base64").byteLength;
    const result: Record<string, unknown> = {
      action: "screenshot",
      data,
      mime: format === "png" ? "image/png" : "image/jpeg",
      format,
      bytes,
      byteLength: bytes,
      base64Length: data.length,
      url: tab.url,
      title: tab.title,
    };
    if (Number.isFinite(bounds.width) && Number.isFinite(bounds.height)) {
      result.width = Math.round(bounds.width);
      result.height = Math.round(bounds.height);
    }
    return { ok: true, result };
  }

  private async _runManagerLevel(
    action: CobrowserAction,
    payload: Record<string, unknown>,
  ): Promise<CobrowserActionResult> {
    switch (action) {
      case "tabs.list": {
        const includeDetails = payload.includeDetails !== false;
        const tabs = this.getTabs();
        return {
          ok: true,
          result: {
            activeTabId: this.activeTabId,
            tabs: includeDetails
              ? tabs
              : tabs.map((tab) => ({ id: tab.id, title: tab.title, active: tab.active, loading: tab.loading })),
          },
        };
      }
      case "tabs.open": {
        if (!this.visible) this.setVisible(true);
        const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
        let url = "about:blank";
        if (rawUrl && rawUrl !== "about:blank") {
          const normalized = normalizeNavigableUrl(rawUrl);
          if (!normalized) {
            return { ok: false, result: { action }, error: { code: "invalid_url", message: "only http/https URLs are allowed" } };
          }
          url = normalized;
        }
        const anchor = this.activeTabId ?? undefined;
        const tab = await this.newTab(url, anchor);
        return { ok: true, result: { id: tab.id, url: tab.url, activeTabId: this.activeTabId } };
      }
      case "tabs.close": {
        const targetId = typeof payload.tabId === "string" ? payload.tabId : this.activeTabId;
        if (!targetId) {
          return { ok: false, result: {}, error: { code: "tab_not_found", message: "no tab to close" } };
        }
        if (!this.closeTab(targetId)) {
          return { ok: false, result: {}, error: { code: "tab_not_found", message: `tab '${targetId}' not found` } };
        }
        return { ok: true, result: { closed: targetId, activeTabId: this.activeTabId } };
      }
      case "wait": {
        const ms = typeof payload.ms === "number" ? Math.min(payload.ms, MAX_WAIT_MS) : 500;
        await sleep(ms);
        return { ok: true, result: { waited: ms } };
      }
      default:
        return { ok: false, result: {}, error: { code: "unknown_action", message: `unknown action '${action}'` } };
    }
  }

  private _shapeResult(
    action: CobrowserAction,
    payload: Record<string, unknown>,
    cdpResult: Record<string, unknown>,
  ): CobrowserActionResult {
    switch (action) {
      case "open":
      case "navigate":
        return { ok: true, result: { action, url: payload.url ?? "", navigated: true } };
      case "snapshot":
        return {
          ok: true,
          result: {
            action,
            tree: condenseAxTree(cdpResult),
            nodeCount: Array.isArray(cdpResult.nodes) ? cdpResult.nodes.length : 0,
          },
        };
      case "screenshot":
        return { ok: true, result: { action, format: "png", data: cdpResult.data ?? "" } };
      case "click":
        return { ok: true, result: { action, x: payload.x ?? null, y: payload.y ?? null, clicked: true } };
      case "type":
        return { ok: true, result: { action, typed: payload.text ?? "", inserted: true } };
      case "press":
        return { ok: true, result: { action, key: payload.key ?? "", pressed: true } };
      case "scroll":
        return { ok: true, result: { action, deltaX: payload.deltaX ?? 0, deltaY: payload.deltaY ?? 0, scrolled: true } };
      default:
        return { ok: true, result: { action } };
    }
  }
}

export type { CondensedAxNode, CoBrowserStatusEvent };
