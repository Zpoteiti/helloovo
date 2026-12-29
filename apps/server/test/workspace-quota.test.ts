import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbState = vi.hoisted(() => ({
  ownedPrefixes: [] as Array<{ storagePrefix: string }>,
}));

vi.mock("../src/db/index.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => dbState.ownedPrefixes,
      }),
    }),
  },
}));

import { config } from "../src/config.js";
import {
  WorkspaceQuotaExceededError,
  assertWorkspaceQuota,
} from "../src/storage/quota.js";
import {
  SandboxSyncSession,
  resolveSandboxMountPlans,
} from "../src/agent/sandbox-sync.js";
import { executeFileTransfer } from "../src/agent/file-transfer.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";
import type { WorkspaceStorage } from "../src/storage/index.js";

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeFakeStorage(initial: Record<string, string>) {
  const store = new Map<string, Buffer>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.from(v, "utf8")]),
  );
  const write = vi.fn(async (key: string, data: string | Buffer | Uint8Array) => {
    store.set(key, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
  });
  const storage: Pick<WorkspaceStorage, "list" | "read" | "write" | "delete"> = {
    async list(prefix) {
      const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
      return [...store.entries()]
        .filter(([k]) => k.startsWith(p))
        .map(([key, buf]) => ({ key, size: buf.byteLength }));
    },
    async read(key) {
      return store.get(key) ?? null;
    },
    write,
    async delete(key) {
      store.delete(key);
    },
  };
  return { store, write, storage };
}

function makeFakeSandbox() {
  const fs = new Map<string, Buffer>();
  const sandbox: SandboxInstance = {
    id: "sbx-quota-1",
    async exec(cmd) {
      if (cmd.startsWith("python3 -c ")) {
        return { exitCode: 127, stdout: "", stderr: "python3 not found" };
      }
      if (cmd.startsWith("[ ! -L ")) {
        const m = cmd.match(/^\[ ! -L '([^']+)' \]/);
        const abs = m?.[1];
        const buf = abs ? fs.get(abs) : undefined;
        if (!buf) return { exitCode: 1, stdout: "", stderr: "missing" };
        return { exitCode: 0, stdout: String(buf.byteLength), stderr: "" };
      }
      const cdMatch = cmd.match(/^if \[ -d '([^']+)' \]/);
      if (cdMatch) {
        const mount = cdMatch[1]!;
        const prefix = `${mount}/`;
        const parts: string[] = [];
        for (const [abs, buf] of fs.entries()) {
          if (!abs.startsWith(prefix)) continue;
          const rel = abs.slice(prefix.length);
          parts.push(sha(buf.toString("utf8")), String(buf.byteLength), rel);
        }
        return { exitCode: 0, stdout: parts.length ? `${parts.join("\0")}\0` : "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async readFile(p) {
      const buf = fs.get(p);
      if (!buf) throw new Error(`missing ${p}`);
      return buf;
    },
    async writeFile(p, data) {
      fs.set(p, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
    },
    async listFiles() {
      return [];
    },
    async renew() {},
    async kill() {},
    async close() {},
  };
  return { fs, sandbox };
}

describe("workspace storage quota", () => {
  beforeEach(() => {
    dbState.ownedPrefixes = [
      { storagePrefix: "users/u1/workspace" },
      { storagePrefix: "workspaces/ws-extra" },
    ];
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
        orgId: null,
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
    fs.set("/workspaces/default/already-synced.txt", Buffer.from("identical bytes", "utf8"));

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
      fs.set("/workspaces/default/too-big.txt", Buffer.from("12345", "utf8")); // 26 + 5 = 31 > 30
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
          { src_device: "server", src_path: "source.txt", dst_device: "server", dst_path: "copy.txt", mode: "copy" },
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
      { src_device: "laptop", src_path: "a.bin", dst_device: "server", dst_path: "inbox/a.bin" },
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
      { src_device: "laptop", src_path: "a.bin", dst_device: "server", dst_path: "inbox/shared.bin" },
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
