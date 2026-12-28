import { describe, expect, it } from "vitest";
import { isToggleCobrowserShortcut, trayIconSize } from "../src/main/tray-status";

describe("desktop cross-platform tray and shortcut helpers", () => {
  it("scales tray icon dimensions per OS", () => {
    expect(trayIconSize("darwin")).toBe(18);
    expect(trayIconSize("win32")).toBe(32);
    expect(trayIconSize("linux")).toBe(24);
  });

  it("matches Cmd+Shift+B on macOS only", () => {
    expect(
      isToggleCobrowserShortcut(
        { type: "keyDown", key: "B", meta: true, shift: true, control: false, alt: false },
        "darwin",
      ),
    ).toBe(true);
    expect(
      isToggleCobrowserShortcut(
        { type: "keyDown", key: "b", control: true, shift: true, meta: false, alt: false },
        "darwin",
      ),
    ).toBe(false);
  });

  it("matches Ctrl+Shift+B on Windows and Linux without hijacking keyUp or repeat", () => {
    expect(
      isToggleCobrowserShortcut(
        { type: "keyDown", key: "b", control: true, shift: true, meta: false, alt: false },
        "win32",
      ),
    ).toBe(true);
    expect(
      isToggleCobrowserShortcut(
        { type: "keyDown", key: "B", control: true, shift: true, meta: false, alt: false },
        "linux",
      ),
    ).toBe(true);
    expect(
      isToggleCobrowserShortcut(
        { type: "keyUp", key: "b", control: true, shift: true },
        "win32",
      ),
    ).toBe(false);
    expect(
      isToggleCobrowserShortcut(
        { type: "keyDown", key: "b", control: true, shift: true, isAutoRepeat: true },
        "win32",
      ),
    ).toBe(false);
    expect(
      isToggleCobrowserShortcut(
        { type: "keyDown", key: "b", control: true, shift: true, alt: true },
        "win32",
      ),
    ).toBe(false);
  });
});
