import { entries } from "tar";
import { beforeEach, describe, expect, it } from "vitest";
import { relaySharedArchive, sharedArchive } from "../src/agent/shared-archive.js";
import {
  archiveKeyForGen, getWorkspaceArchiveGen, getWorkspaceArchivePointer, partKey,
  deleteWorkspaceArchiveCache, invalidateWorkspaceArchive, manifestKeyForGen,
} from "../src/agent/workspace-archive-cache.js";
import { createFakeStorage, sha256Hex } from "./helpers/memory-storage.js";
import { installArchiveLuaSupport } from "./helpers/fake-sandbox.js";

beforeEach(() => installArchiveLuaSupport());
const allowSafe = (rel: string) => rel.length > 0 && rel !== ".env";
const revokeOnSecond = () => { let n = 0; return async () => { if (++n === 2) throw new Error("revoked"); }; };
function must<T>(value: T | null | undefined): T {
  expect(value).not.toBeNull();
  expect(value).toBeDefined();
  if (value == null) throw new Error("Expected value");
  return value;
}
async function unpackTar(data: Buffer): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for await (const entry of entries(data, { strict: true })) {
    expect(entry.type).toBe("File");
    files[entry.path] = Buffer.from(await entry.bytes()).toString("utf8");
  }
  return files;
}

describe("sharedArchive", () => {
  it("enforces cross-directory isolation, allowed filters, and authorize re-checks", async () => {
    const [shared, priv, otherWs] = ["workspaces/ws-1/shared", "workspaces/ws-1/private", "workspaces/ws-2/shared"] as const;
    const fake = createFakeStorage({
      initial: {
        [`${shared}/ok.txt`]: "hello", [`${shared}/sub/doc.txt`]: "nested", [`${shared}/.env`]: "SECRET=1",
        "workspaces/ws-1/shared-secret/leak.txt": "prefix-collision",
        [`${priv}/secret.txt`]: "private-only", [`${otherWs}/other.txt`]: "other-workspace",
      },
      includeEtagInList: true, trackEtags: true, normalizePrefixSlash: false,
    });
    const bShared = must(await sharedArchive(fake.storage, shared, 4096, 100, allowSafe));
    const bOther = must(await sharedArchive(fake.storage, otherWs, 4096, 100, allowSafe));
    expect(await unpackTar(bShared.data)).toEqual({ "ok.txt": "hello", "sub/doc.txt": "nested" });
    expect(await unpackTar(must(await sharedArchive(fake.storage, priv, 4096, 100, allowSafe)).data)).toEqual({ "secret.txt": "private-only" });
    expect((await getWorkspaceArchivePointer(shared))?.archiveKey).not.toBe((await getWorkspaceArchivePointer(priv))?.archiveKey);
    expect(await sharedArchive(fake.storage, shared, 4096, 100, (r) => r === "ok.txt")).toBeNull();
    await expect(sharedArchive(fake.storage, shared, 4096, 100, allowSafe, revokeOnSecond())).rejects.toThrow("revoked");

    expect(await invalidateWorkspaceArchive(priv)).toBe(1);
    expect([await getWorkspaceArchiveGen(shared), await getWorkspaceArchiveGen(otherWs)]).toEqual([1, 0]);
    expect(must(await sharedArchive(fake.storage, otherWs, 4096, 100, allowSafe)).manifest.trustedDigest).toBe(bOther.manifest.trustedDigest);
    expect(fake.listCalls.filter((p) => p === otherWs)).toHaveLength(1);
    await expect(sharedArchive(fake.storage, shared, 4096, 100, allowSafe, revokeOnSecond())).rejects.toThrow("revoked");
    expect(await fake.storage.exists(archiveKeyForGen(shared, 1))).toBe(false);
    expect((await getWorkspaceArchivePointer(shared))?.gen).toBe(0);
    await deleteWorkspaceArchiveCache("workspaces/ws-1", fake.storage);
    expect(await getWorkspaceArchiveGen(shared)).toBe(2);
    expect(await getWorkspaceArchiveGen(otherWs)).toBe(0);
    await fake.storage.delete(shared + "/ok.txt");
    const rebuilt = must(await sharedArchive(fake.storage, shared, 4096, 100, allowSafe));
    expect(await unpackTar(rebuilt.data)).toEqual({ "sub/doc.txt": "nested" });
  });

  it("caches 5,000 small files and delta-rebuilds on generation invalidation", async () => {
    const [count, prefix] = [5_000, "workspaces/ws-5k/bundle"] as const;
    const initial: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
      initial[`${prefix}/d${String(i % 50).padStart(2, "0")}/f${String(i).padStart(4, "0")}.txt`] = `v1:${String(i).padStart(4, "0")}`;
    }
    const fake = createFakeStorage({ initial, includeEtagInList: true, trackEtags: true });
    const gen0 = must(await sharedArchive(fake.storage, prefix, 10_000_000, count, allowSafe));
    expect(gen0.manifest.gen).toBe(0);
    expect(Object.keys(gen0.manifest.files)).toHaveLength(count);
    expect(fake.read).toHaveBeenCalledTimes(count);
    fake.read.mockClear();
    const hit = must(await sharedArchive(fake.storage, prefix, 10_000_000, count, allowSafe));
    expect(hit.manifest.trustedDigest).toBe(gen0.manifest.trustedDigest);
    expect(fake.listCalls).toHaveLength(1);
    expect(fake.read.mock.calls.map(([k]) => k)).toEqual([manifestKeyForGen(prefix, 0), archiveKeyForGen(prefix, 0)]);
    expect(await sharedArchive(fake.storage, prefix, 10_000_000, count - 1, allowSafe)).toBeNull();

    const [targetRel, targetKey] = ["d42/f0042.txt", `${prefix}/d42/f0042.txt`] as const;
    const prev = must(gen0.manifest.files[targetRel]);
    await fake.storage.write(targetKey, "v2:0042");
    expect(await invalidateWorkspaceArchive("workspaces/ws-5k")).toBe(1);
    fake.read.mockClear();
    const gen1 = must(await sharedArchive(fake.storage, prefix, 10_000_000, count, allowSafe));
    expect(gen1.manifest.gen).toBe(1);
    expect(gen1.manifest.files[targetRel]).toMatchObject({ size: prev.size, etag: fake.etags.get(targetKey), hash: sha256Hex("v2:0042") });
    expect(fake.etags.get(targetKey)).not.toBe(prev.etag);
    expect(fake.read.mock.calls.map(([k]) => k)).toEqual([manifestKeyForGen(prefix, 0), archiveKeyForGen(prefix, 0), targetKey]);
    expect((await getWorkspaceArchivePointer(prefix))?.archiveKey).toBe(archiveKeyForGen(prefix, 1));
    const extracted = await unpackTar(gen1.data);
    expect(Object.keys(extracted)).toHaveLength(count);
    expect([extracted[targetRel], extracted["d00/f0000.txt"], extracted["d49/f4999.txt"]]).toEqual(["v2:0042", "v1:0000", "v1:4999"]);
    let hitChecks = 0;
    expect(await sharedArchive(fake.storage, prefix, 10_000_000, count, allowSafe, async () => {
      if (++hitChecks === 2) await invalidateWorkspaceArchive(prefix);
    })).toBeNull();
  }, 15_000);

  it("rejects same-length ETag drift in readWithMeta and updates on rebuild", async () => {
    const [prefix, keyA] = ["workspaces/ws-etag/sub", "workspaces/ws-etag/sub/a.txt"] as const;
    const fake = createFakeStorage({ initial: { [keyA]: "aaaa", [`${prefix}/b.txt`]: "bbbb" }, includeEtagInList: true, trackEtags: true });
    let drift = true;
    const metaReads: string[] = [];
    const storage = {
      ...fake.storage,
      async readWithMeta(key: string) {
        metaReads.push(key);
        if (drift && key === keyA) { drift = false; await fake.storage.write(keyA, "zzzz"); }
        const data = fake.store.get(key);
        const etag = fake.etags.get(key);
        if (!data || !etag) throw new Error(`Missing test object: ${key}`);
        return { data: Buffer.from(data), etag };
      },
    };
    expect(await sharedArchive(storage, prefix, 1024, 10, allowSafe)).toBeNull();
    expect(await getWorkspaceArchivePointer(prefix)).toBeNull();
    expect(fake.writtenKeys.filter((k) => k.startsWith("sync-cache/"))).toEqual([]);
    expect(await unpackTar(must(await sharedArchive(storage, prefix, 1024, 10, allowSafe)).data)).toEqual({ "a.txt": "zzzz", "b.txt": "bbbb" });
    await fake.storage.write(keyA, "yyyy");
    await invalidateWorkspaceArchive(prefix);
    metaReads.length = 0;
    const gen1 = must(await sharedArchive(storage, prefix, 1024, 10, allowSafe));
    expect(metaReads).toEqual([keyA]);
    expect(await unpackTar(gen1.data)).toEqual({ "a.txt": "yyyy", "b.txt": "bbbb" });
    expect(gen1.manifest.files["a.txt"]).toMatchObject({ size: 4, etag: fake.etags.get(keyA), hash: sha256Hex("yyyy") });
  });
});

describe("segmented directory relay", () => {
  const prefix = "users/test/workspace/shared";
  const key = (rel: string) => prefix + "/" + rel;
  const options = { remaining: 100, limit: 10, allowed: allowSafe, partBytes: 8 };
  const make = () => createFakeStorage({
    initial: { [key("a")]: "aaaa", [key("b")]: "bbbb", [key("c")]: "cccc", [key("d")]: "dddd",
      [key(".env")]: "private", "users/test/workspace/sibling.txt": "sibling" },
    includeEtagInList: true, trackEtags: true,
  });
  const read = async (fake: ReturnType<typeof make>) => {
    const files: Record<string, string>[] = [];
    const result = await relaySharedArchive(fake.storage, prefix, options, async ({ data, manifest }) => {
      const part = await unpackTar(data);
      expect(Object.keys(manifest.files).sort()).toEqual(Object.keys(part).sort());
      files.push(part);
    });
    expect(result).toBe(true);
    return files;
  };

  it("keeps segments scope-private and transfers unchanged segments with no source reads", async () => {
    const fake = make();
    const expected = [{ a: "aaaa", b: "bbbb" }, { c: "cccc", d: "dddd" }];
    expect(await read(fake)).toEqual(expected);
    expect(fake.writtenKeys).toHaveLength(3);
    const pointer = must(await getWorkspaceArchivePointer(prefix, { allowParts: true }));
    expect(pointer.parts).toHaveLength(2);
    expect(await getWorkspaceArchivePointer(prefix)).toBeNull();
    fake.read.mockClear();
    fake.writtenKeys.length = 0;
    expect(await read(fake)).toEqual(expected);
    expect(fake.read.mock.calls.map(([k]) => k)).toEqual([pointer.manifestKey, ...pointer.parts!.map(d => partKey(prefix, d))]);
    expect(fake.listCalls).toHaveLength(1);
    expect(fake.writtenKeys).toHaveLength(0);
    await fake.storage.write(key("c"), "edit");
    await invalidateWorkspaceArchive("users/test/workspace");
    fake.writtenKeys.length = 0;
    fake.read.mockClear();
    expect(await read(fake)).toEqual([expected[0], { c: "edit", d: "dddd" }]);
    expect(fake.read.mock.calls.filter(([k]) => k.startsWith("users/"))).toEqual([[key("c")]]);
    expect(fake.writtenKeys).toHaveLength(2);
    expect(fake.deletedKeys.sort()).toEqual([pointer.manifestKey, partKey(prefix, pointer.parts![1]!)].sort());
    expect(await fake.storage.exists(pointer.archiveKey)).toBe(true);
    await fake.storage.delete(key("c"));
    await fake.storage.delete(key("d"));
    await invalidateWorkspaceArchive(prefix);
    expect(await read(fake)).toEqual([expected[0]]);
    expect((await getWorkspaceArchivePointer(prefix))?.gen).toBe(2);
    expect(await fake.storage.exists(pointer.archiveKey)).toBe(false);
    await deleteWorkspaceArchiveCache(prefix, fake.storage);
    expect([...fake.store.keys()].some(k => k.startsWith("sync-cache/"))).toBe(false);
  });

  it("keeps old pack boundaries after an earlier insertion or removing a whole group", async () => {
    const fake = make();
    const list = fake.storage.list.bind(fake.storage);
    fake.storage.list = async (...args) => (await list(...args)).sort((a, b) => a.key.localeCompare(b.key));
    const initial = await read(fake);
    await fake.storage.write(key("0"), "0000");
    await invalidateWorkspaceArchive(prefix);
    fake.writtenKeys.length = 0;
    fake.read.mockClear();
    expect(await read(fake)).toEqual([...initial, { "0": "0000" }]);
    expect(fake.writtenKeys).toHaveLength(2);
    expect(fake.read.mock.calls.filter(([k]) => k.startsWith("users/"))).toEqual([[key("0")]]);
    await fake.storage.delete(key("a"));
    await fake.storage.delete(key("b"));
    await invalidateWorkspaceArchive(prefix);
    fake.writtenKeys.length = 0;
    fake.read.mockClear();
    expect(await read(fake)).toEqual([initial[1], { "0": "0000" }]);
    expect(fake.writtenKeys).toHaveLength(1);
    expect(fake.read.mock.calls.filter(([k]) => k.startsWith("users/"))).toEqual([]);
  });

  it("rebuilds only an invalid segment and checks all paths and quotas before sending", async () => {
    const fake = make();
    const expected = await read(fake);
    const pointer = must(await getWorkspaceArchivePointer(prefix, { allowParts: true }));
    await fake.storage.write(pointer.archiveKey, "damaged");
    fake.read.mockClear();
    expect(await read(fake)).toEqual(expected);
    expect(fake.read.mock.calls.filter(([k]) => k.startsWith("users/")).sort()).toEqual([[key("a")], [key("b")]]);
    for (const change of [{ limit: 3 }, { remaining: 15 }, { allowed: (rel: string) => rel !== "d" }]) {
      expect(await relaySharedArchive(fake.storage, prefix, { ...options, ...change }, async () => {
        throw new Error("unexpected partial delivery");
      })).toBe(false);
    }
  });

  it("lets a second recipient finish while a slow first recipient is still extracting a cache hit", async () => {
    const fake = make();
    const expected = await read(fake);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = relaySharedArchive(fake.storage, prefix, options, async () => {
      started.resolve();
      await release.promise;
    });
    try {
      await started.promise;
      expect(await read(fake)).toEqual(expected);
      expect(fake.listCalls).toHaveLength(1);
    } finally {
      release.resolve();
      expect(await slow).toBe(true);
    }
  });

  it.each(["revoke", "overwrite"])("aborts an incomplete mount after %s without publishing or replaying it", async reason => {
    const fake = make();
    let sent = 0;
    const authorize = async () => {
      if (reason === "revoke" && sent) throw new Error("grant revoked");
    };
    await expect(relaySharedArchive(fake.storage, prefix, { ...options, authorize }, async () => {
      sent++;
      if (reason === "overwrite") await invalidateWorkspaceArchive(prefix);
    })).rejects.toThrow(/revoked|changed/);
    expect(sent).toBe(1);
    expect([...fake.store.keys()].some(k => k.startsWith("sync-cache/"))).toBe(false);
    expect(await getWorkspaceArchivePointer(prefix, { allowParts: true })).toBeNull();
  });
});
