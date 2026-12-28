import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "./api";

interface DesktopDeviceBridge {
  getDeviceState?: () => Promise<{
    paired?: boolean;
    serverUrl?: string | null;
  } | null>;
  deviceAutoPair?: (payload: {
    serverUrl: string;
    pairingCode: string;
  }) => Promise<{ paired?: boolean } | null>;
  onDeviceStatus?: (callback: (event?: { status?: string }) => void) => () => void;
}

const ATTEMPT_KEY_PREFIX = "ovo:desktop-autopair:";

function getBridge(): DesktopDeviceBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { ovoDesktop?: DesktopDeviceBridge }).ovoDesktop;
  return candidate && typeof candidate === "object" ? candidate : null;
}

/**
 * Automatically pairs the embedded helloovo desktop daemon with the active
 * server after the user signs in inside the Electron shell. The desktop main
 * process still shows the full-hostname anti-phishing confirmation dialog
 * before submitting the pairing code.
 */
export function useDesktopAutoPair(enabled: boolean): void {
  const queryClient = useQueryClient();
  const runningRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const bridge = getBridge();
    if (!bridge?.onDeviceStatus) return;
    let followupTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = bridge.onDeviceStatus((event) => {
      void queryClient.invalidateQueries({ queryKey: ["devices"] });
      if (event?.status === "online") {
        if (followupTimer) clearTimeout(followupTimer);
        followupTimer = setTimeout(() => {
          followupTimer = null;
          void queryClient.invalidateQueries({ queryKey: ["devices"] });
        }, 1200);
      }
    });
    return () => {
      if (followupTimer) clearTimeout(followupTimer);
      unsubscribe();
    };
  }, [enabled, queryClient]);

  useEffect(() => {
    if (!enabled || runningRef.current) return;
    const bridge = getBridge();
    if (!bridge?.getDeviceState || !bridge?.deviceAutoPair) return;

    const origin = window.location.origin;
    const attemptKey = `${ATTEMPT_KEY_PREFIX}${origin}`;
    if (window.sessionStorage.getItem(attemptKey)) return;

    runningRef.current = true;
    void (async () => {
      try {
        const state = await bridge.getDeviceState!();
        const savedOrigin = state?.serverUrl?.replace(/\/+$/, "");
        if (state?.paired && savedOrigin === origin) {
          return;
        }
        window.sessionStorage.setItem(attemptKey, "1");
        const { code } = await api.createPairingCode();
        if (!code) return;
        const result = await bridge.deviceAutoPair!({
          serverUrl: origin,
          pairingCode: code,
        });
        if (result?.paired) {
          await queryClient.invalidateQueries({ queryKey: ["devices"] });
        }
      } catch {
        // Leave session guard clear only on transient errors? Keep set to avoid dialog spam.
      } finally {
        runningRef.current = false;
      }
    })();
  }, [enabled, queryClient]);
}
