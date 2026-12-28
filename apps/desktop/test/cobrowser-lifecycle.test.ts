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
    setWindowOpenHandler = vi.fn();
    getUserAgent = () => "Mozilla/5.0 Electron/36.4.0";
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

import { BrowserWindow } from "electron";
import { CobrowserManager } from "../src/main/cobrowser/cobrowser";

function makeWindow() {
  return new BrowserWindow() as unknown as Electron.BrowserWindow & {
    destroy: () => void;
    _webContents: { destroyed: boolean };
    children: unknown[];
  };
}

describe("CobrowserManager host window lifecycle", () => {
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
