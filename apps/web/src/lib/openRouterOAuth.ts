import { useEffect } from "react";
import { useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";

export function useOpenRouterOAuthStatus() {
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const status = searchParams.get("openrouter");
  const credentialId = searchParams.get("credentialId");

  useEffect(() => {
    if (status === "connected") {
      void queryClient.invalidateQueries({ queryKey: ["credentials"] });
      void queryClient.invalidateQueries({ queryKey: ["catalog", "chat"] });
    }
  }, [status, queryClient]);

  return {
    status,
    credentialId,
    isConnected: status === "connected",
    isError: status === "error",
  };
}
