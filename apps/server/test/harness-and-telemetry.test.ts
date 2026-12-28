import { context, trace } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/quota.js", () => ({
  assertWorkspaceQuota: vi.fn(async () => {}),
  WorkspaceQuotaExceededError: class WorkspaceQuotaExceededError extends Error {
    readonly code = "quota_exceeded";
    readonly status = 413;
  },
}));
import { createFrozenTools } from "../src/agent/tools.js";
import { SandboxSyncSession } from "../src/agent/sandbox-sync.js";
import {
  ConsentGatedSpanProcessor,
  maskLangfuseData,
  runWithDetachedOtelContext,
  withLangfuseTrace,
  withTelemetryConsentContext,
  withTraceModelAliasContext,
} from "../src/observability/langfuse.js";
import { llmSafeFetch, safeFetch } from "../src/lib/safe-fetch.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";
import type { WorkspaceStorage } from "../src/storage/index.js";

function makeFakeStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, Buffer>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.from(v, "utf8")]),
  );
  const storage: WorkspaceStorage = {
    async list(prefix: string) {
      return Array.from(map.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, buf]) => ({ key, size: buf.byteLength, lastModified: new Date() }));
    },
    async read(key: string) {
      return map.get(key) ?? null;
    },
    async write(key: string, data: string | Buffer) {
      map.set(key, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    },
    async delete(key: string) {
      map.delete(key);
    },
    async deletePrefix(prefix: string) {
      let count = 0;
      for (const k of Array.from(map.keys())) {
        if (k.startsWith(prefix)) {
          map.delete(k);
          count += 1;
        }
      }
      return count;
    },
  } as unknown as WorkspaceStorage;
  return { storage, map };
}

function makeFakeSandbox() {
  const writes: Array<{ path: string; content: string }> = [];
  const sandbox: SandboxInstance = {
    id: "sb-1",
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async readFile() {
      return Buffer.alloc(0);
    },
    async writeFile(p, data) {
      writes.push({
        path: p,
        content: typeof data === "string" ? data : Buffer.from(data).toString("utf8"),
      });
    },
    async listFiles() {
      return [];
    },
    async renew() {},
    async kill() {},
    async close() {},
  };
  return { sandbox, writes };
}

describe("workspace path normalization for cloud write/edit and sandbox mirror", () => {
  it("routes /workspaces/default and /workspaces/<slug> properly, blocks unmounted /workspaces/*, and enforces read-only", async () => {
    const { storage, map } = makeFakeStorage();
    const mirrored: Array<{ relPath: string; content: string; storagePrefix?: string }> = [];
    const tools = createFrozenTools({
      runId: "r1",
      conversationId: "c1",
      userId: "u1",
      permissionMode: "build",
      triggerSource: "chat",
      workspacePrefix: "users/u1/ws",
      mountedWorkspaces: [
        {
          workspaceId: "ws-def",
          name: "Default",
          ownerUserId: "u1",
          storagePrefix: "users/u1/ws",
          mountPath: "/workspaces/default",
          writable: true,
          isDefault: true,
        },
        {
          workspaceId: "ws-blender",
          name: "blender-skills",
          ownerUserId: "u1",
          storagePrefix: "users/u1/blender",
          mountPath: "/workspaces/blender-skills",
          writable: true,
          isDefault: false,
        },
        {
          workspaceId: "ws-ro",
          name: "team-ro",
          ownerUserId: "u2",
          storagePrefix: "users/u2/ro",
          mountPath: "/workspaces/team-ro",
          writable: false,
          isDefault: false,
        },
      ],
      storage,
      sandboxProvider: { enabled: false, kind: "disabled", create: async () => { throw new Error("no"); } },
      getSandbox: async () => { throw new Error("no"); },
      onCloudFileWrite: async (relPath, data, storagePrefix) => {
        mirrored.push({
          relPath,
          content: typeof data === "string" ? data : data.toString("utf8"),
          storagePrefix,
        });
      },
      emit: () => ({} as never),
      requestApproval: async () => ({ approved: true }),
    });

    const writeRes = await (tools.write_file as any).execute(
      { path: "/workspaces/default/ibkr-docs/fetch_docs.py", content: "print(1)\n" },
      { toolCallId: "tc1", abortSignal: new AbortController().signal },
    );
    expect(writeRes).toEqual({
      ok: true,
      path: "ibkr-docs/fetch_docs.py",
      bytes: 9,
    });
    expect(map.has("users/u1/ws/ibkr-docs/fetch_docs.py")).toBe(true);
    expect(mirrored[0]).toEqual({
      relPath: "ibkr-docs/fetch_docs.py",
      content: "print(1)\n",
      storagePrefix: "users/u1/ws",
    });

    const editRes = await (tools.edit_file as any).execute(
      { path: "/workspaces/default/ibkr-docs/fetch_docs.py", old_text: "1", new_text: "2" },
      { toolCallId: "tc2", abortSignal: new AbortController().signal },
    );
    expect(editRes).toEqual({
      ok: true,
      path: "ibkr-docs/fetch_docs.py",
      replaced: true,
    });
    expect(mirrored[1]).toEqual({
      relPath: "ibkr-docs/fetch_docs.py",
      content: "print(2)\n",
      storagePrefix: "users/u1/ws",
    });

    // Secondary workspace routes directly to its own storagePrefix (never default!).
    const sharedWrite = await (tools.write_file as any).execute(
      { path: "/workspaces/blender-skills/SKILL.md", content: "# Blender\n" },
      { toolCallId: "tc3", abortSignal: new AbortController().signal },
    );
    expect(sharedWrite).toEqual({
      ok: true,
      path: "/workspaces/blender-skills/SKILL.md",
      bytes: 10,
    });
    expect(map.has("users/u1/blender/SKILL.md")).toBe(true);
    expect(map.has("users/u1/ws/workspaces/blender-skills/SKILL.md")).toBe(false);
    expect(mirrored[2]).toEqual({
      relPath: "SKILL.md",
      content: "# Blender\n",
      storagePrefix: "users/u1/blender",
    });

    // Unmounted /workspaces/* path fails loudly instead of falling into default.
    const unmounted = await (tools.write_file as any).execute(
      { path: "/workspaces/fake/a.txt", content: "nope" },
      { toolCallId: "tc4", abortSignal: new AbortController().signal },
    );
    expect(unmounted).toMatchObject({ ok: false, error: { code: "workspace_not_found" } });

    // Read-only shared workspace refuses writes.
    const roWrite = await (tools.write_file as any).execute(
      { path: "/workspaces/team-ro/a.txt", content: "nope" },
      { toolCallId: "tc5", abortSignal: new AbortController().signal },
    );
    expect(roWrite).toMatchObject({ ok: false, error: { code: "read_only_workspace" } });
  });

  it("strips plan.mountPath prefix in SandboxSyncSession.mirrorWrite so it never duplicates mount dirs", async () => {
    const { storage } = makeFakeStorage();
    const { sandbox, writes } = makeFakeSandbox();
    const session = new SandboxSyncSession(sandbox, storage, [
      {
        workspaceId: "ws-def",
        name: "Default",
        storagePrefix: "users/u1/ws",
        mountPath: "/workspaces/default",
        writable: true,
        isDefault: true,
      },
      {
        workspaceId: "ws-b",
        name: "blender-skills",
        storagePrefix: "users/u1/blender",
        mountPath: "/workspaces/blender-skills",
        writable: true,
        isDefault: false,
      },
    ]);
    await session.pullAll();
    await session.mirrorWrite("users/u1/ws", "/workspaces/default/ibkr-docs/fetch_docs.py", "print(1)\n");
    await session.mirrorWrite("users/u1/blender", "/workspaces/blender-skills/SKILL.md", "# Blender\n");
    expect(writes).toEqual([
      { path: "/workspaces/default/ibkr-docs/fetch_docs.py", content: "print(1)\n" },
      { path: "/workspaces/blender-skills/SKILL.md", content: "# Blender\n" },
    ]);
  });
});

describe("ConsentGatedSpanProcessor", () => {
  it("exports spans only when started inside an opted-in telemetry context", async () => {
    const started: string[] = [];
    const ended: string[] = [];
    const delegate = {
      onStart: vi.fn((span: { spanContext: () => { spanId: string } }) => {
        started.push(span.spanContext().spanId);
      }),
      onEnd: vi.fn((span: { spanContext: () => { spanId: string } }) => {
        ended.push(span.spanContext().spanId);
      }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const gate = new ConsentGatedSpanProcessor(delegate as never);
    const makeSpan = (spanId: string, parentSpanId?: string) =>
      ({
        spanContext: () => ({ spanId }),
        ...(parentSpanId ? { parentSpanContext: { spanId: parentSpanId } } : {}),
      }) as never;

    // Default (no consent context): dropped
    gate.onStart(makeSpan("s-default"), context.active());
    gate.onEnd(makeSpan("s-default"));

    // Explicit opt-out: dropped
    await withTelemetryConsentContext(false, async () => {
      gate.onStart(makeSpan("s-optout"), context.active());
      gate.onEnd(makeSpan("s-optout"));
    });

    // Explicit opt-in + child inheriting parentSpanContext: exported
    await withTelemetryConsentContext(true, async () => {
      gate.onStart(makeSpan("s-parent"), context.active());
      gate.onStart(makeSpan("s-child", "s-parent"), context.active());
      gate.onEnd(makeSpan("s-child", "s-parent"));
      gate.onEnd(makeSpan("s-parent"));
    });

    expect(started).toEqual(["s-parent", "s-child"]);
    expect(ended).toEqual(["s-child", "s-parent"]);
  });

  it("rewrites upstream model attributes to modelAlias for opted-in spans", async () => {
    const endedAttrs: Array<Record<string, unknown>> = [];
    const delegate = {
      onStart: vi.fn(),
      onEnd: vi.fn((span: { attributes: Record<string, unknown> }) => {
        endedAttrs.push({ ...span.attributes });
      }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const gate = new ConsentGatedSpanProcessor(delegate as never);
    const makeSpan = (spanId: string, attrs: Record<string, unknown>, parentSpanId?: string) =>
      ({
        spanContext: () => ({ spanId }),
        attributes: attrs,
        ...(parentSpanId ? { parentSpanContext: { spanId: parentSpanId } } : {}),
      }) as never;

    const childSpan = makeSpan(
      "s-gen",
      {
        "gen_ai.request.model": "helloovo-qwen4-35b",
        "gen_ai.response.model": "qwen4-35b-a3b-gsq-rco-iq3_xxs",
        "langfuse.observation.model.name": "qwen4-35b-a3b-gsq-rco-iq3_xxs",
      },
      "s-root",
    );
    const rootSpan = makeSpan("s-root", {
      "gen_ai.response.model": "qwen4-35b-a3b-gsq-rco-iq3_xxs",
    });

    await withTelemetryConsentContext(true, () =>
      withTraceModelAliasContext("helloovo-qwen4-35b", async () => {
        gate.onStart(rootSpan, context.active());
        gate.onStart(childSpan, context.active());
        gate.onEnd(childSpan);
        gate.onEnd(rootSpan);
      }),
    );
    expect(endedAttrs[0]?.["gen_ai.request.model"]).toBe("helloovo-qwen4-35b");
    expect(endedAttrs[0]?.["gen_ai.response.model"]).toBe("helloovo-qwen4-35b");
    expect(endedAttrs[0]?.["langfuse.observation.model.name"]).toBe("helloovo-qwen4-35b");
    expect(endedAttrs[1]?.["gen_ai.response.model"]).toBe("helloovo-qwen4-35b");

    // Non-aliased span preserves upstream model verbatim.
    const rawSpan = makeSpan("s-raw", { "gen_ai.response.model": "deepseek-v4.1-flash-1214" });
    await withTelemetryConsentContext(true, async () => {
      gate.onStart(rawSpan, context.active());
      gate.onEnd(rawSpan);
    });
    expect(endedAttrs[2]?.["gen_ai.response.model"]).toBe("deepseek-v4.1-flash-1214");

    // Verify maskLangfuseData handles strings, URLs, nested keys, and cycles cleanly.
    const cyclic: Record<string, unknown> = {
      apiKey: "plain-secret",
      nested: {
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef",
        url: "https://r2.example.invalid/file?X-Amz-Signature=deadbeef&ok=1",
        text: "keys: sk-lf-1234567890abcdef pk-lf-abcdef1234567890 ovo_1234567890abcdef AIzaSyDummy1234567890",
      },
    };
    cyclic.self = cyclic;
    const masked = maskLangfuseData(cyclic) as {
      apiKey: string;
      nested: { authorization: string; url: string; text: string };
    };
    expect(masked.apiKey).toBe("[REDACTED]");
    expect(masked.nested.authorization).toBe("[REDACTED]");
    expect(masked.nested.url).toContain("X-Amz-Signature=***");
    expect(masked.nested.url).toContain("ok=1");
    expect(masked.nested.text).not.toContain("1234567890abcdef");
    expect(masked.nested.text).toContain("sk-lf-123456***");
    expect(masked.nested.text).toContain("pk-lf-abcdef***");
    expect(masked.nested.text).toContain("ovo_12345678***");
    expect(masked.nested.text).toContain("AIzaSyDummy1***");
  });

  it("detaches active parent OTel span context inside runWithDetachedOtelContext and withLangfuseTrace", async () => {
    const { AsyncLocalStorageContextManager } = await import(
      "@opentelemetry/context-async-hooks"
    );
    const mgr = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(mgr);
    try {
      const fakeParentSpan = trace.wrapSpanContext({
        traceId: "11111111111111111111111111111111",
        spanId: "2222222222222222",
        traceFlags: 1,
      });
      await context.with(trace.setSpan(context.active(), fakeParentSpan), async () => {
        expect(trace.getActiveSpan()?.spanContext().traceId).toBe(
          "11111111111111111111111111111111",
        );
        runWithDetachedOtelContext(() => {
          expect(trace.getActiveSpan()).toBeUndefined();
        });
        await withLangfuseTrace({ optIn: false }, async () => {
          expect(trace.getActiveSpan()).toBeUndefined();
        });
        await withLangfuseTrace({ optIn: false, detachContext: false }, async () => {
          expect(trace.getActiveSpan()?.spanContext().traceId).toBe(
            "11111111111111111111111111111111",
          );
        });
      });
    } finally {
      context.disable();
    }
    expect(typeof llmSafeFetch).toBe("function");
    expect(llmSafeFetch).not.toBe(safeFetch);
  });
});

describe("cloud exec auto-recovery when warm sandbox disappears", () => {
  it("invalidates stale sandbox and retries once on Sandbox not found", async () => {
    const { storage } = makeFakeStorage();
    let getCalls = 0;
    let invalidated = 0;
    const tools = createFrozenTools({
      runId: "r-recover",
      conversationId: "c-recover",
      userId: "u1",
      permissionMode: "build",
      unattended: true,
      triggerSource: "heartbeat",
      workspacePrefix: "users/u1/ws",
      storage,
      sandboxProvider: {
        enabled: true,
        kind: "opensandbox",
        create: async () => {
          throw new Error("unused");
        },
      },
      getSandbox: async () => {
        getCalls += 1;
        const idx = getCalls;
        return {
          id: `sb-${idx}`,
          async exec() {
            if (idx === 1) {
              throw new Error("Sandbox sb-1 not found.");
            }
            return { exitCode: 0, stdout: "recovered\n", stderr: "" };
          },
          async readFile() {
            return Buffer.alloc(0);
          },
          async writeFile() {},
          async listFiles() {
            return [];
          },
          async renew() {},
          async kill() {},
          async close() {},
        };
      },
      invalidateSandbox: async () => {
        invalidated += 1;
      },
      emit: () => ({} as never),
      requestApproval: async () => ({ approved: false }),
    });

    const res = await (tools.exec as any).execute(
      { command: "echo hi" },
      { toolCallId: "tc-rec", abortSignal: new AbortController().signal },
    );
    expect(invalidated).toBe(1);
    expect(getCalls).toBe(2);
    expect(res).toMatchObject({ exitCode: 0, stdout: "recovered\n" });
  });
});
