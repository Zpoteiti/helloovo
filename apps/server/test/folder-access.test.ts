import { describe, expect, it, vi } from "vitest";
import { FolderPathSchema, MoveFolderSchema } from "@helloovo/shared";
import { filePrecondition } from "../src/routes/workspaces.js";
import { AccessDeniedError, type AccessibleWorkspaceInfo } from "../src/security/access.js";
import * as access from "../src/security/access.js";
import { StoragePathError, type WorkspaceStorage } from "../src/storage/index.js";
import {
  assertFolderAccess, assertNoFolderOverlap, folderChildren, FolderConflictError, resolveFolderEntry,
} from "../src/workspaces/folder-access.js";
import { revokedLevels } from "../src/workspaces/folder-grants.js";
import { checkFolderDestination, moveObjects } from "../src/workspaces/folders.js";

const tree = {
  entries: [{ id: "fld_1", path: "客户/素材" }, { id: "fld_2", path: "客户/other/Photos" }],
  sources: [{ id: "fld_3", path: "Projects/Work" }, { id: "fld_4", path: "Projects/Budget" }],
};
const mount: AccessibleWorkspaceInfo = {
  id: "fld_1", name: "Designs", ownerUserId: "alice", storagePrefix: "users/alice/workspace/Private/Designs",
  writable: true, role: "editor", isDefault: false, folder: { entryPath: "客户/素材", version: "source.1" },
};

describe("shared folder identities and entries", () => {
  it("rejects all representations of a root and reserved paths before storing grants", () => {
    for (const path of ["", ".", "/", "/root", "../x", "x/../y", "x/.", "x/", "a//x", "a\\x", "\tx", "x ", "a/ x",
      "a/\0x", ".offload", ".ovo/settings.json", "photos/.screenshots/item", ".sync-cache/log", "你".repeat(86),
      Array.from({ length: 49 }, () => "dir").join("/")]) {
      expect(FolderPathSchema.safeParse(path).success, path).toBe(false);
    }
    expect(FolderPathSchema.parse("草图 v2/100%2F +#?")).toBe("草图 v2/100%2F +#?");
    expect(MoveFolderSchema.safeParse({ path: "a", to: "b", workspaceId: "other" }).success).toBe(false);
  });

  it("routes a single path exactly once to the received grant and never follows aliases in the shared tree", () => {
    expect(resolveFolderEntry([mount], "客户/素材")).toEqual({ mount, relPath: "" });
    expect(resolveFolderEntry([mount], "客户//素材/./客户/素材/logo.png")).toEqual({ mount, relPath: "客户/素材/logo.png" });
    expect(resolveFolderEntry([mount], "客户/素材2/logo.png")).toBeUndefined();
    expect(resolveFolderEntry([mount], "")).toBeUndefined();
    expect(resolveFolderEntry([{ ...mount, folder: { ...mount.folder!, entryPath: null } }], "客户/素材/a")).toBeUndefined();
    expect(() => resolveFolderEntry([mount], "客户/素材/../private")).toThrow(StoragePathError);
  });

  it("shows empty registered folders and virtual parents but never propagates an incoming entry to someone else", () => {
    expect(folderChildren(tree, "", true).map((r) => r.path)).toEqual(["Projects", "客户"]);
    expect(folderChildren(tree, "", false).map((r) => r.path)).toEqual(["Projects"]);
    expect(folderChildren(tree, "客户", false)).toEqual([]);
    expect(folderChildren(tree, "客户", true)).toEqual([
      { name: "素材", type: "folder", path: "客户/素材", size: 0, folderId: "fld_1" },
      { name: "other", type: "folder", path: "客户/other", size: 0 },
    ]);
    expect(folderChildren(tree, "客户/other", true)[0]?.folderId).toBe("fld_2");
    expect(folderChildren(tree, "Projects", false).map((r) => r.name)).toEqual(["Work", "Budget"]);
  });

  it("allows sharing an ancestor but blocks a write to a mount, its ancestor, a declared directory or any descendant of an entry", () => {
    expect(() => checkFolderDestination(tree, "客户", true)).not.toThrow();
    expect(() => checkFolderDestination(tree, "Projects/Work/Empty")).not.toThrow();
    for (const path of ["客户", "客户/素材", "客户/素材/part.txt", "客户/other", "Projects", "Projects/Budget"]) {
      expect(() => checkFolderDestination(tree, path)).toThrow(FolderConflictError);
      expect(() => assertNoFolderOverlap(tree, ["safe.txt", path])).toThrow(FolderConflictError);
    }
    expect(() => assertNoFolderOverlap(tree, ["客户/素材copy/a", "Projects/Work/new.txt"])).not.toThrow();
    expect(() => checkFolderDestination(tree, "客户/素材/child", true)).toThrow(FolderConflictError);
    expect(() => assertNoFolderOverlap(tree, ["客户/./素材/part.txt"])).toThrow(FolderConflictError);
    expect(() => assertNoFolderOverlap(tree, ["客户/素材/../../escape"])).toThrow(StoragePathError);
  });

  it("fences a stale mount even if it has the same ID and editor role after being regranted", async () => {
    const root = { ...mount, workspaceId: mount.id };
    const find = vi.spyOn(access, "listAccessibleFoldersForUser").mockResolvedValue([mount]);
    try {
      await expect(assertFolderAccess("bob", root, true)).resolves.toBeUndefined();
      for (const changed of [
        { ...mount, ownerUserId: "someone-else" },
        { ...mount, storagePrefix: mount.storagePrefix + "/other" },
        { ...mount, folder: { ...mount.folder!, version: "source.2" } },
        { ...mount, folder: { ...mount.folder!, entryPath: null } },
        { ...mount, writable: false },
      ]) {
        find.mockResolvedValueOnce([changed]);
        await expect(assertFolderAccess("bob", root, true)).rejects.toThrow(AccessDeniedError);
      }
      find.mockResolvedValue([]);
      await expect(assertFolderAccess("bob", root)).rejects.toThrow(AccessDeniedError);
    } finally {
      find.mockRestore();
    }
  });

  it("rotates epochs only on a loss of effective permissions, preserving entries on downgrade", () => {
    const before = new Map([["fld_1", new Map([["a", 1], ["b", 2], ["c", 2], ["d", 1]])]]);
    const after = new Map([["fld_1", new Map([["a", 2], ["b", 2], ["c", 1], ["e", 1]])]]);
    expect(revokedLevels(before, after)).toEqual([
      { folderId: "fld_1", userId: "c", removeEntry: false },
      { folderId: "fld_1", userId: "d", removeEntry: true },
    ]);
  });
});

describe("conditional workspace writes", () => {
  it("accepts a quoted or bare strong version and create-only writes", () => {
    expect(filePrecondition()).toBeUndefined();
    expect(filePrecondition('"v1-3"')).toBe("v1-3");
    expect(filePrecondition("v1-3")).toBe("v1-3");
    expect(filePrecondition(undefined, "*")).toBeNull();
    for (const bad of ["", "*", "'invalid'", '"a","b"', 'W/"weak"', "space here"]) {
      expect(() => filePrecondition(bad)).toThrow();
    }
    expect(() => filePrecondition("v1", "*")).toThrow();
    expect(() => filePrecondition(undefined, "*", true)).toThrow();
  });
});

function storageFixture() {
  const files = new Map([["old/a", "v1"], ["old/nested/b", "v2"]]);
  const objects = [...files].map(([key, etag]) => ({ key, etag }));
  const store: WorkspaceStorage = {
    kind: "s3", list: async () => [], exists: async (key) => files.has(key),
    read: async () => null, write: async () => { throw new Error("unexpected write"); },
    async copy(from, to, etag) {
      if (files.has(to) || files.get(from) !== etag) throw new Error("conflict");
      files.set(to, etag!);
      return { etag };
    },
    async delete(key, etag) {
      if (files.get(key) !== etag) throw new Error("stale");
      files.delete(key);
    },
  };
  return { files, store, objects };
}

describe("server-side folder moves", () => {
  it("publishes the directory identity after copying all objects and before retiring originals", async () => {
    const { store, files, objects } = storageFixture();
    const moved = await moveObjects(store, objects, "old", "new", async () => {
      expect([...files.keys()].sort()).toEqual(["new/a", "new/nested/b", "old/a", "old/nested/b"]);
      return "same-id";
    });
    expect(moved).toEqual({ result: "same-id", remaining: 0 });
    expect([...files]).toEqual([["new/a", "v1"], ["new/nested/b", "v2"]]);
  });

  it("rolls back only its own copies when a destination object already exists", async () => {
    const { store, files, objects } = storageFixture();
    files.set("new/nested/b", "unrelated");
    const before = [...files];
    const publish = vi.fn(async () => true);
    await expect(moveObjects(store, objects, "old", "new", publish)).rejects.toThrow("conflict");
    expect(publish).not.toHaveBeenCalled();
    expect([...files]).toEqual(before);
  });

  it("keeps originals on invalid listings or a failed metadata transaction", async () => {
    for (const invalid of [undefined, "old/../other", "old///malformed", "oldSibling/private", "old/" + "x".repeat(1025)]) {
      const { store, files, objects } = storageFixture();
      const before = [...files];
      if (invalid) objects.push({ key: invalid, etag: "unknown" });
      await expect(moveObjects(store, objects, "old", "new", async () => { throw new Error("commit failed"); }))
        .rejects.toThrow(invalid ? StoragePathError : "commit failed");
      expect([...files]).toEqual(before);
    }
  });

  it("never deletes a source changed while the move was in progress", async () => {
    const { store, files, objects } = storageFixture();
    const result = await moveObjects(store, objects, "old", "new", async () => files.set("old/a", "v3"));
    expect(result.remaining).toBe(1);
    expect(files.get("old/a")).toBe("v3");
    expect(files.get("new/a")).toBe("v1");
  });
});
