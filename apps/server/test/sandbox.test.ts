import { beforeEach, describe, expect, it, vi } from "vitest";

const sandboxCreateMock = vi.hoisted(() => vi.fn());
const templateCreateMock = vi.hoisted(() => vi.fn());
const managerCreateMock = vi.hoisted(() => vi.fn());

vi.mock("@alibaba-group/opensandbox", () => ({
  Sandbox: {
    create: sandboxCreateMock,
    createFromTemplate: templateCreateMock,
  },
  SandboxManager: { create: managerCreateMock },
}));

import {
  OpenSandboxProvider,
  SandboxDisabledError,
  SandboxOfflineError,
  buildSandboxHeaders,
  buildSandboxNetworkPolicy,
  createSandboxProvider,
  normalizeSandboxBaseUrl,
  type SandboxInstance,
} from "../src/agent/sandbox.js";
import { executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { isRetiredBinding } from "../src/agent/sandbox-registry.js";

function fakeSandbox() {
  return {
    id: "sbx-1",
    commands: { run: vi.fn() },
    files: { readBytes: vi.fn(), writeFiles: vi.fn(), listDirectory: vi.fn() },
    renew: vi.fn(),
    kill: vi.fn(),
    close: vi.fn(),
  };
}

const cfg = {
  domain: "https://sandbox.example.com",
  apiKey: "test-key",
  image: "ghcr.io/zpoteiti/helloovo-sandbox:latest",
  maxActive: 2,
  timeoutSeconds: 600,
  cpu: "1",
  memory: "1Gi",
};

describe("sandbox provider", () => {
  beforeEach(() => {
    sandboxCreateMock.mockReset();
    templateCreateMock.mockReset();
    managerCreateMock.mockReset();
  });

  it("starts a template with per-boot settings and no image or resource overrides", async () => {
    const backend = fakeSandbox();
    backend.commands.run.mockResolvedValue({ exitCode: 0 });
    templateCreateMock.mockResolvedValueOnce(backend);
    const provider = new OpenSandboxProvider({ ...cfg, templateId: "tpl-example" }, {
      fetch: async () => new Response("ok"),
    });
    const env = { OVO_WORKSPACE: "/workspaces/default" };
    const instance = await provider.create({ workspaceId: "example", env });
    expect(templateCreateMock).toHaveBeenCalledExactlyOnceWith({
      templateId: "tpl-example", metadata: { "workspace-id": "example" }, env,
      extensions: { "bootstrap.execd.runtime-init": "enable" },
      connectionConfig: expect.objectContaining({ useServerProxy: false }),
      timeoutSeconds: 600, networkPolicy: buildSandboxNetworkPolicy(),
    });
    expect(backend.commands.run).toHaveBeenCalledTimes(1);
    await instance.close();
    templateCreateMock.mockRejectedValueOnce(new Error("Template unavailable"));
    await expect(provider.create({ workspaceId: "example" })).rejects.toThrow("Template unavailable");
    await expect(provider.create({ workspaceId: "example", image: "other" })).rejects.toThrow(/template image/);
    expect(sandboxCreateMock).not.toHaveBeenCalled();
    expect(provider.activeCount).toBe(0);
  });

  it("waits for a checkpoint, verifies a sleeping computer and resets its expiry only on resume", async () => {
    const states = ["Running", "Pausing", "Paused", "Paused", "Paused", "Resuming", "Running", "Failed"];
    const manager = {
      getSandboxInfo: vi.fn(async () => ({ status: { state: states.shift() } })),
      pauseSandbox: vi.fn(), renewSandbox: vi.fn(), resumeSandbox: vi.fn(), close: vi.fn(),
    };
    managerCreateMock.mockReturnValue(manager);
    const provider = new OpenSandboxProvider({ ...cfg, templateId: "tpl-example", timeoutSeconds: 700 });
    await provider.control("pause", "fsb-example");
    expect(manager.getSandboxInfo).toHaveBeenCalledTimes(3);
    await provider.control("renew-paused", "fsb-example");
    expect(manager.pauseSandbox).toHaveBeenCalledExactlyOnceWith("fsb-example");
    expect(manager.renewSandbox).not.toHaveBeenCalled();
    await provider.control("resume", "fsb-example");
    expect(manager.resumeSandbox).toHaveBeenCalledExactlyOnceWith("fsb-example", 700);
    expect(manager.getSandboxInfo).toHaveBeenCalledTimes(7);
    await expect(provider.control("resume", "fsb-example")).rejects.toThrow(/Failed/);
    expect(manager.close).toHaveBeenCalledTimes(4);
  });

  it("allows cold restoration only after confirmed checkpoint loss", async () => {
    const provider = new OpenSandboxProvider({ ...cfg, templateId: "tpl-example" });
    const manager = {
      getSandboxInfo: vi.fn()
        .mockRejectedValueOnce(new Error("connection lost"))
        .mockResolvedValueOnce({ status: { state: "Failed", reason: "CheckpointPublishLost" } }),
      killSandbox: vi.fn(), close: vi.fn(),
    };
    managerCreateMock.mockReturnValue(manager);
    expect(isRetiredBinding(await provider.control("resume", "fsb-example").catch(e => e))).toBe(false);
    expect(manager.killSandbox).not.toHaveBeenCalled();
    expect(isRetiredBinding(await provider.control("resume", "fsb-example").catch(e => e))).toBe(true);
    expect(manager.killSandbox).toHaveBeenCalledExactlyOnceWith("fsb-example");
  });

  it("still extends leases on paused containers", async () => {
    const manager = {
      getSandboxInfo: vi.fn(async () => ({ status: { state: "Paused" } })),
      renewSandbox: vi.fn(), close: vi.fn(),
    };
    managerCreateMock.mockReturnValue(manager);
    await new OpenSandboxProvider(cfg).control("renew-paused", "sbx-1");
    expect(manager.renewSandbox).toHaveBeenCalledExactlyOnceWith("sbx-1", 900);
  });

  it("distinguishes an unavailable sleep check from a missing computer", async () => {
    const unavailable = Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    const missing = Object.assign(new Error("Sandbox not found"), { statusCode: 404 });
    const manager = {
      getSandboxInfo: vi.fn().mockRejectedValueOnce(unavailable).mockRejectedValueOnce(missing),
      close: vi.fn(),
    };
    managerCreateMock.mockReturnValue(manager);
    const provider = new OpenSandboxProvider({ ...cfg, templateId: "tpl-example" });
    await expect(provider.control("renew-paused", "fsb-example")).rejects.toBeInstanceOf(SandboxOfflineError);
    await expect(provider.control("renew-paused", "fsb-example")).rejects.toBe(missing);
    expect(manager.close).toHaveBeenCalledTimes(2);
  });

  it("streams large byte arrays through bounded views and preserves exact bytes", async () => {
    const backend = fakeSandbox();
    sandboxCreateMock.mockResolvedValueOnce(backend);
    const provider = new OpenSandboxProvider(cfg, { fetch: async () => new Response("ok") });
    const sandbox = await provider.create({ workspaceId: "w" });
    const payload = Buffer.alloc(513 * 1024 + 3, "A string with spaces.").subarray(7);
    await sandbox.writeFile("/tmp/part", payload);
    const [{ data, path }] = backend.files.writeFiles.mock.calls[0]![0];
    expect(path).toBe("/tmp/part");
    expect(typeof data[Symbol.asyncIterator]).toBe("function");
    let seen = 0;
    for await (const chunk of data) {
      expect(chunk.byteLength).toBeLessThanOrEqual(128 * 1024);
      expect(chunk.buffer).toBe(payload.buffer);
      expect(chunk.equals(payload.subarray(seen, seen + chunk.byteLength))).toBe(true);
      seen += chunk.byteLength;
    }
    expect(seen).toBe(payload.byteLength);
    await sandbox.writeFile("/tmp/message", "small");
    expect(backend.files.writeFiles).toHaveBeenLastCalledWith([{ path: "/tmp/message", data: "small" }]);
    await sandbox.close();
  });

  it("passes a requested scratch disk limit through without retrying unbounded", async () => {
    const provider = new OpenSandboxProvider({ ...cfg, disk: "6Gi" }, {
      fetch: async () => new Response("ok"),
    });
    sandboxCreateMock.mockRejectedValueOnce(new Error("storage quota not supported"));
    await expect(provider.create({ workspaceId: "w" })).rejects.toThrow(/storage quota not supported/);
    expect(sandboxCreateMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      resource: { cpu: "1", memory: "1Gi", disk: "6Gi" },
    }));
  });

  it("reports sandbox_disabled when OVO_OPENSANDBOX_NODES is not configured", async () => {
    const provider = createSandboxProvider({
      openSandbox: undefined,
    } as never);
    expect(provider.enabled).toBe(false);
    expect(provider.kind).toBe("disabled");
    await expect(
      provider.create({ workspaceId: "ws-1" }),
    ).rejects.toMatchObject({ code: "sandbox_disabled", status: 503 });
    await expect(provider.create({ workspaceId: "ws-1" })).rejects.toBeInstanceOf(
      SandboxDisabledError,
    );
  });

  it("short-circuits cloud exec with sandbox_disabled before requesting approval", async () => {
    const requestApproval = vi.fn();
    const ctx = {
      runId: "run-1",
      conversationId: "conv-1",
      userId: "user-1",
      permissionMode: "build",
      unattended: false,
      triggerSource: "web",
      workspacePrefix: "ws",
      storage: {} as never,
      sandboxProvider: createSandboxProvider({ openSandbox: undefined } as never),
      getSandbox: async () => {
        throw new Error("should not be called");
      },
      emit: () => ({}) as never,
      requestApproval,
    } as unknown as ToolContext;
    const result = await executeFrozenTool(
      ctx,
      "exec",
      { ovo_target_device: "cloud", command: "echo hi" },
      "call-disabled",
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "sandbox_disabled" },
    });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("fails with sandbox_offline after a 2s probe failure and includes API key header", async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new Error("connect ETIMEDOUT"), { name: "Error" });
    });
    const provider = new OpenSandboxProvider(cfg, {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => 1_000,
    });
    await expect(
      provider.create({ workspaceId: "ws-1" }),
    ).rejects.toMatchObject({ code: "sandbox_offline", status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://sandbox.example.com/health");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>)["OPEN-SANDBOX-API-KEY"]).toBe(
      "test-key",
    );
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("normalizes http/https domains and strips a trailing /v1", () => {
    expect(normalizeSandboxBaseUrl("sandbox.example.com")).toBe(
      "http://sandbox.example.com",
    );
    expect(normalizeSandboxBaseUrl("https://sandbox.example.com/v1/")).toBe(
      "https://sandbox.example.com",
    );
    expect(normalizeSandboxBaseUrl("http://localhost:8080/v1")).toBe(
      "http://localhost:8080",
    );
  });

  it("fast-fails during circuit breaker cooldown without re-probing, then recovers", async () => {
    let now = 5_000;
    const fetchMock = vi.fn();
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const provider = new OpenSandboxProvider(cfg, {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    });
    await expect(provider.ensureReachable()).rejects.toBeInstanceOf(
      SandboxOfflineError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = 5_000 + 19_999;
    await expect(provider.ensureReachable()).rejects.toMatchObject({
      code: "sandbox_offline",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = 5_000 + 20_001;
    fetchMock.mockResolvedValueOnce(new Response("ok", { status: 200 }));
    sandboxCreateMock.mockResolvedValueOnce(fakeSandbox());
    const sandbox: SandboxInstance = await provider.create({
      workspaceId: "ws-1",
    });
    expect(sandbox.id).toBe("sbx-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sandboxCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutSeconds: 600 }),
    );
  });

  it("short-circuits cloud exec on sandbox_offline before popping HITL approval", async () => {
    const requestApproval = vi.fn();
    const provider = {
      enabled: true,
      kind: "opensandbox" as const,
      create: vi.fn(),
      ensureReachable: vi.fn(async () => {
        throw new SandboxOfflineError("health probe timed out after 2000ms");
      }),
    };
    const ctx = {
      runId: "run-1",
      conversationId: "conv-1",
      userId: "user-1",
      permissionMode: "build",
      unattended: false,
      triggerSource: "web",
      workspacePrefix: "ws",
      storage: {} as never,
      sandboxProvider: provider,
      getSandbox: async () => {
        throw new Error("should not be called");
      },
      emit: () => ({}) as never,
      requestApproval,
    } as unknown as ToolContext;
    const result = await executeFrozenTool(
      ctx,
      "exec",
      { ovo_target_device: "cloud", command: "echo hi" },
      "call-offline",
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "sandbox_offline" },
    });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("passes CF Access headers, server proxy mode, resource limits, and SMTP egress blocks", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    sandboxCreateMock.mockResolvedValueOnce(fakeSandbox());
    const provider = new OpenSandboxProvider(
      {
        ...cfg,
        domain: "https://sandbox.example.com/v1",
        useServerProxy: true,
        cpu: "2",
        memory: "2Gi",
        cfAccessClientId: "cf-id",
        cfAccessClientSecret: "cf-secret",
      },
      { fetch: fetchMock as unknown as typeof fetch },
    );
    await provider.create({ workspaceId: "ws-2" });
    const [, probeInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(probeInit.headers).toMatchObject({
      "OPEN-SANDBOX-API-KEY": "test-key",
      "CF-Access-Client-Id": "cf-id",
      "CF-Access-Client-Secret": "cf-secret",
    });
    expect(sandboxCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionConfig: expect.objectContaining({
          protocol: "https",
          domain: "sandbox.example.com",
          useServerProxy: true,
          headers: {
            "CF-Access-Client-Id": "cf-id",
            "CF-Access-Client-Secret": "cf-secret",
          },
        }),
        resource: { cpu: "2", memory: "2Gi" },
      }),
    );
    const policy = buildSandboxNetworkPolicy();
    expect(policy.egress).toEqual(
      expect.arrayContaining([
        { action: "deny", target: "192.168.0.0/16" },
        { action: "deny", target: "169.254.169.254/32" },
        { action: "deny", ports: [25, 465, 587] },
      ]),
    );
    expect(buildSandboxHeaders({ apiKey: "k" })).toEqual({
      "OPEN-SANDBOX-API-KEY": "k",
    });
  });
});
