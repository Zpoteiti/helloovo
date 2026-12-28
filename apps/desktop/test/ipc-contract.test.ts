import { describe, expect, it } from "vitest";
import {
  CoBrowserBoundsSchema,
  CoBrowserNavigatePayloadSchema,
  CoBrowserSetBoundsPayloadSchema,
  CoBrowserSetVisiblePayloadSchema,
  CoBrowserSetWidthPayloadSchema,
  CoBrowserTabIdPayloadSchema,
  DeviceAutoPairPayloadSchema,
  DevicePairPayloadSchema,
  IPC_CHANNELS,
  LaunchAtLoginPayloadSchema,
  McpAuthPayloadSchema,
  ServerUrlPayloadSchema,
  type AppState,
  type CoBrowserPickedElement,
  type CoBrowserState,
  type DeviceServerInfo,
  type DeviceState,
} from "../src/shared/ipc-contract";

describe("IPC contract", () => {
  it("every channel is unique and namespaced", () => {
    const names = Object.values(IPC_CHANNELS);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^ovo:/);
    }
    expect(IPC_CHANNELS.cobrowserPause).toBe("ovo:cobrowser:pause");
    expect(IPC_CHANNELS.cobrowserStop).toBe("ovo:cobrowser:stop");
    expect(IPC_CHANNELS.cobrowserToggle).toBe("ovo:cobrowser:toggle");
  });

  it("validates IPC payloads strictly with zod", () => {
    expect(ServerUrlPayloadSchema.parse({ serverUrl: "https://helloovo.com" })).toEqual({
      serverUrl: "https://helloovo.com",
    });
    expect(ServerUrlPayloadSchema.safeParse({ serverUrl: "" }).success).toBe(false);
    expect(ServerUrlPayloadSchema.safeParse({}).success).toBe(false);

    expect(DevicePairPayloadSchema.parse({ code: "ABCD1234" })).toEqual({ code: "ABCD1234" });
    expect(DevicePairPayloadSchema.safeParse({ code: "x" }).success).toBe(false);

    const auto = DeviceAutoPairPayloadSchema.parse({
      serverUrl: "https://helloovo.com",
      pairingCode: "ABCD1234",
    });
    expect(auto.token).toBe("");

    expect(LaunchAtLoginPayloadSchema.parse({ enabled: true })).toEqual({ enabled: true });
    expect(LaunchAtLoginPayloadSchema.safeParse({ enabled: "yes" }).success).toBe(false);

    expect(CoBrowserSetVisiblePayloadSchema.parse({ visible: false })).toEqual({ visible: false });
    expect(CoBrowserSetWidthPayloadSchema.safeParse({ widthPercent: 10 }).success).toBe(false);
    expect(CoBrowserSetWidthPayloadSchema.safeParse({ widthPercent: 90 }).success).toBe(false);
    expect(CoBrowserSetWidthPayloadSchema.parse({ widthPercent: 42 })).toEqual({ widthPercent: 42 });

    expect(CoBrowserBoundsSchema.safeParse({ x: 0, y: 0, width: -1, height: 10 }).success).toBe(false);
    expect(
      CoBrowserSetBoundsPayloadSchema.parse({
        bounds: { x: 1, y: 2, width: 300, height: 400 },
      }),
    ).toEqual({ bounds: { x: 1, y: 2, width: 300, height: 400 } });
    expect(CoBrowserSetBoundsPayloadSchema.safeParse({ bounds: { x: "1" } }).success).toBe(false);

    expect(CoBrowserNavigatePayloadSchema.safeParse({ url: "   " }).success).toBe(false);
    expect(CoBrowserTabIdPayloadSchema.safeParse({ tabId: "" }).success).toBe(false);
    expect(McpAuthPayloadSchema.parse({ name: "remote" })).toEqual({ name: "remote" });
  });

  it("state shapes stay structurally complete", () => {
    const appState: AppState = {
      version: "0.1.0",
      platform: "linux",
      webDist: "/app/web-dist",
      defaultServerUrl: "https://helloovo.com",
    };
    expect(appState.defaultServerUrl).toBe("https://helloovo.com");

    const device: DeviceState = {
      status: "online",
      deviceName: "laptop",
      deviceId: "dev-1",
      serverUrl: "https://helloovo.com",
      paired: true,
      serverFingerprint: "abc",
      lastError: null,
      securityAlert: null,
    };
    expect(device.paired).toBe(true);

    const info: DeviceServerInfo = {
      serverUrl: "https://helloovo.com",
      defaultServerUrl: "https://helloovo.com",
      pinnedFingerprint: null,
      status: "needs_pairing",
      paired: false,
      deviceName: null,
      deviceId: null,
      lastError: null,
      securityAlert: null,
    };
    expect(info.status).toBe("needs_pairing");

    const state: CoBrowserState = {
      visible: true,
      widthPercent: 42,
      takeover: "cooperative",
      takeoverReason: null,
      takeoverDetail: null,
      agentLabel: null,
      tabs: [
        {
          id: "tab-1",
          url: "https://example.com",
          title: "Example",
          active: true,
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
      ],
      activeTabId: "tab-1",
      inspectActive: false,
    };
    expect(state.tabs[0]?.active).toBe(true);

    const picked: CoBrowserPickedElement = {
      tabId: "tab-1",
      eref: "@e1",
      backendNodeId: 42,
      selector: "#signin",
      tagName: "button",
      label: "button · Sign in",
      role: "button",
      name: "Sign in",
      textSnippet: "Sign in",
      url: "https://example.com",
      title: "Example",
      rect: { x: 0, y: 0, width: 100, height: 32 },
    };
    expect(picked.backendNodeId).toBe(42);
  });
});
