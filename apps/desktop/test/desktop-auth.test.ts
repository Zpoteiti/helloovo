import { describe, expect, it } from "vitest";
import {
  DESKTOP_AUTH_PENDING_TTL_MS,
  buildCleanExternalEnv,
  createPkceRequest,
  validatePendingPkceCallback,
} from "../src/main/desktop-auth";
import { parseAuthDeepLink } from "../src/main/server-url";

describe("desktop browser PKCE sign-in", () => {
  it("creates a valid PKCE authorize request and verifies matching callback", () => {
    const req = createPkceRequest("https://dev.helloovo.com", 1000);
    expect(req.authorizeUrl).toContain("https://dev.helloovo.com/desktop-auth?");
    expect(req.authorizeUrl).toContain(`challenge=${encodeURIComponent(req.codeChallenge)}`);
    expect(req.authorizeUrl).toContain(`state=${encodeURIComponent(req.state)}`);

    const ok = validatePendingPkceCallback(
      req,
      { serverUrl: "https://dev.helloovo.com", state: req.state },
      2000,
    );
    expect(ok.ok).toBe(true);
  });

  it("rejects missing, expired, cross-origin, or state-mismatched callbacks", () => {
    const req = createPkceRequest("https://dev.helloovo.com", 1000);
    expect(
      validatePendingPkceCallback(null, { serverUrl: "https://dev.helloovo.com", state: req.state }, 2000).ok,
    ).toBe(false);
    expect(
      validatePendingPkceCallback(
        req,
        { serverUrl: "https://dev.helloovo.com", state: req.state },
        1000 + DESKTOP_AUTH_PENDING_TTL_MS + 1,
      ).ok,
    ).toBe(false);
    expect(
      validatePendingPkceCallback(
        req,
        { serverUrl: "https://evil.example", state: req.state },
        2000,
      ).ok,
    ).toBe(false);
    expect(
      validatePendingPkceCallback(
        req,
        { serverUrl: "https://dev.helloovo.com", state: "wrong-state-value-123456" },
        2000,
      ).ok,
    ).toBe(false);
  });

  it("parses helloovo://auth deep links strictly", () => {
    const code = "a".repeat(32);
    const state = "b".repeat(24);
    const valid = parseAuthDeepLink(
      `helloovo://auth?server=${encodeURIComponent("https://dev.helloovo.com")}&code=${code}&state=${state}`,
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.serverUrl).toBe("https://dev.helloovo.com");
      expect(valid.code).toBe(code);
      expect(valid.state).toBe(state);
    }

    // Duplicate params, plain http non-loopback, wrong action, short code all rejected
    expect(
      parseAuthDeepLink(
        `helloovo://auth?server=https://dev.helloovo.com&server=https://evil.example&code=${code}&state=${state}`,
      ).ok,
    ).toBe(false);
    expect(
      parseAuthDeepLink(`helloovo://auth?server=http://dev.helloovo.com&code=${code}&state=${state}`).ok,
    ).toBe(false);
    expect(
      parseAuthDeepLink(`helloovo://pair?server=https://dev.helloovo.com&code=${code}&state=${state}`).ok,
    ).toBe(false);
    expect(
      parseAuthDeepLink(`helloovo://auth?server=https://dev.helloovo.com&code=short&state=${state}`).ok,
    ).toBe(false);
  });

  it("strips AppImage/Electron GTK overrides while preserving desktop session env", () => {
    const cleaned = buildCleanExternalEnv({
      APPIMAGE: "/tmp/helloovo.AppImage",
      APPDIR: "/tmp/.mount_helloovo",
      LD_LIBRARY_PATH: "/tmp/.mount_helloovo/usr/lib",
      XDG_DATA_DIRS: "/tmp/.mount_helloovo/usr/share",
      XDG_DATA_DIRS_ORIG: "/usr/share/ubuntu:/usr/share",
      GTK_PATH: "/tmp/.mount_helloovo/usr/lib/gtk-3.0",
      GIO_MODULE_DIR: "/tmp/.mount_helloovo/usr/lib/gio/modules",
      GDK_BACKEND: "x11",
      ELECTRON_RUN_AS_NODE: "1",
      XDG_CURRENT_DESKTOP: "ubuntu:GNOME",
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: ":0",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });

    expect(cleaned.APPIMAGE).toBeUndefined();
    expect(cleaned.APPDIR).toBeUndefined();
    expect(cleaned.LD_LIBRARY_PATH).toBeUndefined();
    expect(cleaned.GTK_PATH).toBeUndefined();
    expect(cleaned.GIO_MODULE_DIR).toBeUndefined();
    expect(cleaned.GDK_BACKEND).toBeUndefined();
    expect(cleaned.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(cleaned.XDG_DATA_DIRS).toBe("/usr/share/ubuntu:/usr/share");
    expect(cleaned.XDG_DATA_DIRS_ORIG).toBeUndefined();
    expect(cleaned.XDG_CURRENT_DESKTOP).toBe("ubuntu:GNOME");
    expect(cleaned.WAYLAND_DISPLAY).toBe("wayland-0");
    expect(cleaned.DISPLAY).toBe(":0");
    expect(cleaned.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
  });
});
