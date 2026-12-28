import { beforeEach, describe, expect, it, vi } from "vitest";

const sandboxCreateMock = vi.hoisted(() => vi.fn());

vi.mock("@alibaba-group/opensandbox", () => ({
  Sandbox: {
    create: sandboxCreateMock,
  },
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
  domain: "sandbox.example.com",
  apiKey: "test-key",
  image: "ubuntu:24.04",
  maxActive: 2,
  timeoutSeconds: 600,
  cpu: "1",
  memory: "1Gi",
};

describe("sandbox provider", () => {
  beforeEach(() => {
    sandboxCreateMock.mockReset();
  });

  it("reports sandbox_disabled when OVO_OPENSANDBOX_DOMAIN is not configured", async () => {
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
      { command: "echo hi" },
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
    expect(url).toBe("http://sandbox.example.com/health");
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
      { command: "echo hi" },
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
        domain: "https://sandbox.helloovo.com/v1",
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
          domain: "sandbox.helloovo.com",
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
