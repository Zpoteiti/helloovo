
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { S3WorkspaceStorage } from "../src/storage/index.js";
import { clearSkillsCacheForTests, listWorkspaceSkills } from "../src/skills/registry.js";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@aws-sdk/client-s3", async original => ({
  ...await original<typeof import("@aws-sdk/client-s3")>(),
  S3Client: class { send = send; },
}));

const storage = new S3WorkspaceStorage({
  bucket: "example", region: "auto", accessKeyId: "example", secretAccessKey: "test-only",
});

describe("S3 object reads", () => {
  beforeEach(() => { send.mockReset(); });

  it("finds skills after a multi-page package without downloading its supporting files", async () => {
    const prefix = "users/test/workspace";
    const base = prefix + "/.ovo/skills/";
    const keys = [
      "a/SKILL.md",
      ...Array.from({ length: 2050 }, (_, i) => "a/references/" + String(i).padStart(4, "0") + ".md"),
      "a/templates/report.docx", "z/SKILL.md", "z/scripts/analyze.py",
    ];
    const reads: string[] = [], pages: number[] = [];
    send.mockImplementation(async ({ input }) => {
      if (input.Prefix) {
        expect(input.Prefix).toBe(base);
        const start = Number(input.ContinuationToken ?? 0);
        pages.push(start);
        const slice = keys.slice(start, start + input.MaxKeys);
        const next = start + slice.length;
        return {
          Contents: slice.map(key => ({ Key: base + key, Size: 7 })),
          IsTruncated: next < keys.length, NextContinuationToken: String(next),
        };
      }
      if (input.Body) return {};
      if (input.Key === base + ".builtin-manifest.json") return { Body: null };
      reads.push(input.Key);
      return { Body: { transformToByteArray: async () => Buffer.from("Example") } };
    });
    try {
      const skills = await listWorkspaceSkills("test", storage, prefix, { ensureBuiltins: false, bypassCache: true });
      expect(pages).toEqual([0, 1000, 2000]);
      expect(reads).toEqual([base + "a/SKILL.md", base + "z/SKILL.md"]);
      expect(skills.map(s => s.id)).toEqual(["a", "z"]);
      expect(skills[0]?.supportingFileCount).toBe(2051);
      expect(skills[0]?.supportingFiles).toHaveLength(100);
      expect(skills[1]?.supportingFiles).toEqual(["scripts/analyze.py"]);
      expect(await listWorkspaceSkills("test", storage, prefix, { ensureBuiltins: false })).toEqual(skills);
      expect(pages).toHaveLength(3);
    } finally {
      clearSkillsCacheForTests();
    }
  });

  it("preserves a caller's listing limit across continuation tokens", async () => {
    send.mockResolvedValueOnce({ Contents: [{ Key: "a/one" }], IsTruncated: true, NextContinuationToken: "next" })
      .mockResolvedValueOnce({ Contents: [{ Key: "a/two" }, { Key: "a/three" }] });
    expect((await storage.list("a", { limit: 2 })).map(r => r.key)).toEqual(["a/one", "a/two"]);
    expect(send.mock.calls[1]?.[0].input).toMatchObject({ ContinuationToken: "next", MaxKeys: 1 });
  });

  it("collects a known-length byte stream and returns its unquoted ETag", async () => {
    const piece = Buffer.alloc(65535, 33);
    send.mockResolvedValue({ Body: Readable.from([piece, Uint8Array.of(42)]), ContentLength: 65536, ETag: '"one"' });
    const result = await storage.readWithMeta("users/test/workspace/document");
    expect(result?.etag).toBe("one");
    expect(result?.data.length).toBe(65536);
    expect(result?.data.subarray(0, -1).equals(piece)).toBe(true);
    expect(result?.data.at(-1)).toBe(42);
  });
  it("rejects shortened or oversized responses without releasing a partial file", async () => {
    send.mockResolvedValueOnce({ Body: Readable.from([Buffer.alloc(1024)]), ContentLength: 65536 })
      .mockResolvedValueOnce({ Body: Readable.from([Buffer.alloc(65537)]), ContentLength: 65536 });
    await expect(storage.read("test/short")).rejects.toThrow("Incomplete object stream");
    await expect(storage.read("test/long")).rejects.toThrow("Invalid object stream");
  });
  it("honors nonzero byte offsets for small SDK responses", async () => {
    const bytes = Uint8Array.of(1, 2, 3, 4).subarray(1, 3);
    send.mockResolvedValue({ Body: { transformToByteArray: async () => bytes }, ContentLength: 2 });
    expect(await storage.read("test/small")).toEqual(Buffer.from([2, 3]));
  });
});
