
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { sortWorkspaceEntries } from "../src/components/workspace/workspaceHelpers";

afterEach(() => { vi.unstubAllGlobals(); });
const file = (name: string) => ({ name, path: name, type: "file", size: 3 });

describe("directory pages", () => {
  it("filters across the entire folder and treats a Unicode folder cursor as data", async () => {
    const after = "A %2F ? 目录/";
    const send = vi.fn().mockResolvedValueOnce(Response.json({ entries: [file("first")], nextAfter: after }))
      .mockResolvedValueOnce(Response.json({ entries: [file("last")], nextAfter: null }));
    vi.stubGlobal("fetch", send);
    const files = await api.listFiles("folder", "Parent/Child", "te+st");
    expect(files.map(f => f.name)).toEqual(["first", "last"]);
    const q = new URL(send.mock.calls[1]![0], "https://example.invalid/").searchParams;
    expect(Object.fromEntries(q)).toEqual({ compact: "1", after, path: "Parent/Child", q: "te+st" });
    expect(sortWorkspaceEntries(files, "last")).toEqual([file("last")]);
  });

  it("accepts a legacy reply and stops if a cursor repeats", async () => {
    const send = vi.fn().mockResolvedValueOnce(Response.json({ files: [file("old")] }))
      .mockImplementation(() => Promise.resolve(Response.json({ entries: [], nextAfter: "again" })));
    vi.stubGlobal("fetch", send);
    expect(await api.listFiles("folder")).toEqual([file("old")]);
    await expect(api.listFiles("folder")).rejects.toThrow("did not advance");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("does not display a partial listing after the grant is revoked or navigation changes", async () => {
    const send = vi.fn().mockResolvedValueOnce(Response.json({ entries: [file("first")], nextAfter: "first" }))
      .mockResolvedValueOnce(Response.json({ error: "denied" }, { status: 403 }));
    vi.stubGlobal("fetch", send);
    await expect(api.listFiles("folder")).rejects.toMatchObject({ status: 403 });
    await expect(api.listFiles("folder", "", "", AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
