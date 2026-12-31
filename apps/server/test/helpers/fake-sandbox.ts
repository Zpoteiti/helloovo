import { vi } from "vitest";
import { getRedisClient } from "../../src/infra/redis.js";
import { resolveSandboxMountPlans } from "../../src/agent/sandbox-sync.js";
import type { AccessibleWorkspaceInfo } from "../../src/security/access.js";
import type { SandboxInstance, SandboxProvider } from "../../src/agent/sandbox.js";
import { sha256Hex } from "./memory-storage.js";

export function makeTestMountPlan(
  overrides: Partial<AccessibleWorkspaceInfo> & { storagePrefix: string },
) {
  return resolveSandboxMountPlans([
    {
      id: "ws-test",
      name: "Default",
      ownerUserId: "u1",
      role: "admin",
      writable: true,
      isDefault: true,
      ...overrides,
    },
  ])[0]!;
}

export interface FakeSandboxOptions {
  id?: string;
  provider?: string;
  initial?: Record<string, string | Buffer>;
  mountRoot?: string;
  curlPresent?: boolean;
  curlExitCode?: number;
  archiveFiles?: Record<string, string>;
  scanMode?: "batched" | "legacy" | "none";
  skipNoiseDirs?: boolean;
  extraExec?: (
    cmd: string,
    fs: Map<string, Buffer>,
  ) => { exitCode: number; stdout: string; stderr: string } | null | undefined;
}

export function createFakeSandbox(opts: FakeSandboxOptions = {}) {
  const fs = new Map<string, Buffer>(
    Object.entries(opts.initial ?? {}).map(([k, v]) => [
      k,
      typeof v === "string" ? Buffer.from(v, "utf8") : Buffer.from(v),
    ]),
  );
  const commands: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const scanMode = opts.scanMode ?? "batched";
  const curlPresent = opts.curlPresent ?? true;
  let scanOverride: ((cmd: string) => string | null) | null = null;

  const isIgnored = (rel: string) =>
    Boolean(opts.skipNoiseDirs) &&
    (rel.includes("node_modules/") || rel.startsWith(".offload/") || rel.startsWith(".sync-cache/"));

  const exec = vi.fn(async (cmd: string) => {
    commands.push(cmd);
    if (scanOverride) {
      const out = scanOverride(cmd);
      if (out !== null) return { exitCode: 0, stdout: out, stderr: "" };
    }
    const extra = opts.extraExec?.(cmd, fs);
    if (extra) return extra;
    if (cmd.includes("command -v curl")) {
      return { exitCode: curlPresent ? 0 : 127, stdout: "", stderr: "" };
    }
    if (cmd.includes("readlink -f --")) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (cmd.includes("sha256sum -z -- ")) {
      const mount = opts.mountRoot ?? "/workspaces/default";
      const quoted = cmd.split("sha256sum -z -- ")[1] ?? "";
      const rels = [...quoted.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) =>
        m[1]!.replace(/'\\''/g, "'"),
      );
      const stdout = rels
        .map((rel) => {
          const buf = fs.get(`${mount}/${rel}`);
          return buf ? `${sha256Hex(buf)}  ${rel}\0` : "";
        })
        .join("");
      return { exitCode: 0, stdout, stderr: "" };
    }
    if (cmd.includes("# ovo-safe-reconcile")) {
      const [mount, rel, prior, tmp] = JSON.parse(Buffer.from(cmd.split(" ").at(-1)!, "base64").toString()) as
        [string, string, string | null, string | null];
      const path = mount + "/" + rel;
      const current = fs.get(path);
      const safe = current ? sha256Hex(current) === prior : !tmp || !prior;
      if (safe && tmp) fs.set(path, fs.get(tmp)!);
      if (safe && !tmp) fs.delete(path);
      if (tmp) fs.delete(tmp);
      return { exitCode: 0, stdout: safe ? "ok" : "changed", stderr: "" };
    }
    if (cmd.startsWith("python3 -c ")) {
      return { exitCode: 127, stdout: "", stderr: "python3 not found" };
    }
    if (cmd.startsWith("[ ! -L ")) {
      const m = cmd.match(/^\[ ! -L '([^']+)' \]/);
      const buf = m?.[1] ? fs.get(m[1]) : undefined;
      return buf
        ? { exitCode: 0, stdout: String(buf.byteLength), stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "missing" };
    }
    if (cmd.includes("curl ") && opts.curlExitCode && opts.curlExitCode !== 0) {
      return { exitCode: opts.curlExitCode, stdout: "", stderr: "network error" };
    }
    if (cmd.includes("create-dirs")) {
      for (const match of cmd.matchAll(/^output = "([^"]+)"$/gm)) {
        fs.set(match[1]!, Buffer.from("downloaded", "utf8"));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (cmd.includes("tar -xzf") && opts.archiveFiles) {
      const mount = cmd.match(/-C '([^']+)'/)?.[1] ?? opts.mountRoot ?? "/workspace";
      for (const [rel, body] of Object.entries(opts.archiveFiles)) {
        fs.set(`${mount}/${rel}`, Buffer.from(body, "utf8"));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (scanMode === "batched" && cmd.includes("__OVO_SIZES__")) {
      const mount = cmd.match(/^if \[ -d '([^']+)' \]/)?.[1] ?? opts.mountRoot ?? "/workspaces/default";
      const prefix = `${mount}/`;
      const hashes: string[] = [];
      const sizes: string[] = [];
      for (const [abs, buf] of fs.entries()) {
        if (!abs.startsWith(prefix)) continue;
        const rel = abs.slice(prefix.length);
        if (isIgnored(rel)) continue;
        hashes.push(`${sha256Hex(buf)}  ./${rel}`);
        sizes.push(String(buf.byteLength), `./${rel}`);
      }
      return {
        exitCode: 0,
        stdout: `${hashes.join("\0")}\0__OVO_SIZES__\0${sizes.join("\0")}\0`,
        stderr: "",
      };
    }
    if (scanMode === "legacy") {
      const cdMatch = cmd.match(/^if \[ -d '([^']+)' \]/);
      if (cdMatch) {
        const prefix = `${cdMatch[1]!}/`;
        const parts: string[] = [];
        for (const [abs, buf] of fs.entries()) {
          if (!abs.startsWith(prefix)) continue;
          const rel = abs.slice(prefix.length);
          if (isIgnored(rel)) continue;
          parts.push(sha256Hex(buf), String(buf.byteLength), rel);
        }
        return { exitCode: 0, stdout: parts.length ? `${parts.join("\0")}\0` : "", stderr: "" };
      }
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  });

  const renew = vi.fn(async () => undefined);
  const kill = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const sandbox: SandboxInstance = {
    id: opts.id ?? "sbx-fake-1",
    ...(opts.provider ? { provider: opts.provider } : {}),
    exec,
    async readFile(p) {
      const buf = fs.get(p);
      if (!buf) throw new Error(`missing ${p}`);
      return buf;
    },
    async writeFile(p, data) {
      const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
      fs.set(p, buf);
      writes.push({ path: p, content: buf.toString("utf8") });
    },
    async listFiles() {
      return [];
    },
    renew,
    kill,
    close,
  };

  return {
    fs,
    commands,
    writes,
    exec,
    renew,
    kill,
    close,
    sandbox,
    setScanOverride(fn: (cmd: string) => string | null) {
      scanOverride = fn;
    },
  };
}

export function createFakeSandboxProvider(
  opts: { warmTtlSeconds?: number; maxActive?: number; idPrefix?: string } = {},
) {
  let seq = 0;
  const created: Array<ReturnType<typeof createFakeSandbox>> = [];
  const connectedIds: string[] = [];
  const byId = new Map<string, ReturnType<typeof createFakeSandbox>>();
  const idPrefix = opts.idPrefix ?? "sbx";

  const provider: SandboxProvider = {
    enabled: true,
    kind: "opensandbox",
    warmTtlSeconds: opts.warmTtlSeconds ?? 900,
    maxActive: opts.maxActive ?? 2,
    create: vi.fn(async () => {
      seq += 1;
      const tracker = createFakeSandbox({ id: `${idPrefix}-${seq}`, scanMode: "none" });
      created.push(tracker);
      byId.set(tracker.sandbox.id, tracker);
      return tracker.sandbox;
    }),
    connect: vi.fn(async (sandboxId: string) => {
      connectedIds.push(sandboxId);
      const existing = byId.get(sandboxId);
      if (!existing) throw new Error(`Sandbox not found: ${sandboxId}`);
      return existing.sandbox;
    }),
  };

  return { provider, created, connectedIds, byId };
}

/**
 * Installs in-memory Lua emulation for workspace archive cache scripts
 * (gen increment, monotonic CAS, and exact-gen pointer swap) on the active test Redis client.
 */
export function installArchiveLuaSupport(opts: { spy?: boolean; monotonicCas?: boolean } = {}): void {
  const client = getRedisClient();
  const origEval = client.eval.bind(client);
  const enableMonotonic = opts.monotonicCas ?? true;
  const handler = async (script: string, numkeys: number, ...args: (string | number)[]) => {
    if (script.includes('redis.call("incr", KEYS[1])')) {
      const genKey = String(args[0]);
      const archKey = String(args[1]);
      const cur = Number.parseInt((await client.get(genKey)) ?? "0", 10);
      const next = Number.isFinite(cur) ? cur + 1 : 1;
      await client.set(genKey, String(next));
      await client.del(archKey);
      return next;
    }
    if (enableMonotonic && script.includes("local snapshotGen = tonumber")) {
      const genKey = String(args[0]);
      const archKey = String(args[1]);
      const snapshotGen = Number.parseInt(String(args[2]), 10);
      const payload = String(args[3]);
      const cur = Number.parseInt((await client.get(genKey)) ?? "0", 10);
      if (snapshotGen > cur) return [0, null];
      const existingRaw = await client.get(archKey);
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw) as { gen?: number };
        if (typeof parsed.gen === "number" && parsed.gen >= snapshotGen) return [0, null];
      }
      await client.set(archKey, payload);
      return [1, existingRaw];
    }
    if (script.includes("local cur = tonumber")) {
      const genKey = String(args[0]);
      const archKey = String(args[1]);
      const expected = Number.parseInt(String(args[2]), 10);
      const payload = String(args[3]);
      const cur = Number.parseInt((await client.get(genKey)) ?? "0", 10);
      if (cur !== expected) return [0, null];
      const prev = await client.get(archKey);
      await client.set(archKey, payload);
      return [1, prev];
    }
    return origEval(script, numkeys, ...args);
  };
  if (opts.spy) {
    vi.spyOn(client, "eval").mockImplementation(handler);
  } else {
    client.eval = handler;
  }
}
