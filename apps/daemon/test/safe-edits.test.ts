import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { editFileTool, readFileTool, writeFileTool } from "../src/fs-tools.js";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ovo-local-file-"));
  roots.push(root);
  return { root, path: join(root, "file") };
}
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it("keeps the executable mode, BOM and line endings, and refuses lossy edits", async () => {
  const { root, path } = await fixture();
  await writeFile(path, "\ufeffrun old\r\n");
  await chmod(path, 0o755);
  await editFileTool(root, { path: "file", oldString: "old", newString: "new" });
  expect(await readFile(path, "utf8")).toBe("\ufeffrun new\r\n");
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o755);
  await writeFileTool(root, { path: "file", content: "replace" });
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o755);
  const original = Buffer.from([255, 254, 97, 98, 99]);
  await writeFile(path, original);
  await expect(editFileTool(root, { path: "file", oldString: "ab", newString: "bc" }))
    .rejects.toMatchObject({ code: "invalid_utf8" });
  expect(await readFile(path)).toEqual(original);
});

it("reads lines beyond the former 2 MiB cutoff and tails the real file", async () => {
  const { root, path } = await fixture();
  await writeFile(path, "1234567\n".repeat(262144) + "最后一行\r\n");
  for (const offset of [-1, 262145]) {
    expect(await readFileTool(root, { path: "file", offset, limit: 1 })).toMatchObject({
      content: expect.stringContaining("262145: 最后一行"), totalLines: 262145,
      startLine: 262145, endLine: 262145, truncated: false,
    });
  }
  await writeFile(path, "a".repeat(3 * 1024 * 1024) + "\r\nok");
  expect(await readFileTool(root, { path: "file" })).toMatchObject({ next: 2, truncated: true, endLine: 1 });
  expect(await readFileTool(root, { path: "file", offset: 2 })).toMatchObject({
    startLine: 2, endLine: 2, totalLines: 2, content: expect.stringContaining("2: ok"), truncated: false,
  });
});
