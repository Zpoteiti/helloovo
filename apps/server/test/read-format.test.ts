import { describe, expect, it } from "vitest";
import {
  MAX_READ_BYTES,
  detectImageMime,
  extractReadImage,
  findSimilarNames,
  formatDirectoryPage,
  formatTextPage,
  isBinaryBuffer,
} from "../src/agent/read-format.js";

describe("OpenCode-aligned read_file helpers", () => {
  it("formats 1-based line numbers with continuation hint and negative tail offset", () => {
    const page = formatTextPage("src/a.ts", "alpha\nbeta\ngamma\ndelta\n", {
      offset: 2,
      limit: 2,
    });
    expect(page.startLine).toBe(2);
    expect(page.endLine).toBe(3);
    expect(page.totalLines).toBe(4);
    expect(page.next).toBe(4);
    expect(page.content).toContain("2: beta");
    expect(page.content).toContain("3: gamma");
    expect(page.content).toContain("Continue reading with offset: 4");

    const tail = formatTextPage("src/a.ts", "l1\nl2\nl3\nl4\n", { offset: -2 });
    expect(tail.startLine).toBe(3);
    expect(tail.content).toContain("3: l3");
    expect(tail.content).toContain("4: l4");
    expect(tail.truncated).toBe(false);
  });

  it("excerpts oversized single lines instead of blowing up context", () => {
    const huge = "x".repeat(MAX_READ_BYTES + 1000);
    const page = formatTextPage("bundle.js", `${huge}\nnext line\n`);
    expect(page.content).toContain("only its first 2000 characters are shown below");
    expect(page.next).toBe(2);
    expect(page.truncated).toBe(true);
  });

  it("paginates directory entries and suggests similar filenames", () => {
    const dir = formatDirectoryPage("src", ["a/", "b.ts", "c.ts"], { offset: 1, limit: 2 });
    expect(dir.entries).toEqual(["a/", "b.ts"]);
    expect(dir.next).toBe(3);
    expect(dir.content).toContain("Continue reading with offset: 3");

    expect(findSimilarNames(["config.ts", "runtime.ts", "README.md"], "conifg.ts")).toContain(
      "config.ts",
    );
    expect(findSimilarNames(["notes.md", "other.txt"], "notes.txt")).toContain("notes.md");
  });

  it("detects binary buffers and image magic bytes including MCP text wrappers", () => {
    expect(isBinaryBuffer(Buffer.from([0x61, 0x00, 0x62]))).toBe(true);
    expect(isBinaryBuffer(Buffer.from("hello world", "utf8"))).toBe(false);

    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    expect(detectImageMime("unknown.bin", pngMagic)).toBe("image/png");
    expect(
      extractReadImage({
        ok: true,
        type: "image",
        path: "pic.png",
        mime: "image/png",
        sizeBytes: 10,
        data: "AAAA",
      }),
    ).toMatchObject({ mime: "image/png", format: "png", data: "AAAA" });
    expect(
      extractReadImage({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              type: "image",
              path: "shot.jpg",
              mime: "image/jpeg",
              sizeBytes: 42,
              data: "BBBB",
            }),
          },
        ],
      }),
    ).toMatchObject({ mime: "image/jpeg", format: "jpeg", data: "BBBB" });
  });
});
