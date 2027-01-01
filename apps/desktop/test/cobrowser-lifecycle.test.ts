import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const { createdViews } = vi.hoisted(() => ({
  createdViews: [] as Array<{ destroy: () => void; webContents: { isDestroyed: () => boolean } }>,
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class MockWebContents extends EventEmitter {
    destroyed = false;
    debugger = Object.assign(new EventEmitter(), {
      attach: vi.fn(),
      sendCommand: vi.fn(async () => ({})),
    });
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
    };
    isDestroyed() {
      return this.destroyed;
    }
    loadURL = vi.fn(async () => undefined);
    executeJavaScript = vi.fn(async () => true);
    send = vi.fn();
    setWindowOpenHandler = vi.fn();
    getUserAgent = () => "Mozilla/5.0 helloovo/0.1.0 Electron/36.4.0 Chrome/136";
    setUserAgent = vi.fn();
    getURL = () => "about:blank";
    getTitle = () => "";
    isLoading = () => false;
    close() {
      this.destroyed = true;
    }
  }

  class MockWebContentsView {
    webContents = new MockWebContents();
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    constructor() {
      createdViews.push(this);
    }
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      if (this.webContents.destroyed) throw new TypeError("Object has been destroyed");
      this.bounds = bounds;
    }
    getBounds() {
      return this.bounds;
    }
    destroy() {
      this.webContents.destroyed = true;
    }
  }

  class MockBrowserWindow extends EventEmitter {
    destroyed = false;
    _webContents = new MockWebContents();
    children: unknown[] = [];
    contentView = {
      addChildView: (view: unknown) => {
        if (this.destroyed) throw new TypeError("Object has been destroyed");
        this.children.push(view);
      },
      removeChildView: (view: unknown) => {
        if (this.destroyed) throw new TypeError("Object has been destroyed");
        this.children = this.children.filter((item) => item !== view);
      },
    };
    get webContents() {
      if (this.destroyed) throw new TypeError("Object has been destroyed");
      return this._webContents;
    }
    isDestroyed() {
      return this.destroyed;
    }
    getContentSize() {
      if (this.destroyed) throw new TypeError("Object has been destroyed");
      return [1440, 900];
    }
    destroy() {
      this.destroyed = true;
      this._webContents.destroyed = true;
      for (const child of this.children) {
        if (child && typeof (child as { destroy?: () => void }).destroy === "function") {
          (child as { destroy: () => void }).destroy();
        }
      }
      this.children = [];
    }
  }

  return {
    contextBridge: { exposeInMainWorld: vi.fn() },
    ipcRenderer: Object.assign(new EventEmitter(), { invoke: vi.fn() }),
    BrowserWindow: MockBrowserWindow,
    WebContentsView: MockWebContentsView,
    Menu: { buildFromTemplate: () => ({ popup: vi.fn() }) },
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
      }),
    },
    shell: { openExternal: vi.fn(async () => undefined) },
  };
});

import { BrowserWindow, contextBridge, ipcRenderer } from "electron";
import { CoBrowserSetVisiblePayloadSchema, IPC_CHANNELS } from "../src/shared/ipc-contract";
import { CobrowserManager } from "../src/main/cobrowser/cobrowser";
import { buildCobrowserToolbarHtml } from "../src/main/cobrowser/toolbar-html";

function makeWindow() {
  return new BrowserWindow() as unknown as Electron.BrowserWindow & {
    destroy: () => void;
    _webContents: { destroyed: boolean };
    children: unknown[];
  };
}

describe("CobrowserManager host window lifecycle", () => {
  it("hands Google login to the human without navigating, exporting credentials, or invoking a browser automatically", async () => {
    const open = vi.fn();
    const manager = new CobrowserManager({ openExternalUrl: open });
    manager.attach(makeWindow());
    manager.setVisible(true);
    const auth = "https://accounts.google.com/o/oauth2/v2/auth?state=never-forward#fragment";
    const tab = await manager.newTab(auth);
    expect(tab.view.webContents.loadURL).not.toHaveBeenCalled();
    expect(tab.view.webContents.setUserAgent).not.toHaveBeenCalled();
    expect(tab.view.webContents.getUserAgent()).toBe("Mozilla/5.0 helloovo/0.1.0 Electron/36.4.0 Chrome/136");
    expect(manager.getState().takeoverReason).toBe("login");
    expect(JSON.stringify(manager.getState())).not.toContain("never-forward");
    expect(open).not.toHaveBeenCalled();
    manager.openInSystemBrowser();
    expect(open).toHaveBeenCalledExactlyOnceWith("https://accounts.google.com");
    manager.handBack();
    expect(manager.getTabs().find(t => t.active)?.signInSite).toBeUndefined();
    vi.spyOn(tab.view.webContents, "getURL").mockReturnValue("https://app.example.org/authorize?state=private");
    const preventDefault = vi.fn();
    const emit = (url: string, isMainFrame = true) =>
      tab.view.webContents.emit("will-redirect", { url, isMainFrame, preventDefault });
    emit("https://accounts.google.com.example.org/login");
    emit(auth, false);
    expect(preventDefault).not.toHaveBeenCalled();
    emit(auth);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledTimes(1);
    manager.openInSystemBrowser();
    expect(open).toHaveBeenLastCalledWith("https://app.example.org");
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("routes a toolbar Collapse click through the preload without losing tabs or a paused takeover", async () => {
    const manager = new CobrowserManager();
    const win = makeWindow();
    manager.attach(win);
    manager.setVisible(true);
    await manager.newTab();
    manager.pauseByUser();
    const before = manager.getState();
    const invoke = vi.mocked(ipcRenderer.invoke).mockImplementation(async (channel, raw) => {
      if (channel === IPC_CHANNELS.cobrowserSetVisible) {
        manager.setVisible(CoBrowserSetVisiblePayloadSchema.parse(raw).visible);
      }
      return manager.getState();
    });
    vi.stubGlobal("location", { protocol: "data:" });
    try {
      await import("../src/preload/index");
      const bridge = vi.mocked(contextBridge.exposeInMainWorld).mock.calls.at(-1);
      expect(bridge?.[0]).toBe("ovoDesktop");
      const html = buildCobrowserToolbarHtml();
      const element = () => Object.assign(new EventTarget(), { appendChild: vi.fn() });
      const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(match => [match[1], element()]));
      runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
        window: { ovoDesktop: bridge?.[1] },
        document: { getElementById: (id: string) => elements.get(id), createElement: element },
        console,
      });
      elements.get("collapse")!.dispatchEvent(new Event("click"));
      expect(invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.cobrowserSetVisible, { visible: false });
      expect(win.children).toHaveLength(0);
      expect(win.webContents.send).toHaveBeenLastCalledWith(IPC_CHANNELS.cobrowserLayout, 0);
      expect(manager.getState()).toEqual({ ...before, visible: false });
      expect(manager.toggleVisible()).toEqual(before);
      expect(win.children).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      ipcRenderer.removeAllListeners();
      invoke.mockReset();
      manager.detach();
    }
  });

  it("removes both views even when the host frame is reloading and replays zero on load", () => {
    const manager = new CobrowserManager();
    const win = makeWindow();
    manager.attach(win);
    manager.setVisible(true);
    const frameError = new Error("Frame replaced");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      vi.mocked(win.webContents.send).mockImplementationOnce(() => { throw frameError; });
      manager.setVisible(false);
      expect(win.children).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith("Co-Browser host layout delivery failed", frameError);
      win.webContents.emit("did-finish-load");
      expect(win.webContents.send).toHaveBeenLastCalledWith(IPC_CHANNELS.cobrowserLayout, 0);
      expect(manager.getState().visible).toBe(false);
    } finally {
      warn.mockRestore();
      manager.detach();
    }
  });

  it("reclaims the full host width on every collapse, retaining the active tab", () => {
    const manager = new CobrowserManager();
    const win = makeWindow();
    manager.attach(win);
    manager.setVisible(true);
    const active = manager.getState().activeTabId;
    expect(active).toBeTruthy();
    for (const pct of [55, 80, 15]) {
      manager.setWidthPercent(pct);
      expect(win.webContents.send).toHaveBeenLastCalledWith(IPC_CHANNELS.cobrowserLayout, 1440 * pct / 100);
      expect(win.children).toHaveLength(2);
      manager.setVisible(false);
      expect(win.children).toHaveLength(0);
      expect(win.webContents.send).toHaveBeenLastCalledWith(IPC_CHANNELS.cobrowserLayout, 0);
      manager.toggleVisible();
      expect(manager.getState().activeTabId).toBe(active);
    }
    manager.detach();
  });

  it("replays the actual reserved width on reload and unhooks the previous host", () => {
    const manager = new CobrowserManager();
    const first = makeWindow();
    manager.attach(first);
    manager.setVisible(true);
    manager.setViewportBounds({ x: 900, y: 50, width: 300, height: 500 });
    const next = makeWindow();
    manager.attach(next);
    expect(first.webContents.send).toHaveBeenLastCalledWith(IPC_CHANNELS.cobrowserLayout, null);
    vi.mocked(next.webContents.send).mockClear();
    first.webContents.emit("did-finish-load");
    expect(next.webContents.send).not.toHaveBeenCalled();
    next.webContents.emit("did-finish-load");
    expect(next.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.cobrowserLayout, 540);
    manager.detach();
    expect(next.webContents.send).toHaveBeenLastCalledWith(IPC_CHANNELS.cobrowserLayout, null);
    expect(next.webContents.listenerCount("did-finish-load")).toBe(0);
    expect(next.webContents.listenerCount("did-navigate-in-page")).toBe(0);
  });

  it("reattaches cleanly after the previous host window was destroyed without throwing", () => {
    createdViews.length = 0;
    const manager = new CobrowserManager();
    const win1 = makeWindow();
    manager.attach(win1);
    manager.setVisible(true);
    win1.destroy();

    const win2 = makeWindow();
    expect(() => manager.attach(win2)).not.toThrow();
    expect(manager.getToolbarWebContents()?.isDestroyed()).toBe(false);
    expect(win2.children.length).toBeGreaterThanOrEqual(1);
    manager.detach();
  });

  it("resets visibility and drops stale views on detach even when host window is already destroyed", () => {
    createdViews.length = 0;
    const manager = new CobrowserManager();
    const win1 = makeWindow();
    manager.attach(win1);
    manager.setVisible(true);
    expect(manager.isVisible()).toBe(true);

    win1.destroy();
    expect(() => manager.detach()).not.toThrow();
    expect(manager.isVisible()).toBe(false);
    expect(manager.getTabs()).toHaveLength(0);
    expect(manager.getToolbarWebContents()).toBeNull();

    const win2 = makeWindow();
    manager.attach(win2);
    expect(manager.isVisible()).toBe(false);
    expect(manager.getTabs()).toHaveLength(0);
    expect(manager.getToolbarWebContents()?.isDestroyed()).toBe(false);
    manager.detach();
  });

  it("does not spawn headless tabs when toggled visible without a live host window", () => {
    createdViews.length = 0;
    const manager = new CobrowserManager();
    manager.setVisible(true);
    expect(manager.getTabs()).toHaveLength(0);
    expect(createdViews).toHaveLength(0);
  });
});
