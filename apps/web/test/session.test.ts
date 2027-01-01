import { QueryClient, isCancelledError } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/lib/api";
import { loadSignedInSession, sessionQuery } from "../src/lib/auth";
import type { MeResponse } from "../src/lib/types";

const profile: MeResponse = {
  user: { id: "user-a" },
  language: "en",
  favoriteModels: [],
  lastUsedModel: null,
  subagentModel: null,
};
const unauthorized = new ApiError(401, "expired", "Session expired");

afterEach(() => {
  vi.restoreAllMocks();
});

it("replaces a cached profile on a 401 and cannot restore it on a later network failure", async () => {
  const client = new QueryClient();
  const read = vi.spyOn(api, "getMe")
    .mockRejectedValueOnce(unauthorized)
    .mockRejectedValueOnce(new Error("offline"));
  client.setQueryData(sessionQuery.queryKey, profile);
  const refresh = () => client.fetchQuery({ ...sessionQuery, staleTime: 0 });
  await expect(refresh()).resolves.toBeNull();
  expect(client.getQueryData(sessionQuery.queryKey)).toBeNull();
  await expect(refresh()).rejects.toThrow("offline");
  expect(client.getQueryData(sessionQuery.queryKey)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it("retains an authenticated session on transient errors", async () => {
  const client = new QueryClient();
  vi.spyOn(api, "getMe").mockRejectedValueOnce(new ApiError(503, "busy", "Server busy"));
  client.setQueryData(sessionQuery.queryKey, profile);
  await expect(client.fetchQuery({ ...sessionQuery, staleTime: 0 })).rejects.toThrow("Server busy");
  expect(client.getQueryData(sessionQuery.queryKey)).toEqual(profile);
});

it("ignores a pre-login 401 arriving after sign-in without cancelling unrelated queries", async () => {
  const client = new QueryClient();
  const anonymous = Promise.withResolvers<MeResponse>();
  const config = Promise.withResolvers<string>();
  vi.spyOn(api, "getMe").mockReturnValueOnce(anonymous.promise).mockResolvedValueOnce(profile);
  const initial = client.fetchQuery(sessionQuery).catch(isCancelledError);
  const independent = client.fetchQuery({ queryKey: ["authConfig"], queryFn: () => config.promise });

  await expect(loadSignedInSession(client)).resolves.toEqual(profile);
  anonymous.reject(unauthorized);
  config.resolve("public");
  await expect(initial).resolves.toBe(true);
  await expect(independent).resolves.toBe("public");
  expect(client.getQueryData(sessionQuery.queryKey)).toEqual(profile);
});
