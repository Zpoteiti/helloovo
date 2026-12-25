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
