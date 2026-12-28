import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileManifest, filePullBatch, filePushBatch } from "../src/transfer.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("daemon batch file transfer helpers", () => {
  it("builds recursive manifests and rejects symlinks", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ovo-xfer-"));
    tempDirs.push(root);
    await mkdir(path.join(root, "blender/scripts"), { recursive: true });
    await writeFile(path.join(root, "blender/SKILL.md"), "# Blender");
    await writeFile(path.join(root, "blender/scripts/render.py"), "print(1)");

    const dirManifest = await fileManifest(root, "blender");
    expect(dirManifest.kind).toBe("dir");
    expect(dirManifest.files.map((f) => f.relPath).sort()).toEqual(["SKILL.md", "scripts/render.py"]);

    const fileM = await fileManifest(root, "blender/SKILL.md");
    expect(fileM.kind).toBe("file");
    expect(fileM.files).toEqual([{ relPath: "SKILL.md", size: 9 }]);

    await symlink(path.join(root, "blender/SKILL.md"), path.join(root, "blender/escape.md"));
    await expect(fileManifest(root, "blender")).rejects.toThrow(/Symlink/);
  });

  it("pulls and pushes batches concurrently while blocking traversal and overwrite", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ovo-xfer-batch-"));
    tempDirs.push(root);
    const remoteStore = new Map<string, Uint8Array>([
      ["t1", new TextEncoder().encode("one")],
      ["t2", new TextEncoder().encode("two")],
    ]);

    const pulled = await filePullBatch(root, {
      serverUrl: "https://example.test",
      deviceToken: "dev-tok",
      dstPath: "skill-out",
      kind: "dir",
      items: [
        { ticket: "t1", relPath: "a.txt" },
        { ticket: "t2", relPath: "sub/b.txt" },
      ],
      fetchFn: vi.fn(async (url) => {
        const ticket = String(url).split("/").pop()!;
        const data = remoteStore.get(ticket)!;
        return new Response(data, { status: 200 });
      }) as typeof fetch,
    });
    expect(pulled.transferredFiles).toBe(2);
    expect(await readFile(path.join(root, "skill-out/a.txt"), "utf8")).toBe("one");
    expect(await readFile(path.join(root, "skill-out/sub/b.txt"), "utf8")).toBe("two");

    // Overwrite false refuses existing file.
    await expect(
      filePullBatch(root, {
        serverUrl: "https://example.test",
        deviceToken: "dev-tok",
        dstPath: "skill-out",
        kind: "dir",
        overwrite: false,
        items: [{ ticket: "t1", relPath: "a.txt" }],
        fetchFn: vi.fn(async () => new Response("new", { status: 200 })) as typeof fetch,
      }),
    ).rejects.toThrow(/exists/i);

    // Traversal rejected.
    await expect(
      filePullBatch(root, {
        serverUrl: "https://example.test",
        deviceToken: "dev-tok",
        dstPath: "skill-out",
        kind: "dir",
        items: [{ ticket: "t1", relPath: "../escape.txt" }],
        fetchFn: vi.fn(async () => new Response("bad", { status: 200 })) as typeof fetch,
      }),
    ).rejects.toThrow(/Invalid relative transfer path/);

    const uploaded = new Map<string, string>();
    const pushed = await filePushBatch(root, {
      serverUrl: "https://example.test",
      deviceToken: "dev-tok",
      srcPath: "skill-out",
      kind: "dir",
      items: [
        { ticket: "u1", relPath: "a.txt" },
        { ticket: "u2", relPath: "sub/b.txt" },
      ],
      fetchFn: vi.fn(async (url, init) => {
        const ticket = String(url).split("/").pop()!;
        uploaded.set(ticket, new TextDecoder().decode(init?.body as Uint8Array));
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    expect(pushed.transferredFiles).toBe(2);
    expect(uploaded.get("u1")).toBe("one");
    expect(uploaded.get("u2")).toBe("two");
  });
});
