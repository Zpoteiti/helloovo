import { describe, expect, it, vi } from "vitest";
import { extractReadPdf, MAX_READ_PDF_BYTES } from "../src/agent/read-format.js";
import { executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";

function makeCtx(storage: InMemoryWorkspaceStorage, isVisionModel: boolean): ToolContext {
  return {
    runId: "r1",
    conversationId: "c1",
    userId: "u1",
    permissionMode: "read_only",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "users/u1/workspace",
    storage,
    isVisionModel,
    sandboxProvider: {
      enabled: false,
      kind: "disabled",
      create: async () => {
        throw new Error("unused");
      },
    },
    getSandbox: async () => {
      throw new Error("unused");
    },
    emit: () => ({}) as never,
    requestApproval: vi.fn(async () => ({ approved: true })),
  };
}

describe("OpenCode-aligned PDF / document reading", () => {
  it("returns native multimodal PDF payload <= 20 MiB for vision/PDF models", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const pdfBytes = Buffer.from("%PDF-1.4\nhello pdf\n");
    await storage.write("users/u1/workspace/report.pdf", pdfBytes, "application/pdf");

    const out = await executeFrozenTool(makeCtx(storage, true), "read_file", { path: "report.pdf" }, "t1");
    const extracted = extractReadPdf(out);
    expect(extracted).not.toBeNull();
    expect(extracted?.mime).toBe("application/pdf");
    expect(Buffer.from(extracted!.data, "base64").toString("utf8")).toContain("%PDF-1.4");
    expect(MAX_READ_PDF_BYTES).toBe(20 * 1024 * 1024);
  });

  it("falls back cleanly with Python guidance when model lacks native PDF support", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write("users/u1/workspace/notes.pdf", Buffer.from("%PDF-1.4\n"));

    const out = (await executeFrozenTool(
      makeCtx(storage, false),
      "read_file",
      { path: "notes.pdf" },
      "t2",
    )) as { ok?: boolean; note?: string };
    expect(out.ok).not.toBe(false);
    expect(String(out.note ?? "")).toContain("pypdf");
  });
});
