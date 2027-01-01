import { beforeEach, describe, expect, it, vi } from "vitest";

const dbState = vi.hoisted(() => ({
  homeBytes: 0,
  ownedPrefixes: [] as Array<{ storagePrefix: string }>,
}));

vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  const { computerHomes } = await import("../src/db/schema.js");
  return { db: createSimpleSelectDb(table => table === computerHomes
    ? [{ sizeBytes: dbState.homeBytes, updatedAt: new Date(1000) }] : dbState.ownedPrefixes) };
});

import { config, loadConfig } from "../src/config.js";
import {
  WorkspaceQuotaExceededError,
  withWorkspaceMutation,
  assertWorkspaceQuota,
  getUserWorkspaceUsage,
} from "../src/storage/quota.js";
import {
  SandboxSyncSession,
  resolveSandboxMountPlans,
} from "../src/agent/sandbox-sync.js";
import { executeFileTransfer } from "../src/agent/file-transfer.js";
import { createFakeStorage, sha256Hex as sha } from "./helpers/memory-storage.js";
import { createFakeSandbox } from "./helpers/fake-sandbox.js";

function makeFakeStorage(initial: Record<string, string>) {
  return createFakeStorage({ initial });
}

function makeFakeSandbox() {
  return createFakeSandbox({ id: "sbx-quota-1", scanMode: "legacy" });
}

describe("workspace storage quota", () => {
  beforeEach(() => {
    dbState.homeBytes = 0;
    dbState.ownedPrefixes = [
      { storagePrefix: "users/u1/workspace" },
      { storagePrefix: "workspaces/ws-extra" },
    ];
  });

  it("uses an owner-wide delta for ordinary writes and recounts after interrupted or untracked mutations", async () => {
    const prefix = "users/u1/workspace";
    const { storage, listCalls, head } = makeFakeStorage({
      [prefix + "/.offload/bg-1.log"]: "large platform output",
      [prefix + "/.screenshots/s.webp"]: "preview",
      [prefix + "/notes/.offload/project.txt"]: "mine",
      "workspaces/ws-extra/old": "other",
    });
    const save = (path: string, value: string, crash = false) => withWorkspaceMutation("u1", async usage => {
      const projected = await assertWorkspaceQuota({
        ownerUserId: "u1", usage, storage, existingKey: path, newBytes: value.length, quotaBytes: 26,
      });
      await storage.write(path, value);
      if (crash) throw new Error("interrupted");
      return projected;
    });
    expect(await save(prefix + "/one", "123")).toBe(12);
    dbState.homeBytes = 3;
    expect(await save("workspaces/ws-extra/old", "shorter")).toBe(17);
    expect(await save(prefix + "/two", "12")).toBe(19);
    expect(listCalls).toHaveLength(2);
    expect(head).toHaveBeenCalledTimes(2);
    await expect(save(prefix + "/two", "12345", true)).rejects.toThrow("interrupted");
    expect(await save(prefix + "/one", "0")).toBe(20);
    expect(listCalls).toHaveLength(4);
    await withWorkspaceMutation("u1", () => storage.write(prefix + "/three", "12345"));
    await expect(save(prefix + "/four", "xx")).rejects.toMatchObject({ status: 413, usedBytes: 25 });
    expect(listCalls).toHaveLength(6);
  });

  it("sets one 2 GiB disk by default, respects an explicit quota and maps legacy limits", () => {
    const env = { NODE_ENV: "test" };
    const unit = 1024 ** 2;
    expect(loadConfig(env).workspaceQuotaBytes).toBe(2048 * unit);
    expect(loadConfig({ ...env, OVO_WORKSPACE_QUOTA_MB: "800", OVO_COMPUTER_HOME_MB: "600" }).workspaceQuotaBytes).toBe(800 * unit);
    const custom = loadConfig({ ...env, OVO_COMPUTER_DISK_MB: "32", OVO_COMPUTER_HOME_MB: "0", OVO_WORKSPACE_QUOTA_MB: "800" });
    expect(custom.workspaceQuotaBytes).toBe(32 * unit);
    expect(custom.persistComputerHome).toBe(false);
    expect(loadConfig({ ...env, OVO_PERSIST_COMPUTER_HOME: "false" }).persistComputerHome).toBe(false);
  });

  it("charges the latest environment, files and skills together and lets an over-quota user shrink a file", async () => {
    const target = "users/u1/workspace/report.txt";
    const { storage } = makeFakeStorage({
      [target]: "1234", "workspaces/ws-extra/notes": "56", "users/u1/workspace/.ovo/skills/demo/SKILL.md": "7",
      "users/u1/workspace/.ovo/skills/.index.json": "generated", "users/u2/workspace/foreign": "other",
      "computers/u1/snapshot": "system", "cache/archives/latest": "compressed",
    });
    dbState.homeBytes = 13;
    const usage = await getUserWorkspaceUsage("u1", storage, target);
    expect(usage).toEqual({ usedBytes: 20, existingBytes: 4, savedAt: new Date(1000) });
    const write = { ownerUserId: "u1", storage, existingKey: target, quotaBytes: 20 };
    await expect(assertWorkspaceQuota({ ...write, newBytes: 4 })).resolves.toBe(20);
    await expect(assertWorkspaceQuota({ ...write, newBytes: 5 })).rejects.toMatchObject({ status: 413, usedBytes: 20 });
    await expect(assertWorkspaceQuota({ ...write, newBytes: 2, quotaBytes: 15 })).resolves.toBe(18);
    dbState.homeBytes = -1;
    await expect(getUserWorkspaceUsage("u1", storage)).rejects.toThrow("Invalid saved computer size");
  });

  it("constructs WorkspaceQuotaExceededError with HTTP 413 and quota_exceeded code", () => {
    const err = new WorkspaceQuotaExceededError(150, 100, 10);
    expect(err.status).toBe(413);
    expect(err.code).toBe("quota_exceeded");
    expect(err.usedBytes).toBe(150);
    expect(err.quotaBytes).toBe(100);
    expect(err.requestedBytes).toBe(10);
    expect(err.message).toMatch(/quota exceeded/i);
  });

  it("allows replacing an existing key within quota and rejects when projected usage exceeds quota", async () => {
    const { storage } = makeFakeStorage({
      "users/u1/workspace/existing.bin": "0123456789", // 10 bytes
      "workspaces/ws-extra/other.bin": "abcde", // 5 bytes (total = 15)
    });

    // Replacing existing 10-byte file with 10 bytes keeps total at 15 <= 15.
    await expect(
      assertWorkspaceQuota({
        ownerUserId: "u1",
        storage: storage as WorkspaceStorage,
        existingKey: "users/u1/workspace/existing.bin",
        newBytes: 10,
        quotaBytes: 15,
      }),
    ).resolves.toBe(15);

    // Replacing with 11 bytes pushes projected usage to 16 > 15.
    await expect(
      assertWorkspaceQuota({
        ownerUserId: "u1",
        storage: storage as WorkspaceStorage,
        existingKey: "users/u1/workspace/existing.bin",
        newBytes: 11,
        quotaBytes: 15,
      }),
    ).rejects.toMatchObject({ status: 413, code: "quota_exceeded" });

    // Adding a brand-new 1-byte file pushes projected usage to 16 > 15.
    await expect(
      assertWorkspaceQuota({
        ownerUserId: "u1",
        storage: storage as WorkspaceStorage,
        newBytes: 1,
        quotaBytes: 15,
      }),
    ).rejects.toThrow(WorkspaceQuotaExceededError);
  });

  it("SandboxSyncSession.pushAll() fast-skips identical remote hashes and skips+warns when quota would be exceeded", async () => {
    const { store, write, storage } = makeFakeStorage({
      "users/u1/workspace/same.txt": "hello world", // 11 bytes
    });
    const { fs, sandbox } = makeFakeSandbox();
    const plans = resolveSandboxMountPlans([
      {
        id: "ws-def",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        role: "admin",
        writable: true,
        isDefault: true,
      },
    ]);

    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();

    // Put a file in sandbox matching remote bytes without changing baseline via pullAll:
    // add remote file after pullAll so baseline does NOT contain it, then place identical bytes in sandbox.
    store.set("users/u1/workspace/already-synced.txt", Buffer.from("identical bytes", "utf8"));
    fs.set("/home/ovo/already-synced.txt", Buffer.from("identical bytes", "utf8"));

    const skipPush = await session.pushAll();
    expect(skipPush.pushedFiles).toBe(0);
    expect(skipPush.skippedFiles).toBe(0);
    expect(skipPush.warnings).toEqual([]);
    expect(write).not.toHaveBeenCalled();

    // Now test quota enforcement on a new file write.
    const originalQuota = config.workspaceQuotaBytes;
    Object.defineProperty(config, "workspaceQuotaBytes", {
      value: 30, // already used: 11 + 15 = 26 bytes
      writable: true,
      configurable: true,
    });
    try {
      fs.set("/home/ovo/too-big.txt", Buffer.from("12345", "utf8")); // 26 + 5 = 31 > 30
      const quotaPush = await session.pushAll();
      expect(quotaPush.pushedFiles).toBe(0);
      expect(quotaPush.skippedFiles).toBe(1);
      expect(quotaPush.warnings.some((w) => w.includes("quota exceeded"))).toBe(true);
      expect(write).not.toHaveBeenCalled();
      expect(store.has("users/u1/workspace/too-big.txt")).toBe(false);
    } finally {
      Object.defineProperty(config, "workspaceQuotaBytes", {
        value: originalQuota,
        writable: true,
        configurable: true,
      });
    }
  });

  it("enforces quota on server->server file_transfer copy and attaches ownerUserId only on persistent device->server tickets", async () => {
    const { store, storage } = makeFakeStorage({
      "users/u1/workspace/source.txt": "0123456789", // 10 bytes
    });
    const fullStorage = {
      ...storage,
      async exists(key: string) {
        return store.has(key);
      },
    };
    const originalQuota = config.workspaceQuotaBytes;
    Object.defineProperty(config, "workspaceQuotaBytes", {
      value: 15, // 10 used -> copying another 10 bytes = 20 > 15
      writable: true,
      configurable: true,
    });
    try {
      await expect(
        executeFileTransfer(
          { userId: "u1", runId: "r1", workspacePrefix: "users/u1/workspace", storage: fullStorage },
          { src_device: "cloud", src_path: "source.txt", dst_device: "cloud", dst_path: "copy.txt", mode: "copy" },
        ),
      ).rejects.toThrow(WorkspaceQuotaExceededError);
      expect(store.has("users/u1/workspace/copy.txt")).toBe(false);
    } finally {
      Object.defineProperty(config, "workspaceQuotaBytes", {
        value: originalQuota,
        writable: true,
        configurable: true,
      });
    }

    const issuedTickets: Array<{ ownerUserId?: string | null; storageKey: string }> = [];
    const issueTicket = vi.fn(async (input: { ownerUserId?: string | null; storageKey: string }) => {
      issuedTickets.push(input);
      return `t-${issuedTickets.length}`;
    });
    const callDevice = vi.fn(async (_dev: string, tool: string) => {
      if (tool === "file_manifest") {
        return { content: [{ type: "text", text: JSON.stringify({ kind: "file", totalBytes: 5, files: [{ relPath: "a.bin", size: 5 }] }) }] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ transferredFiles: 1, transferredBytes: 5 }) }] };
    });
    const resolveDevice = vi.fn(async (_u: string, target: string) => ({ deviceId: `id-${target}`, name: target }));

    // Persistent device -> server sets ownerUserId.
    await executeFileTransfer(
      { userId: "u1", runId: "r1", workspacePrefix: "users/u1/workspace", storage: fullStorage },
      { src_device: "laptop", src_path: "a.bin", dst_device: "cloud", dst_path: "inbox/a.bin" },
      { callDevice, resolveDevice, issueTicket },
    );
    expect(issuedTickets[0]?.ownerUserId).toBe("u1");

    // Ephemeral device -> device relay omits ownerUserId.
    await executeFileTransfer(
      { userId: "u1", runId: "r1", workspacePrefix: "users/u1/workspace", storage: fullStorage },
      { src_device: "laptop", src_path: "a.bin", dst_device: "desktop", dst_path: "a.bin" },
      { callDevice, resolveDevice, issueTicket },
    );
    expect(issuedTickets[1]?.ownerUserId).toBeUndefined();

    // Writing into a shared workspace charges the destination workspace owner, not the caller.
    await executeFileTransfer(
      {
        userId: "u-collaborator",
        ownerUserId: "u-owner",
        runId: "r1",
        workspacePrefix: "workspaces/shared-ws",
        storage: fullStorage,
      },
      { src_device: "laptop", src_path: "a.bin", dst_device: "cloud", dst_path: "inbox/shared.bin" },
      { callDevice, resolveDevice, issueTicket },
    );
    expect(issuedTickets.at(-1)?.ownerUserId).toBe("u-owner");
  });

  it("grants non-owner org members workspace access strictly via resource_shares, never implicit orgId", async () => {
    const { resolveResourceRole } = await import("../src/security/access.js");
    const makeAccessDb = (shares: Array<{ role: "viewer" | "editor" | "admin" }>) => {
      let step = 0;
      return {
        select: () => ({
          from: () => ({
            where: () => {
              step += 1;
              if (step === 1) {
                return {
                  limit: async () => [{ ownerUserId: "u-owner" }],
                };
              }
              return Promise.resolve(shares);
            },
          }),
        }),
      } as never;
    };
    const ctx = { orgIds: ["org-1"], groupIds: [] };
    expect(await resolveResourceRole("u-member", "workspace", "ws-1", makeAccessDb([]), ctx)).toBeNull();
    expect(
      await resolveResourceRole("u-member", "workspace", "ws-1", makeAccessDb([{ role: "editor" }]), ctx),
    ).toBe("editor");
    expect(await resolveResourceRole("u-owner", "workspace", "ws-1", makeAccessDb([]), ctx)).toBe("admin");
  });
});
