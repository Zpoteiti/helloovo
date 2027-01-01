import { queryOptions } from "@tanstack/react-query";
import { api } from "./api";

export const conversationList = queryOptions({
  queryKey: ["conversations"],
  queryFn: api.getConversations,
  staleTime: 15_000,
  retry: false,
});
