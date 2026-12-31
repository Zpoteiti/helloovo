import { describe, expect, it, vi } from "vitest";
import {
  extractReadPdf,
  isPdfEncrypted,
  MAX_READ_PDF_BYTES,
} from "../src/agent/read-format.js";
import { resolvePdfSupport } from "../src/agent/runtime.js";
import { createFrozenTools, executeFrozenTool, extractCobrowserScreenshot, type ToolContext } from "../src/agent/tools.js";
import { serializeToolOutputForPersistence } from "../src/agent/tool-output-persistence.js";
import { parseLitellmCatalog } from "../src/models/catalog.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";

function makeCtx(
  storage: InMemoryWorkspaceStorage,
  opts: {
    isVisionModel?: boolean;
    supportsPdf?: boolean;
    events?: unknown[];
  } = {},
): ToolContext {
  return {
    runId: "r1",
    conversationId: "c1",
    userId: "u1",
    permissionMode: "plan",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "users/u1/workspace",
    storage,
    isVisionModel: opts.isVisionModel ?? true,
    supportsPdf: opts.supportsPdf ?? false,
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
    emit: (payload) => {
      opts.events?.push(payload);
      return payload as never;
    },
    requestApproval: vi.fn(async () => ({ approved: true })),
  };
}

describe("OpenCode-aligned PDF / document reading", () => {
  it.each(["image", "pdf"] as const)("preserves native %s output and hides bytes when unsupported", async (type) => {
    const storage = new InMemoryWorkspaceStorage();
    const mime = type === "pdf" ? "application/pdf" : "image/png";
    const filename = type === "pdf" ? "document.pdf" : "photo.png";
    const data = Buffer.from(type === "pdf" ? "%PDF-1.4\nreport" : "photo").toString("base64");
    const output = { type, path: `device/${filename}`, mime, sizeBytes: 12, data };
    const convert = (supported: boolean) => {
      const tools = createFrozenTools(makeCtx(storage, { isVisionModel: supported, supportsPdf: supported }));
      return tools.read_file!.toModelOutput!({ toolCallId: "read", input: {}, output });
    };
    expect(await convert(true)).toEqual({
      type: "content",
      value: [
        { type: "text", text: `${type === "pdf" ? "PDF" : "Image"} read successfully: device/${filename} [${mime}, 12 bytes]` },
        { type: "file", mediaType: mime, filename, data: { type: "data", data } },
      ],
    });
    const unsupported = await convert(false);
    expect(unsupported).toMatchObject({ type: "text" });
    expect(JSON.stringify(unsupported)).not.toContain(data);
  });

  it("keeps screenshot bytes only in native vision output for direct, nested and MCP results", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const metadata = { action: "screenshot", mime: "image/png", width: 24, height: 24 };
    const shot = { ...metadata, data: "aW1hZ2U=", base64: "also-omitted" };
    const result = { content: [
      { type: "text", text: "not JSON" },
      { type: "text", text: JSON.stringify({ result: shot }) },
    ] };
    for (const output of [shot, { result: shot }, { result: { result: shot } }, { ok: true, result }]) {
      expect(extractCobrowserScreenshot(output)).toEqual({
        metadata, format: "png", mime: shot.mime, data: shot.data,
      });
      expect(serializeToolOutputForPersistence(output)).toEqual({
        type: "json", value: { ok: true, result: { ...metadata, dataOmitted: true } },
      });
    }
    expect(extractCobrowserScreenshot({ ok: false, result: shot })).toBeNull();
    const events: Array<{ type?: string; summary?: string }> = [];
    const ctx = makeCtx(storage, { events });
    ctx.permissionMode = "unrestricted";
    ctx.mcpCallTool = async () => result;
    const output = await executeFrozenTool(ctx, "call_tool", { tool_name: "browser__capture" }, "capture");
    const event = events.find((item) => item.type === "tool_result");
    expect(JSON.parse(event!.summary!)).toEqual({ ok: true, result: { ...metadata, dataOmitted: true } });
    const convert = (isVisionModel: boolean) => createFrozenTools({ ...ctx, isVisionModel }).call_tool!
      .toModelOutput!({ input: {}, toolCallId: "capture", output });
    expect(await convert(true)).toMatchObject({
      type: "content",
      value: [
        { type: "text", text: expect.stringContaining("untrusted page data") },
        { type: "file", filename: "cobrowser-screenshot.png", data: { data: shot.data } },
      ],
    });
    expect(JSON.stringify(await convert(false))).not.toContain(shot.data);
  });

  it("returns native multimodal PDF payload <= 20 MiB and omits base64 from event summaries", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const events: Array<{ type?: string; summary?: string }> = [];
    const pdfBytes = Buffer.from(`%PDF-1.4\n${"A".repeat(4000)}\n%%EOF\n`);
    await storage.write("users/u1/workspace/report.pdf", pdfBytes, "application/pdf");

    const out = await executeFrozenTool(
      makeCtx(storage, { supportsPdf: true, events }),
      "read_file",
      { ovo_target_device: "cloud", path: "report.pdf" },
      "t1",
    );
    const extracted = extractReadPdf(out);
    expect(extracted).not.toBeNull();
    expect(extracted?.mime).toBe("application/pdf");
    expect(Buffer.from(extracted!.data, "base64").toString("utf8")).toContain("%PDF-1.4");
    expect(MAX_READ_PDF_BYTES).toBe(20 * 1024 * 1024);

    const endEvent = events.find((e) => e.type === "tool_result");
    expect(endEvent?.summary).toContain('"dataOmitted":true');
    expect(endEvent?.summary).not.toContain(extracted!.data.slice(0, 32));
  });

  it("extracts PDF payloads wrapped in MCP device tool responses", () => {
    const wrapped = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            type: "pdf",
            path: "device/report.pdf",
            mime: "application/pdf",
            sizeBytes: 12,
            data: "JVBERi0xLjQ=",
          }),
        },
      ],
    };
    expect(extractReadPdf(wrapped)).toMatchObject({
      path: "device/report.pdf",
      mime: "application/pdf",
      sizeBytes: 12,
      data: "JVBERi0xLjQ=",
    });
  });

  it("returns Python guidance without raw bytes when supportsPdf is false", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write("users/u1/workspace/notes.pdf", Buffer.from("%PDF-1.4\nsecret-pdf\n"));

    const out = (await executeFrozenTool(
      makeCtx(storage, { isVisionModel: true, supportsPdf: false }),
      "read_file",
      { ovo_target_device: "cloud", path: "notes.pdf" },
      "t2",
    )) as { ok?: boolean; type?: string; data?: unknown; path?: string; note?: string };
    expect(out.ok).toBe(true);
    expect(out.type).toBe("pdf_unsupported");
    expect(out.data).toBeUndefined();
    expect(out.path).toBe("notes.pdf");
    expect(String(out.note ?? "")).toContain("pypdf");
    expect(String(out.note ?? "")).toContain("pymupdf");
  });

  it("rejects encrypted PDFs cleanly without emitting bytes", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const encrypted = Buffer.from("%PDF-1.7\ntrailer << /Size 5 /Root 1 0 R /Encrypt 4 0 R >>\n%%EOF\n");
    expect(isPdfEncrypted(encrypted)).toBe(true);
    expect(isPdfEncrypted(Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n"))).toBe(false);
    expect(isPdfEncrypted(Buffer.from("plain text mentioning /Encrypt 4 0 R"))).toBe(false);

    await storage.write("users/u1/workspace/locked.pdf", encrypted, "application/pdf");
    const out = (await executeFrozenTool(
      makeCtx(storage, { supportsPdf: true }),
      "read_file",
      { ovo_target_device: "cloud", path: "locked.pdf" },
      "t3",
    )) as { ok?: boolean; error?: { code?: string; message?: string } };
    expect(out.ok).toBe(false);
    expect(out.error?.code).toBe("pdf_encrypted");
  });

  it("rejects Office binary documents with Python guidance instead of parsing in Node", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write("users/u1/workspace/budget.xlsx", Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    await storage.write("users/u1/workspace/spec.docx", Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    const xlsxOut = (await executeFrozenTool(
      makeCtx(storage, { supportsPdf: true }),
      "read_file",
      { ovo_target_device: "cloud", path: "budget.xlsx" },
      "t4",
    )) as { ok?: boolean; error?: { code?: string; message?: string } };
    expect(xlsxOut.ok).toBe(false);
    expect(xlsxOut.error?.code).toBe("binary_file");
    expect(xlsxOut.error?.message).toContain("openpyxl");

    const docxOut = (await executeFrozenTool(
      makeCtx(storage, { supportsPdf: true }),
      "read_file",
      { ovo_target_device: "cloud", path: "spec.docx" },
      "t5",
    )) as { ok?: boolean; error?: { code?: string; message?: string } };
    expect(docxOut.ok).toBe(false);
    expect(docxOut.error?.code).toBe("binary_file");
    expect(docxOut.error?.message).toContain("python-docx");
  });

  it("decouples supportsPdf from supportsVision and disables it for openai_compatible / custom", () => {
    expect(
      resolvePdfSupport({ provider: "openai_compatible", isCustom: false, supportsVision: true, catalogSupportsPdf: true }),
    ).toBe(false);
    expect(
      resolvePdfSupport({ provider: "openai", isCustom: true, supportsVision: true, catalogSupportsPdf: true }),
    ).toBe(false);
    expect(
      resolvePdfSupport({ provider: "anthropic", isCustom: false, supportsVision: true, catalogSupportsPdf: false }),
    ).toBe(false);
    expect(
      resolvePdfSupport({ provider: "google", isCustom: false, supportsVision: true, catalogSupportsPdf: undefined }),
    ).toBe(true);
    expect(
      resolvePdfSupport({ provider: "openai", isCustom: false, supportsVision: false, catalogSupportsPdf: undefined }),
    ).toBe(false);

    const parsed = parseLitellmCatalog({
      "claude-test": {
        mode: "chat",
        litellm_provider: "anthropic",
        supports_vision: true,
        supports_pdf_input: true,
      },
      "gpt-no-pdf": {
        mode: "chat",
        litellm_provider: "openai",
        supports_vision: true,
        supports_pdf_input: false,
      },
    });
    expect(parsed.find((m) => m.modelId === "claude-test")?.supportsPdf).toBe(true);
    expect(parsed.find((m) => m.modelId === "gpt-no-pdf")?.supportsPdf).toBe(false);
  });
});
