import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { modelPreferenceOptions } from "../src/lib/useModelPreferences";
import type { MeResponse, ModelRef } from "../src/lib/types";

const model: ModelRef = { credentialId: "openai", modelId: "gpt", reasoning: "provider-default" };
const high: ModelRef = { ...model, reasoning: "high" };
const profile: MeResponse = {
  user: { id: "user-a" },
  language: "zh",
  favoriteModels: [],
  lastUsedModel: null,
  subagentModel: null,
};

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const me = () => client.getQueryData<MeResponse>(["me"]);
  client.setQueryData(["me"], profile);
  const read = vi.fn(async () => profile);
  const observer = new QueryObserver(client, { queryKey: ["me"], queryFn: read, staleTime: Infinity });
  const unsubscribe = observer.subscribe(() => undefined);
  const save = () => new MutationObserver(client, modelPreferenceOptions(client, profile.user.id));
  return { client, me, read, save, unsubscribe };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("model preferences", () => {
  it("serializes a delayed model save and reasoning choice across observers, refreshing only once", async () => {
    const { me, read, save, unsubscribe } = setup();
    const first = Promise.withResolvers<MeResponse>();
    const second = Promise.withResolvers<MeResponse>();
    const write = vi.spyOn(api, "patchMe")
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const main = save();
    const picker = save();
    const a = main.mutate({ lastUsedModel: model });
    const b = picker.mutate({ lastUsedModel: high });
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(me()?.lastUsedModel).toEqual(high);
    expect(read).not.toHaveBeenCalled();

    first.resolve({ ...profile, lastUsedModel: model });
    await a;
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(write).toHaveBeenNthCalledWith(1, { lastUsedModel: model });
    expect(write).toHaveBeenNthCalledWith(2, { lastUsedModel: high });
    expect(read).not.toHaveBeenCalled();
    expect(me()?.lastUsedModel).toEqual(high);

    const persisted = { ...profile, lastUsedModel: high };
    read.mockResolvedValueOnce(persisted);
    second.resolve(persisted);
    await b;
    expect(read).toHaveBeenCalledOnce();
    expect(me()).toEqual(persisted);
    unsubscribe();
  });

  it("keeps later changes after a rejection and refreshes failed fields from the server", async () => {
    const { me, read, save, unsubscribe } = setup();
    const first = Promise.withResolvers<MeResponse>();
    const persisted = { ...profile, favoriteModels: ["openai:gpt"] };
    const write = vi.spyOn(api, "patchMe")
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(persisted)
      .mockRejectedValueOnce(new Error("forbidden"));
    const picker = save();
    const a = picker.mutate({ subagentModel: model });
    const b = picker.mutate({ favoriteModels: persisted.favoriteModels });
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(me()).toEqual({ ...persisted, subagentModel: model });
    read.mockResolvedValue(persisted);
    first.reject(new Error("unavailable"));
    await expect(a).rejects.toThrow("unavailable");
    await b;
    expect(write).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledOnce();
    expect(me()).toEqual(persisted);
    await expect(picker.mutate({ favoriteModels: [] })).rejects.toThrow("forbidden");
    expect(me()).toEqual(persisted);
    expect(read).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("applies rapid selection updates in click order when an old profile read is pending", async () => {
    const { client, me, read, save, unsubscribe } = setup();
    const oldRead = Promise.withResolvers<MeResponse>();
    const first = Promise.withResolvers<MeResponse>();
    const persisted = { ...profile, lastUsedModel: high };
    read.mockImplementationOnce(() => oldRead.promise).mockResolvedValueOnce(persisted);
    const write = vi.spyOn(api, "patchMe")
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(persisted);
    const refetch = client.invalidateQueries({ queryKey: ["me"] });
    const picker = save();
    const a = picker.mutate({ lastUsedModel: model });
    const b = picker.mutate({ lastUsedModel: high });
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    oldRead.resolve(profile);
    await refetch;
    expect(me()).toEqual(persisted);
    first.resolve({ ...profile, lastUsedModel: model });
    await Promise.all([a, b]);
    expect(me()).toEqual(persisted);
    unsubscribe();
  });

  it("protects a newer choice while the previous save is refetching the user profile", async () => {
    const { me, read, save, unsubscribe } = setup();
    const oldRead = Promise.withResolvers<MeResponse>();
    const writeHigh = Promise.withResolvers<MeResponse>();
    const newer = { ...profile, lastUsedModel: high };
    read.mockImplementationOnce(() => oldRead.promise).mockResolvedValueOnce(newer);
    const write = vi.spyOn(api, "patchMe")
      .mockResolvedValueOnce({ ...profile, lastUsedModel: model })
      .mockImplementationOnce(() => writeHigh.promise);
    const picker = save();
    const a = picker.mutate({ lastUsedModel: model });
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const b = picker.mutate({ lastUsedModel: high });
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    oldRead.resolve({ ...profile, lastUsedModel: model });
    await a;
    expect(me()).toEqual(newer);
    writeHigh.resolve(newer);
    await b;
    expect(read).toHaveBeenCalledTimes(2);
    expect(me()).toEqual(newer);
    unsubscribe();
  });

  it("does not submit queued writes or refresh a new account after switching users", async () => {
    const { client, me, read, save, unsubscribe } = setup();
    const first = Promise.withResolvers<MeResponse>();
    const write = vi.spyOn(api, "patchMe").mockImplementationOnce(() => first.promise);
    const picker = save();
    const a = picker.mutate({ lastUsedModel: model });
    const b = picker.mutate({ favoriteModels: ["openai:gpt"] });
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    const other = { ...profile, user: { id: "user-b" } };
    client.setQueryData(["me"], other);
    first.resolve({ ...profile, lastUsedModel: model });
    await Promise.all([a, b]);
    expect(write).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(me()).toEqual(other);
    unsubscribe();
  });
});
