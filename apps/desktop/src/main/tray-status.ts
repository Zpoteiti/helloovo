/**
 * Tray status mapping (PURE — no Electron imports, fully unit-testable).
 * Tray icons are swapped between four pre-composited PNGs (logo + status dot).
 */

import type { DeviceConnectionStatus } from "../shared/ipc-contract";

export type TrayDotState = "online" | "reconnecting" | "needs_pairing" | "idle";

export const TRAY_DOT_COLORS: Record<TrayDotState, string> = {
  online: "#10b981",
  reconnecting: "#f59e0b",
  needs_pairing: "#8b5cf6",
  idle: "#94a3b8",
};

export function statusToTrayDot(status: DeviceConnectionStatus): TrayDotState {
  switch (status) {
    case "online":
      return "online";
    case "connecting":
    case "pairing":
    case "reconnecting":
      return "reconnecting";
    case "needs_pairing":
      return "needs_pairing";
    case "idle":
    case "error":
    default:
      return "idle";
  }
}

export function trayIconPath(state: TrayDotState): string {
  return `tray-${state}.png`;
}

export function trayTooltip(status: DeviceConnectionStatus, deviceName?: string | null): string {
  const name = deviceName ? ` — ${deviceName}` : "";
  switch (status) {
    case "online":
      return `helloovo device online${name}`;
    case "pairing":
      return `Pairing${name}…`;
    case "connecting":
      return `Connecting${name}…`;
    case "reconnecting":
      return `Reconnecting${name}…`;
    case "needs_pairing":
      return `helloovo needs a fresh pairing code${name}`;
    case "error":
      return `helloovo device error${name}`;
    case "idle":
    default:
      return "helloovo device idle";
  }
}

/**
 * Target square pixel size for tray icons by OS so high-res 256px source PNGs
 * render cleanly in the macOS 22pt menu bar, Windows taskbar, and Linux docks.
 */
export function trayIconSize(platform: NodeJS.Platform = process.platform): number {
  if (platform === "darwin") return 18;
  if (platform === "win32") return 32;
  return 24;
}

export interface ShortcutInputLike {
  type?: string;
  key?: string;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
  isAutoRepeat?: boolean;
}

/**
 * Matches Cmd+Shift+B (macOS) or Ctrl+Shift+B (Windows/Linux) for window-scoped
 * Co-Browser toggling without registering a system-wide globalShortcut.
 */
export function isToggleCobrowserShortcut(
  input: ShortcutInputLike,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (input.type !== "keyDown" || input.isAutoRepeat) return false;
  if (!input.shift || input.alt) return false;
  if ((input.key ?? "").toLowerCase() !== "b") return false;
  return platform === "darwin"
    ? Boolean(input.meta) && !input.control
    : Boolean(input.control) && !input.meta;
}
