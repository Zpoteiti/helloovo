import { describe, expect, it } from "vitest";
import { withWorkspaceMutation } from "../src/storage/quota.js";
import { applySmartEdit } from "../src/agent/edit-format.js";
import { formatKeepEndsPreview } from "../src/agent/tool-output-persistence.js";

describe("applySmartEdit", () => {
  it("rejects empty old_text and identical replacements", () => {
    const empty = applySmartEdit("abc", "", "x", "a.txt");
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe("validation_error");

    const same = applySmartEdit("abc", "a", "a", "a.txt");
    expect(same.ok).toBe(false);
    if (!same.ok) expect(same.code).toBe("validation_error");
  });

  it("enforces uniqueness by default and supports replaceAll", () => {
    const src = "rate = 10\n[beta]\nrate = 10\n";
    const dup = applySmartEdit(src, "rate = 10", "rate = 99", "dup.conf");
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.code).toBe("multiple_matches");
      expect(dup.message).toContain("Found 2 matches");
      expect(dup.message).toContain("replace_all");
    }

    const unique = applySmartEdit(src, "[beta]\nrate = 10", "[beta]\nrate = 99", "dup.conf");
    expect(unique).toEqual({
      ok: true,
      updated: "rate = 10\n[beta]\nrate = 99\n",
      replacements: 1,
    });

    const all = applySmartEdit(src, "rate = 10", "rate = 99", "dup.conf", { replaceAll: true });
    expect(all).toEqual({
      ok: true,
      updated: "rate = 99\n[beta]\nrate = 99\n",
      replacements: 2,
    });
  });

  it("falls back to typographic normalization and trailing whitespace matching", () => {
    const unicodeSrc = "const msg = \u201chello\u201d \u2014 world;\n";
    const uRes = applySmartEdit(unicodeSrc, 'const msg = "hello" - world;', 'const msg = "hi";', "a.ts");
    expect(uRes).toEqual({ ok: true, updated: 'const msg = "hi";\n', replacements: 1 });

    const wsSrc = "alpha   \nbeta\t \n";
    const wsRes = applySmartEdit(wsSrc, "alpha\nbeta", "alpha\ngamma", "a.txt");
    expect(wsRes).toEqual({ ok: true, updated: "alpha\ngamma\n", replacements: 1 });
  });

  it("preserves mixed CRLF and LF line endings in untouched lines", () => {
    const src = "first\r\nsecond\nthird\r\nfourth\r\n";
    const res = applySmartEdit(
      src,
      "first\nsecond\nthird",
      "first\nSECOND\nthird",
      "mixed.txt",
    );
    expect(res).toEqual({
      ok: true,
      updated: "first\r\nSECOND\nthird\r\nfourth\r\n",
      replacements: 1,
    });
  });

  it("returns already-applied and line-voting miss hints when old_text is missing", () => {
    const applied = applySmartEdit(
      "export function computeTotalValue() { return 42; }\n",
      "export function computeOldValue() { return 0; }",
      "export function computeTotalValue() { return 42; }",
      "math.ts",
    );
    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.code).toBe("text_not_found");
      expect(applied.message).toContain("already be applied");
    }

    const lines = ["header", "line two", "const x = 100;", "const y = 200;", "footer"].join("\n");
    const missed = applySmartEdit(lines, "const x = 999;\nconst y = 200;", "const x = 1;\nconst y = 2;", "cfg.ts");
    expect(missed.ok).toBe(false);
    if (!missed.ok) {
      expect(missed.code).toBe("text_not_found");
      expect(missed.message).toContain("The closest lines in the file:");
      expect(missed.message).toContain("4: const y = 200;");
    }
  });

  it("serializes concurrent mutations on the same file key", async () => {
    let content = "<a>1</a>\n<b>2</b>\n";
    const readModifyWrite = async (oldText: string, newText: string, delayMs: number) =>
      withWorkspaceMutation("file-owner", async () => {
        const snap = content;
        await new Promise((r) => setTimeout(r, delayMs));
        const res = applySmartEdit(snap, oldText, newText, "index.html");
        if (!res.ok) throw new Error(res.message);
        content = res.updated;
      });
    await Promise.all([
      readModifyWrite("<a>1</a>", "<a>10</a>", 20),
      readModifyWrite("<b>2</b>", "<b>20</b>", 5),
    ]);
    expect(content).toBe("<a>10</a>\n<b>20</b>\n");
  });
});

describe("formatKeepEndsPreview", () => {
  it("retains head and tail (including final traceback) without splitting UTF-8 characters", () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `日志行-${i + 1}: 正常执行中`);
    lines.push("Traceback (most recent call last): BOOM_FINAL_ERROR");
    const input = lines.join("\n");
    const preview = formatKeepEndsPreview(input, "/workspace/.offload/tc1.txt");

    expect(preview).toContain("日志行-1: 正常执行中");
    expect(preview).toContain("BOOM_FINAL_ERROR");
    expect(preview).toContain("full output saved to /workspace/.offload/tc1.txt");
    expect(preview).not.toContain("\uFFFD");
  });

  it("handles single-line long JSON payloads cleanly", () => {
    const input = `{"start":true,"pad":"${"x".repeat(60000)}","end":"FINAL_TOKEN"}`;
    const preview = formatKeepEndsPreview(input, "/workspace/.offload/tc2.txt");

    expect(preview).toContain('{"start":true');
    expect(preview).toContain('"end":"FINAL_TOKEN"}');
    expect(preview).toContain("cut; full output saved to /workspace/.offload/tc2.txt");
  });
});
