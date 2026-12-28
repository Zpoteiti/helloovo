import { context } from "@opentelemetry/api";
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
  withTelemetryConsentContext,
} from "../src/observability/langfuse.js";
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
  it("normalizes /workspace/ prefix before calling onCloudFileWrite and in tool output", async () => {
    const { storage, map } = makeFakeStorage();
    const mirrored: Array<{ relPath: string; content: string }> = [];
    const tools = createFrozenTools({
      runId: "r1",
      conversationId: "c1",
      userId: "u1",
      permissionMode: "build",
      triggerSource: "chat",
      workspacePrefix: "users/u1/ws",
      storage,
      sandboxProvider: { enabled: false, kind: "disabled", create: async () => { throw new Error("no"); } },
      getSandbox: async () => { throw new Error("no"); },
      onCloudFileWrite: async (relPath, data) => {
        mirrored.push({
          relPath,
          content: typeof data === "string" ? data : data.toString("utf8"),
        });
      },
      emit: () => ({} as never),
      requestApproval: async () => ({ approved: true }),
    });

    const writeRes = await (tools.write_file as any).execute(
      { path: "/workspace/ibkr-docs/fetch_docs.py", content: "print(1)\n" },
      { toolCallId: "tc1", abortSignal: new AbortController().signal },
    );
    expect(writeRes).toEqual({
      ok: true,
      path: "ibkr-docs/fetch_docs.py",
      bytes: 9,
    });
    expect(map.has("users/u1/ws/ibkr-docs/fetch_docs.py")).toBe(true);
    expect(mirrored).toEqual([
      { relPath: "ibkr-docs/fetch_docs.py", content: "print(1)\n" },
    ]);

    const editRes = await (tools.edit_file as any).execute(
      { path: "/workspace/ibkr-docs/fetch_docs.py", old_text: "1", new_text: "2" },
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
    });
  });

  it("strips leading workspace/ in SandboxSyncSession.mirrorWrite so it never creates /workspace/workspace/", async () => {
    const { storage } = makeFakeStorage();
    const { sandbox, writes } = makeFakeSandbox();
    const session = new SandboxSyncSession(sandbox, storage, [
      { storagePrefix: "users/u1/ws", mountPath: "/workspace", writable: true },
    ]);
    await session.pullAll();
    await session.mirrorWrite("users/u1/ws", "/workspace/ibkr-docs/fetch_docs.py", "print(1)\n");
    await session.mirrorWrite("users/u1/ws", "workspace/ibkr-docs/other.py", "print(2)\n");
    expect(writes).toEqual([
      { path: "/workspace/ibkr-docs/fetch_docs.py", content: "print(1)\n" },
      { path: "/workspace/ibkr-docs/other.py", content: "print(2)\n" },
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
});
