import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceStorage } from "../src/storage/index.js";
import type { FileRoot } from "../src/workspaces/folder-access.js";

const state = vi.hoisted(() => {
  const store = new Map<string, { data: Buffer; etag: string }>();
  let seq = 0;
  const cfg = {
    device: { id: "dev-a", ownerUserId: "u1", revoked: false },
    deviceAcl: true, folderRead: true, folderWrite: true,
    onAfterRead: undefined as (() => void) | undefined, onBeforeSave: undefined as (() => void) | undefined,
  };
  const toBuf = (d: Uint8Array | Buffer | string) => (typeof d === "string" ? Buffer.from(d, "utf8") : Buffer.from(d));
  const put = (key: string, content: string): string => {
    const etag = `etag-v${++seq}`; store.set(key, { data: Buffer.from(content, "utf8"), etag }); return etag;
  };
  const read = vi.fn(async (key: string) => { const e = store.get(key); return e ? Buffer.from(e.data) : null; });
  const readWithMeta = vi.fn(async (key: string) => {
    const e = store.get(key); cfg.onAfterRead?.();
    return e ? { data: Buffer.from(e.data), etag: e.etag } : null;
  });
  const head = vi.fn(async (key: string) => { const e = store.get(key); return e ? { size: e.data.byteLength, etag: e.etag } : null; });
  const write = vi.fn(async (key: string, data: Uint8Array | Buffer | string) => { store.set(key, { data: toBuf(data), etag: `etag-v${++seq}` }); });
  const writeWithMeta = vi.fn(async (key: string, data: Uint8Array | Buffer | string, _ct?: string, exp?: string | null) => {
    const cur = store.get(key);
    if ((exp === null && cur) || (typeof exp === "string" && cur?.etag !== exp)) throw new Error("PreconditionFailed");
    const etag = `etag-v${++seq}`; store.set(key, { data: toBuf(data), etag }); return { etag };
  });
  const del = vi.fn(async (key: string, etag?: string) => {
    if (etag && store.get(key)?.etag !== etag) throw new Error("ETagMismatch");
    store.delete(key);
  });
  const list = vi.fn(async (prefix: string) => {
    const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
    return [...store.entries()].filter(([k]) => k.startsWith(p)).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, e]) => ({ key, size: e.data.byteLength, etag: e.etag }));
  });
  const ctxStorage: WorkspaceStorage = { kind: "s3", list, read, write, delete: del, exists: async (k: string) => store.has(k), head };
  const workspaceStorage = { ...ctxStorage, readWithMeta, writeWithMeta };
  const invalidateArchive = vi.fn(async () => undefined);
  const reset = () => {
    store.clear(); seq = 0; cfg.device = { id: "dev-a", ownerUserId: "u1", revoked: false };
    cfg.deviceAcl = cfg.folderRead = cfg.folderWrite = true; cfg.onAfterRead = cfg.onBeforeSave = undefined;
  };
  return { store, cfg, put, readWithMeta, writeWithMeta, del, ctxStorage, workspaceStorage, invalidateArchive, reset };
});

vi.mock("../src/db/index.js", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () =>
    state.cfg.device.revoked ? [] : [{ id: state.cfg.device.id, ownerUserId: state.cfg.device.ownerUserId }] }) }) }) },
}));
vi.mock("../src/storage/index.js", async (orig) => ({ ...(await orig<typeof import("../src/storage/index.js")>()), workspaceStorage: state.workspaceStorage }));
vi.mock("../src/security/access.js", async (orig) => {
  const actual = await orig<typeof import("../src/security/access.js")>();
  return { ...actual, assertResourceAccess: vi.fn(async () => { if (!state.cfg.deviceAcl) throw new actual.AccessDeniedError("revoked"); }) };
});
vi.mock("../src/workspaces/folder-access.js", async (orig) => {
  const actual = await orig<typeof import("../src/workspaces/folder-access.js")>();
  const { AccessDeniedError } = await import("../src/security/access.js");
  return {
    ...actual,
    assertFolderAccess: vi.fn(async () => { if (!state.cfg.folderRead) throw new AccessDeniedError("revoked"); }),
    assertFolderWrite: vi.fn(async () => { if (!state.cfg.folderWrite) throw new AccessDeniedError("revoked"); }),
  };
});
vi.mock("../src/storage/quota.js", async (orig) => ({
  ...(await orig<typeof import("../src/storage/quota.js")>()),
  assertWorkspaceQuota: vi.fn(async () => undefined),
  withWorkspaceMutation: vi.fn(async (_owner: string, fn: () => Promise<unknown>) => { state.cfg.onBeforeSave?.(); return fn(); }),
}));
vi.mock("../src/agent/workspace-archive-cache.js", async (orig) => ({ ...(await orig<typeof import("../src/agent/workspace-archive-cache.js")>()), invalidateWorkspaceArchive: state.invalidateArchive }));

import { closeTransferBatch, deviceTransferRoutes, issueTransferTicketAsync } from "../src/mcp/transfer-tickets.js";
import { executeFileTransfer } from "../src/agent/file-transfer.js";

const ROOT: FileRoot = { ownerUserId: "u1", workspaceId: "ws-1", storagePrefix: "users/u1/workspace" };
const KEY = `${ROOT.storagePrefix}/doc.txt`;
const AUTH = { authorization: "Bearer dev-token" };
const issue = (direction: "download" | "upload", maxBytes: number, expected: string | null, opts: { receipt?: boolean; key?: string } = {}) =>
  issueTransferTicketAsync({
    deviceId: "dev-a", direction, storageKey: opts.key ?? KEY, maxBytes, requireReceipt: opts.receipt,
    ...(direction === "upload" ? { ownerUserId: ROOT.ownerUserId } : {}),
    authorization: { userId: "u1", deviceOwnerId: "u1", source: { kind: "file", root: ROOT, expected } },
  });
const getReq = (t: string) => deviceTransferRoutes.request(`/api/internal/device-transfer/${t}`, { headers: AUTH });
const putReq = (t: string, body: string) => deviceTransferRoutes.request(`/api/internal/device-transfer/${t}`, { method: "PUT", headers: AUTH, body });
const moveCtx = (runId: string) => ({ userId: "u1", ownerUserId: "u1", workspaceId: "ws-1", workspacePrefix: ROOT.storagePrefix, runId, storage: state.ctxStorage });
const pullItems = (args: Record<string, unknown>) =>
  Array.isArray(args.items)
    ? args.items.filter((x): x is { relPath: string; ticket: string } =>
        !!x && typeof x === "object" && "ticket" in x && typeof x.ticket === "string" && "relPath" in x && typeof x.relPath === "string")
    : [];

describe("transfer ticket security, conflicts, and move receipts", () => {
  beforeEach(() => { state.reset(); vi.clearAllMocks(); });

  it("blocks revocation before and during GET/PUT without writing or recording receipts", async () => {
    const etag = state.put(KEY, "hello");
    const tRevoked = await issue("download", 5, etag, { receipt: true });
    state.cfg.device.revoked = true;
    expect((await getReq(tRevoked)).status).toBe(401);
    expect((await putReq(await issue("upload", 5, etag), "world")).status).toBe(401);
    expect(state.readWithMeta).not.toHaveBeenCalled();

    state.cfg.device.revoked = false; state.cfg.folderRead = false;
    const tAcl = await issue("download", 5, etag, { receipt: true });
    expect((await getReq(tAcl)).status).toBe(403);
    expect(state.readWithMeta).not.toHaveBeenCalled();
    state.cfg.folderRead = true;
    expect((await getReq(tAcl)).status).toBe(404);

    state.cfg.deviceAcl = false;
    expect((await putReq(await issue("upload", 5, etag), "world")).status).toBe(403);
    state.cfg.deviceAcl = true;

    for (const revoke of [() => { state.cfg.device.revoked = true; }, () => { state.cfg.folderRead = false; }]) {
      state.cfg.device.revoked = false; state.cfg.folderRead = true; state.cfg.onAfterRead = revoke;
      const t = await issue("download", 5, etag, { receipt: true });
      expect((await getReq(t)).status).toBe(403);
      await expect(closeTransferBatch([t], true)).rejects.toThrow(/Originals kept/);
    }
    state.cfg.onAfterRead = undefined; state.cfg.folderRead = true;

    for (const revoke of [() => { state.cfg.device.revoked = true; }, () => { state.cfg.folderWrite = false; }]) {
      state.cfg.device.revoked = false; state.cfg.folderWrite = true; state.cfg.onBeforeSave = revoke;
      expect((await putReq(await issue("upload", 5, etag), "world")).status).toBe(403);
    }
    expect(state.writeWithMeta).not.toHaveBeenCalled();
  });

  it("rejects device ownership changes before/during routes and during move RPC", async () => {
    const etag = state.put(KEY, "hello");
    const tGet = await issue("download", 5, etag, { receipt: true });
    const tPut = await issue("upload", 5, etag);
    state.cfg.device.ownerUserId = "u2";
    expect((await getReq(tGet)).status).toBe(403);
    expect((await putReq(tPut, "world")).status).toBe(403);
    expect(state.readWithMeta).not.toHaveBeenCalled();

    state.cfg.device.ownerUserId = "u1"; state.cfg.onAfterRead = () => { state.cfg.device.ownerUserId = "u2"; };
    const tMidGet = await issue("download", 5, etag, { receipt: true });
    expect((await getReq(tMidGet)).status).toBe(403);
    await expect(closeTransferBatch([tMidGet], true)).rejects.toThrow(/Originals kept/);
    state.cfg.onAfterRead = undefined;

    state.cfg.device.ownerUserId = "u1"; state.cfg.onBeforeSave = () => { state.cfg.device.ownerUserId = "u2"; };
    expect((await putReq(await issue("upload", 5, etag), "world")).status).toBe(403);
    expect(state.writeWithMeta).not.toHaveBeenCalled();
    state.cfg.onBeforeSave = undefined;

    let calls = 0;
    const callDevice = vi.fn(async () => ({}));
    const resolveDevice = vi.fn(async () => ({ deviceId: "dev-a", name: "laptop", ownerUserId: ++calls === 1 ? "u1" : "u2" }));
    await expect(executeFileTransfer(
      moveCtx("r1"), { src_device: "cloud", src_path: "doc.txt", dst_device: "laptop", dst_path: "./doc.txt", mode: "move" }, { callDevice, resolveDevice },
    )).rejects.toMatchObject({ code: "device_offline" });
    expect(callDevice).not.toHaveBeenCalled();
    expect(state.store.has(KEY)).toBe(true);
  });

  it("enforces size and ETag version conflicts on download and upload", async () => {
    const etag1 = state.put(KEY, "hello");
    const tStale = await issue("download", 5, etag1, { receipt: true });
    state.put(KEY, "world");
    expect((await getReq(tStale)).status).toBe(412);
    await expect(closeTransferBatch([tStale], true)).rejects.toThrow(/Originals kept/);

    state.put(KEY, "longer-body");
    expect((await getReq(await issue("download", 5, null))).status).toBe(413);
    const etagShort = state.put(KEY, "hi");
    expect((await getReq(await issue("download", 5, etagShort))).status).toBe(412);

    const newKey = `${ROOT.storagePrefix}/new.txt`;
    expect((await putReq(await issue("upload", 5, null, { key: newKey }), "too-long")).status).toBe(413);
    expect((await putReq(await issue("upload", 5, null, { key: newKey }), "hi")).status).toBe(409);

    state.cfg.onBeforeSave = () => { state.put(newKey, "raced"); };
    expect((await putReq(await issue("upload", 5, null, { key: newKey }), "hello")).status).toBe(412);
    expect(state.store.get(newKey)?.data.toString()).toBe("raced");

    const v1 = state.put(KEY, "old00");
    let v2 = "";
    state.cfg.onBeforeSave = () => { v2 = state.put(KEY, "other"); };
    expect((await putReq(await issue("upload", 5, v1), "hello")).status).toBe(412);
    expect(state.store.get(KEY)?.data.toString()).toBe("other");
    expect(state.writeWithMeta).not.toHaveBeenCalled();

    state.cfg.onBeforeSave = undefined;
    expect((await putReq(await issue("upload", 5, v2), "fresh")).status).toBe(200);
    expect(state.writeWithMeta).toHaveBeenCalledWith(KEY, Buffer.from("fresh"), "application/octet-stream", v2);
    expect(state.invalidateArchive).toHaveBeenCalledWith(ROOT.storagePrefix);
  });

  it("deletes move originals only after verified download receipts and unchanged ETags", async () => {
    const kA = `${ROOT.storagePrefix}/batch/a.txt`, kB = `${ROOT.storagePrefix}/batch/b.txt`;
    const etagA = state.put(kA, "alpha"); state.put(kB, "bravo!");
    const resolveDevice = vi.fn(async () => ({ deviceId: "dev-a", name: "laptop", ownerUserId: "u1" }));
    const move = { src_device: "cloud", src_path: "batch", dst_device: "laptop", dst_path: "./batch", mode: "move" as const };
    const okReply = () => ({ content: [{ type: "text", text: JSON.stringify({ transferredFiles: 2, transferredBytes: 11 }) }] });

    let skipped = "";
    const partial = vi.fn(async (_id: string, _t: string, args: Record<string, unknown>) => {
      const [first, second] = pullItems(args);
      if (!first || !second) throw new Error("expected 2 items");
      expect((await getReq(first.ticket)).status).toBe(200);
      skipped = second.ticket; return okReply();
    });
    await expect(executeFileTransfer(moveCtx("r2"), move, { callDevice: partial, resolveDevice })).rejects.toThrow(/Originals kept/);
    expect(state.store.has(kA) && state.store.has(kB)).toBe(true);
    expect(state.del).not.toHaveBeenCalled();
    expect((await getReq(skipped)).status).toBe(404);

    const raced = vi.fn(async (_id: string, _t: string, args: Record<string, unknown>) => {
      for (const item of pullItems(args)) expect((await getReq(item.ticket)).status).toBe(200);
      state.put(kB, "bravo?"); return okReply();
    });
    await expect(executeFileTransfer(moveCtx("r3"), move, { callDevice: raced, resolveDevice })).rejects.toMatchObject({ code: "conflict" });
    expect(state.store.has(kA) && state.store.has(kB)).toBe(true);
    expect(state.del).not.toHaveBeenCalled();

    const etagB2 = state.put(kB, "bravo!");
    const bodies: string[] = [];
    const full = vi.fn(async (_id: string, _t: string, args: Record<string, unknown>) => {
      for (const item of pullItems(args)) { const r = await getReq(item.ticket); expect(r.status).toBe(200); bodies.push(await r.text()); }
      return okReply();
    });
    const moved = await executeFileTransfer(moveCtx("r4"), move, { callDevice: full, resolveDevice });
    expect(moved).toMatchObject({ ok: true, mode: "move", kind: "dir", transferredFiles: 2, transferredBytes: 11 });
    expect(bodies).toEqual(["alpha", "bravo!"]);
    expect(state.store.has(kA) || state.store.has(kB)).toBe(false);
    expect(state.del).toHaveBeenCalledWith(kA, etagA); expect(state.del).toHaveBeenCalledWith(kB, etagB2);
  });
});
