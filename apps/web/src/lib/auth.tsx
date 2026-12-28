import { createContext, useCallback, useContext, useMemo } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, ApiError } from "./api";
import type { MeResponse } from "./types";

export async function clearClientSession(queryClient: QueryClient): Promise<void> {
  try {
    window.sessionStorage.removeItem(`ovo:desktop-autopair:${window.location.origin}`);
  } catch {
    // ignore
  }
  await queryClient.cancelQueries();
  queryClient.setQueryData(["me"], undefined);
  queryClient.clear();
}

interface AuthContextValue {
  me: MeResponse | undefined;
  isLoading: boolean;
  error: unknown;
  isUnauthorized: boolean;
  refetch: () => Promise<unknown>;
  setMe: (me: MeResponse | undefined) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["me"],
    queryFn: api.getMe,
    retry: false,
    staleTime: 30_000,
  });

  const refetch = useCallback(async () => {
    return queryClient.invalidateQueries({ queryKey: ["me"] });
  }, [queryClient]);

  const setMe = useCallback(
    (me: MeResponse | undefined) => {
      queryClient.setQueryData(["me"], me);
    },
    [queryClient],
  );

  const logout = useCallback(async () => {
    const desktop =
      typeof window !== "undefined"
        ? (window as unknown as {
            ovoDesktop?: {
              getDeviceState?: () => Promise<{ paired?: boolean; deviceId?: string | null } | null>;
              unpairDevice?: () => Promise<unknown>;
            };
          }).ovoDesktop
        : undefined;
    if (desktop) {
      let pairedDeviceId: string | null = null;
      try {
        const state = await desktop.getDeviceState?.();
        if (state?.paired && state.deviceId) {
          pairedDeviceId = state.deviceId;
        }
      } catch {
        // ignore
      }
      // Stop local daemon first so revoking server-side does not race onRevoked.
      await desktop.unpairDevice?.().catch(() => undefined);
      if (pairedDeviceId) {
        await api.deleteDevice(pairedDeviceId).catch(() => undefined);
      }
    }
    try {
      await api.signOut();
    } catch {
      // Clear local state regardless.
    }
    await clearClientSession(queryClient);
  }, [queryClient]);

  const isUnauthorized =
    query.error instanceof ApiError ? query.error.status === 401 : false;

  const value = useMemo<AuthContextValue>(
    () => ({
      me: query.data,
      isLoading: query.isLoading,
      error: query.error,
      isUnauthorized,
      refetch,
      setMe,
      logout,
    }),
    [query.data, query.isLoading, query.error, isUnauthorized, refetch, setMe, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
