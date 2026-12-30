import { mutationOptions, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { useAuth } from "./auth";
import type { MeResponse } from "./types";

type ModelPreferences = Pick<MeResponse, "lastUsedModel" | "subagentModel" | "favoriteModels">;

export function modelPreferenceOptions(client: QueryClient, userId?: string) {
  const mutationKey = ["model-preferences", userId];
  const profile = { queryKey: ["me"], exact: true };
  const isCurrentUser = () =>
    userId && client.getQueryData<MeResponse>(profile.queryKey)?.user.id === userId;

  // The model and its reasoning tier are two successive clicks. Serialize their
  // writes across all pickers, but show each selection immediately.
  return mutationOptions({
    mutationKey,
    scope: { id: `model-preferences:${userId}` },
    mutationFn: async (patch: ModelPreferences) => {
      if (isCurrentUser()) await api.patchMe(patch);
    },
    onMutate: async (patch) => {
      if (!isCurrentUser()) return;
      await client.cancelQueries(profile);
      if (isCurrentUser()) {
        client.setQueryData<MeResponse>(profile.queryKey, (me) => me && { ...me, ...patch });
      }
    },
    onSettled: () => {
      // Reconcile failures too, without overwriting a newer optimistic selection.
      if (isCurrentUser() && client.isMutating({ mutationKey }) === 1) {
        return client.invalidateQueries(profile);
      }
    },
  });
}

export function useModelPreferences() {
  const { me } = useAuth();
  const client = useQueryClient();
  return useMutation(modelPreferenceOptions(client, me?.user.id)).mutate;
}
