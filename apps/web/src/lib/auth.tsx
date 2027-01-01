import { createContext, useCallback, useContext, useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, ApiError } from "./api";
import type { MeResponse } from "./types";

export async function clearClientSession(queryClient: QueryClient): Promise<void> {
  try {
    window.sessionStorage.removeItem(`ovo:desktop-autopair:${window.location.origin}`);
  } catch {
    // ignore
  }
  await queryClient.cancelQueries();
  queryClient.clear();
}

interface AuthContextValue {
  me: MeResponse | undefined;
  isLoading: boolean;
  error: unknown;
  isUnauthorized: boolean;
  refetch: () => Promise<unknown>;
  updateMe: (update: (me: MeResponse) => MeResponse) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const sessionQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async () => {
    try {
      return await api.getMe();
    } catch (error) {
      // A failed refetch keeps the last successful data. A 401 must replace it.
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  },
  retry: false,
  staleTime: 30_000,
});

export async function loadSignedInSession(client: QueryClient) {
  const me = await api.getMe();
  // A slower anonymous request from the login page must not replace this session.
  await client.cancelQueries({ queryKey: sessionQuery.queryKey, exact: true });
  client.setQueryData(sessionQuery.queryKey, me);
  return me;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const query = useQuery(sessionQuery);
  const isUnauthorized = query.data === null;

  useEffect(() => {
    if (!isUnauthorized || queryClient.getQueryData(sessionQuery.queryKey) !== null) return;
    queryClient.removeQueries({
      predicate: ({ queryKey }) => queryKey[0] !== "me" && queryKey[0] !== "authConfig",
    });
  }, [isUnauthorized, queryClient]);

  const refetch = useCallback(async () => {
    return queryClient.invalidateQueries({ queryKey: sessionQuery.queryKey });
  }, [queryClient]);

  const userId = query.data?.user.id;
  const updateMe = useCallback((update: (me: MeResponse) => MeResponse) => {
    queryClient.setQueryData(sessionQuery.queryKey, (current) =>
      current && current.user.id === userId ? update(current) : undefined,
    );
  }, [queryClient, userId]);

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

  const value = useMemo<AuthContextValue>(
    () => ({
      me: query.data ?? undefined,
      isLoading: query.isLoading,
      error: query.error,
      isUnauthorized,
      refetch,
      updateMe,
      logout,
    }),
    [query.data, query.isLoading, query.error, isUnauthorized, refetch, updateMe, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
