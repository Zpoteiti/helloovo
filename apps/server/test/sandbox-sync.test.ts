import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SandboxSyncSession,
  parseNulScanOutput,
  resolveSandboxMountPlans,
} from "../src/agent/sandbox-sync.js";
import type { AccessibleWorkspaceInfo } from "../src/security/access.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";
import type { WorkspaceStorage } from "../src/storage/index.js";

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeFakeStorage(initial: Record<string, string>) {
  const store = new Map<string, Buffer>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.from(v, "utf8")]),
  );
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
    async write(key, data) {
      store.set(key, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
    },
    async delete(key) {
      store.delete(key);
    },
  };
  return { store, storage };
}

function makeFakeSandbox() {
  const fs = new Map<string, Buffer>();
  const commands: string[] = [];
  let scanOverride: ((cmd: string) => string | null) | null = null;
  const sandbox: SandboxInstance = {
    id: "sbx-sync-1",
    async exec(cmd) {
      commands.push(cmd);
      if (scanOverride) {
        const out = scanOverride(cmd);
        if (out !== null) return { exitCode: 0, stdout: out, stderr: "" };
      }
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
          if (rel.includes("node_modules/") || rel.startsWith(".offload/")) continue;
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
  return {
    fs,
    commands,
    sandbox,
    setScanOverride(fn: (cmd: string) => string | null) {
      scanOverride = fn;
    },
  };
}

describe("sandbox workspace sync", () => {
  it("mounts Default at /workspace and disambiguates duplicate shared workspace names", () => {
    const workspaces: AccessibleWorkspaceInfo[] = [
      {
        id: "default-1",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        orgId: null,
        role: "admin",
        writable: true,
        isDefault: true,
      },
      {
        id: "aaaaaa111111",
        name: "Docs",
        storagePrefix: "workspaces/aaaaaa111111",
        ownerUserId: "u-owner",
        orgId: "org-1",
        role: "editor",
        writable: true,
        isDefault: false,
      },
      {
        id: "bbbbbb222222",
        name: "Docs",
        storagePrefix: "workspaces/bbbbbb222222",
        ownerUserId: "u-owner",
        orgId: "org-2",
        role: "viewer",
        writable: false,
        isDefault: false,
      },
    ];
    const plans = resolveSandboxMountPlans(workspaces);
    expect(plans.map((p) => p.mountPath)).toEqual([
      "/workspaces/default",
      "/workspaces/docs-aaaaaa",
      "/workspaces/docs-bbbbbb",
    ]);
    expect(plans[2]!.writable).toBe(false);

    // Org/owner names disambiguate colliding slugs and reserved `"default"` before falling back to short id.
    const namedPlans = resolveSandboxMountPlans([
      {
        id: "def111",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        orgId: null,
        role: "admin",
        writable: true,
        isDefault: true,
      },
      {
        id: "x11111",
        name: "Docs",
        storagePrefix: "workspaces/x1",
        ownerUserId: "u-owner",
        orgId: "o1",
        orgName: "Acme Org",
        role: "editor",
        writable: true,
        isDefault: false,
      },
      {
        id: "x22222",
        name: "Docs",
        storagePrefix: "workspaces/x2",
        ownerUserId: "u2",
        ownerName: "Alice",
        orgId: null,
        role: "viewer",
        writable: false,
        isDefault: false,
      },
      {
        id: "x33333",
        name: "default",
        storagePrefix: "workspaces/x3",
        ownerUserId: "u3",
        ownerName: "Bob",
        orgId: null,
        role: "editor",
        writable: true,
        isDefault: false,
      },
    ]);
    expect(namedPlans.map((p) => p.mountPath)).toEqual([
      "/workspaces/default",
      "/workspaces/docs-acme-org",
      "/workspaces/docs-alice",
      "/workspaces/default-bob",
    ]);
  });

  it("pulls default + shared workspaces, skips .offload, chmods read-only mounts, and pushes only writable deltas", async () => {
    const { store, storage } = makeFakeStorage({
      "users/u1/workspace/helloworld.ts": "console.log('hi');\n",
      "users/u1/workspace/.offload/big.txt": "skip me",
      "users/u1/workspace/old.txt": "delete me",
      "workspaces/ws-rw/shared.md": "rw initial",
      "workspaces/ws-ro/spec.md": "ro initial",
    });
    const { fs, commands, sandbox } = makeFakeSandbox();
    const plans = resolveSandboxMountPlans([
      {
        id: "def",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        orgId: null,
        role: "admin",
        writable: true,
        isDefault: true,
      },
      {
        id: "ws-rw",
        name: "Team RW",
        storagePrefix: "workspaces/ws-rw",
        ownerUserId: "u-owner",
        orgId: "org-1",
        role: "editor",
        writable: true,
        isDefault: false,
      },
      {
        id: "ws-ro",
        name: "Team RO",
        storagePrefix: "workspaces/ws-ro",
        ownerUserId: "u-owner",
        orgId: "org-2",
        role: "viewer",
        writable: false,
        isDefault: false,
      },
    ]);

    const session = new SandboxSyncSession(sandbox, storage, plans);
    const pulled = await session.pullAll();
    expect(pulled.pulledFiles).toBe(4);
    expect(fs.has("/workspaces/default/.offload/big.txt")).toBe(false);
    expect(fs.get("/workspaces/default/helloworld.ts")?.toString()).toContain("hi");
    expect(fs.get("/workspaces/team-rw/shared.md")?.toString()).toBe("rw initial");
    expect(fs.get("/workspaces/team-ro/spec.md")?.toString()).toBe("ro initial");
    expect(commands.some((c) => c.includes("chmod -R a-w '/workspaces/team-ro'"))).toBe(true);

    // Simulate edits inside sandbox: create, modify, delete, and unauthorized edit in ro mount.
    fs.set("/workspaces/default/out.txt", Buffer.from("generated"));
    fs.set("/workspaces/default/helloworld.ts", Buffer.from("console.log('updated');\n"));
    fs.delete("/workspaces/default/old.txt");
    fs.set("/workspaces/team-rw/shared.md", Buffer.from("rw edited"));
    fs.set("/workspaces/team-ro/spec.md", Buffer.from("should NOT push"));
    fs.set("/workspaces/default/node_modules/pkg/index.js", Buffer.from("ignore"));

    const pushed = await session.pushAll();
    expect(pushed.pushedFiles).toBe(3);
    expect(pushed.deletedFiles).toBe(1);
    expect(store.get("users/u1/workspace/out.txt")?.toString()).toBe("generated");
    expect(store.get("users/u1/workspace/helloworld.ts")?.toString()).toContain("updated");
    expect(store.has("users/u1/workspace/old.txt")).toBe(false);
    expect(store.get("workspaces/ws-rw/shared.md")?.toString()).toBe("rw edited");
    expect(store.get("workspaces/ws-ro/spec.md")?.toString()).toBe("ro initial");
    expect(store.has("users/u1/workspace/node_modules/pkg/index.js")).toBe(false);
  });

  it("mirrors live cloud writes into an already-pulled sandbox", async () => {
    const { storage } = makeFakeStorage({});
    const { fs, sandbox } = makeFakeSandbox();
    const plans = resolveSandboxMountPlans([
      {
        id: "def",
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
    await session.mirrorWrite("users/u1/workspace", "src/new.ts", "export const x = 1;\n");
    expect(fs.get("/workspaces/default/src/new.ts")?.toString()).toBe("export const x = 1;\n");
  });

  it("parses NUL-delimited scans safely and refuses symlinks, oversized reads, and shared conflicts", async () => {
    const parsed = parseNulScanOutput(
      ["abc", "12", "normal.txt", "def", "4", "weird\nname.txt", ""].join("\0"),
    );
    expect(parsed).toEqual([
      { hash: "abc", size: 12, relPath: "normal.txt" },
      { hash: "def", size: 4, relPath: "weird\nname.txt" },
    ]);

    const { store, storage } = makeFakeStorage({
      "workspaces/team/shared.md": "v1",
      "workspaces/team/gone.md": "keep-if-changed",
    });
    const { fs, sandbox, setScanOverride } = makeFakeSandbox();
    const plans = resolveSandboxMountPlans([
      {
        id: "team",
        name: "Team",
        storagePrefix: "workspaces/team",
        ownerUserId: "u-owner",
        orgId: "org-1",
        role: "editor",
        writable: true,
        isDefault: false,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();

    // Simulate another run updating both files remotely before our push.
    store.set("workspaces/team/shared.md", Buffer.from("v2-from-other-run", "utf8"));
    store.set("workspaces/team/gone.md", Buffer.from("v2-must-not-delete", "utf8"));
    fs.set("/workspaces/team/shared.md", Buffer.from("v2-from-this-run", "utf8"));
    fs.delete("/workspaces/team/gone.md");

    const pushed = await session.pushAll();
    expect(pushed.pushedFiles).toBe(0);
    expect(pushed.deletedFiles).toBe(0);
    expect(store.get("workspaces/team/shared.md")?.toString()).toBe("v2-from-other-run");
    expect(store.get("workspaces/team/gone.md")?.toString()).toBe("v2-must-not-delete");
    expect(pushed.warnings.length).toBeGreaterThanOrEqual(2);

    // Simulate python3 O_NOFOLLOW rejecting a symlink (exit 42) and oversize file (exit 44).
    const execOrig = sandbox.exec.bind(sandbox);
    sandbox.exec = async (cmd, opts) => {
      if (cmd.startsWith("python3 -c ") && cmd.includes("evil-link")) {
        return { exitCode: 42, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("python3 -c ") && cmd.includes("big.bin")) {
        return { exitCode: 44, stdout: "", stderr: "" };
      }
      return execOrig(cmd, opts);
    };
    setScanOverride((cmd) => {
      if (cmd.startsWith("if [ -d ")) {
        return [sha("x"), "1", "evil-link", sha("y"), "1", "big.bin", ""].join("\0");
      }
      return null;
    });
    const secPush = await session.pushAll();
    expect(secPush.pushedFiles).toBe(0);
    expect(secPush.skippedFiles).toBeGreaterThanOrEqual(2);
    expect(store.has("workspaces/team/evil-link")).toBe(false);
    expect(store.has("workspaces/team/big.bin")).toBe(false);
  });

  it("uploads changed files concurrently and re-probes direct transfer after tools are installed", async () => {
    const { store, storage } = makeFakeStorage({});
    let presignAvailable = false;
    const origWrite = storage.write.bind(storage);
    let inFlight = 0;
    let maxInFlight = 0;
    storage.write = async (key, bytes, contentType) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      try {
        return await origWrite(key, bytes, contentType);
      } finally {
        inFlight -= 1;
      }
    };
    (storage as { presignGet?: (k: string) => Promise<string> }).presignGet = async (k) =>
      `https://r2.example/get/${k}`;
    (storage as { presignPut?: (k: string) => Promise<string> }).presignPut = async (k) =>
      `https://r2.example/put/${k}`;

    const { fs, sandbox } = makeFakeSandbox();
    const execOrig = sandbox.exec.bind(sandbox);
    let probeCalls = 0;
    sandbox.exec = async (cmd, opts) => {
      if (cmd.includes("command -v curl")) {
        probeCalls += 1;
        return { exitCode: presignAvailable ? 0 : 127, stdout: "", stderr: "" };
      }
      return execOrig(cmd, opts);
    };

    const plans = resolveSandboxMountPlans([
      {
        id: "p1",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        orgId: null,
        role: "owner",
        writable: true,
        isDefault: true,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();
    expect(probeCalls).toBe(1);
    expect(session.isDirectTransferEnabled).toBe(false);

    for (let i = 0; i < 12; i += 1) {
      fs.set(`/workspaces/default/skills/s${i}/SKILL.md`, Buffer.from(`skill-${i}`, "utf8"));
    }
    const pushRes = await session.pushAll();
    expect(pushRes.pushedFiles).toBe(12);
    expect(probeCalls).toBe(2);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(store.size).toBe(12);

    // Once curl is installed, the next pushAll() re-probes and enables direct transfer.
    presignAvailable = true;
    await session.pushAll();
    expect(probeCalls).toBe(3);
    expect(session.isDirectTransferEnabled).toBe(true);
  });
});
