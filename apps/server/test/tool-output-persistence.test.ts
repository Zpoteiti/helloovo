import { describe, expect, it } from "vitest";
import { serializeToolOutputForPersistence } from "../src/agent/tool-output-persistence.js";

describe("serializeToolOutputForPersistence", () => {
  it("strips base64 data from cobrowser screenshots and attaches images only when provided", () => {
    const raw = {
      ok: true,
      result: {
        action: "screenshot",
        mime: "image/jpeg",
        format: "jpeg",
        width: 1280,
        height: 720,
        data: "base64-screenshot-bytes",
      },
    };
    expect(serializeToolOutputForPersistence(raw)).toEqual({
      type: "json",
      value: {
        ok: true,
        result: {
          action: "screenshot",
          mime: "image/jpeg",
          format: "jpeg",
          width: 1280,
          height: 720,
          dataOmitted: true,
        },
      },
    });
    const images = [
      {
        url: "/api/workspaces/ws1/files/raw?path=.screenshots%2Fc1.jpg",
        mime: "image/jpeg",
        name: "screenshot.jpg",
        width: 1280,
        height: 720,
      },
    ];
    expect(serializeToolOutputForPersistence(raw, images)).toEqual({
      type: "json",
      value: {
        ok: true,
        result: {
          action: "screenshot",
          mime: "image/jpeg",
          format: "jpeg",
          width: 1280,
          height: 720,
          dataOmitted: true,
        },
        images,
      },
    });
  });

  it("strips base64 data from read_file images and PDFs", () => {
    expect(
      serializeToolOutputForPersistence({
        ok: true,
        type: "image",
        path: "pic.png",
        mime: "image/png",
        sizeBytes: 42,
        data: "aGVsbG8=",
      }),
    ).toEqual({
      type: "json",
      value: {
        ok: true,
        type: "image",
        path: "pic.png",
        mime: "image/png",
        sizeBytes: 42,
        dataOmitted: true,
      },
    });

    expect(
      serializeToolOutputForPersistence({
        ok: true,
        type: "pdf",
        path: "doc.pdf",
        mime: "application/pdf",
        sizeBytes: 128,
        data: "JVBERi0=",
      }),
    ).toEqual({
      type: "json",
      value: {
        ok: true,
        type: "pdf",
        path: "doc.pdf",
        mime: "application/pdf",
        sizeBytes: 128,
        dataOmitted: true,
      },
    });
  });

  it("preserves valid typed AI SDK tool outputs and wraps custom objects or nulls as json", () => {
    const typed = { type: "error-text", value: "boom" };
    expect(serializeToolOutputForPersistence(typed)).toBe(typed);

    const jsonTyped = { type: "json", value: { ok: true } };
    expect(serializeToolOutputForPersistence(jsonTyped)).toBe(jsonTyped);

    const customTyped = { type: "custom-widget", title: "x" };
    expect(serializeToolOutputForPersistence(customTyped)).toEqual({
      type: "json",
      value: customTyped,
    });

    expect(serializeToolOutputForPersistence(undefined)).toEqual({
      type: "json",
      value: null,
    });
    expect(serializeToolOutputForPersistence({ ok: true, count: 3 })).toEqual({
      type: "json",
      value: { ok: true, count: 3 },
    });
  });
});
