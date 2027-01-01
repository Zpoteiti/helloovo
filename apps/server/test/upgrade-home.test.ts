import { describe, expect, it, vi } from "vitest";
import { moveHomeFiles } from "../src/workspaces/upgrade-home.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";

describe("home cutover batches", () => {
  it("bounds remote reads, preserves MIME types and drains interrupted work before releasing the lock", async () => {
    const store = new InMemoryWorkspaceStorage();
    const files = Array.from({ length: 29 }, (_, i) => "home/skills/" + String(i).padStart(2, "0"));
    const data = Buffer.from("example");
    const [first, last] = [files[0]!, files.at(-1)!];
    for (const key of files) await store.write(key, data);
    const original = await store.list("home/skills");
    const versions = original.map(item => ({ ...item, etag: "v1" }));
    expect(versions).toHaveLength(files.length);
    vi.spyOn(store, "list").mockResolvedValue(versions);
    const read = vi.fn(async (key: string) => {
      if (key === first) throw new Error("copy interrupted");
      await new Promise(resolve => setTimeout(resolve, 6));
      return { data, etag: "v1", contentType: "text/x-example" };
    });
    const write = vi.fn(async (target: string, body: Buffer | Uint8Array | string, type?: string) => {
      await store.write(target, body, type);
      return {};
    });
    const storage = Object.assign(store, { readWithMeta: read, writeWithMeta: write });
    const verify = vi.fn(async () => {});
    await expect(moveHomeFiles(storage, "home", "recovered", "skills", verify)).rejects.toThrow(/copy interrupted/);
    expect(read).toHaveBeenCalledTimes(12);
    expect(write).toHaveBeenCalledTimes(11);
    expect(write).toHaveBeenCalledWith("home/.ovo/skills/01", data, "text/x-example", null);
    expect(await storage.read(first)).toEqual(data);
    expect(await storage.read(files[1]!)).toBeNull();
    expect(await storage.read(last)).toEqual(data);
    expect(verify).toHaveBeenCalledTimes(23);
    read.mockClear();
    versions[0]!.size = 9 * 1024 * 1024;
    await expect(moveHomeFiles(storage, "home", "recovered", "skills", verify)).rejects.toThrow(/copy interrupted/);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await storage.read(first)).toEqual(data);
  });
});
