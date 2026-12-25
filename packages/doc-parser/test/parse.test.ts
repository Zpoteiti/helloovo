import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { parseDocument } from "../src/index.js";

describe("parseDocument", () => {
  it("parses plain text and truncates when exceeding maxChars", async () => {
    const res = await parseDocument(Buffer.from("hello world"), "notes.txt", { maxChars: 5 });
    expect(res.format).toBe("text");
    expect(res.truncated).toBe(true);
    expect(res.text.startsWith("hello")).toBe(true);
  });

  it("parses xlsx workbooks into markdown rows", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Summary");
    ws.addRow(["Item", "Cost"]);
    ws.addRow(["VPS", 12]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const res = await parseDocument(buf, "budget.xlsx");
    expect(res.format).toBe("xlsx");
    expect(res.text).toContain("## Sheet: Summary");
    expect(res.text).toContain("VPS");
  });
});
