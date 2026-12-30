// Count tracked and new working-tree files alike, including styles, comments and blank lines.
import { globSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
function count(dir) {
  let lines = 0;
  for (const file of globSync(dir + "/**/*", { exclude: ["**/node_modules/**"] })) {
    if (!statSync(file).isFile()) continue;
    const source = readFileSync(file, "utf8");
    lines += (source.match(/\n/g)?.length ?? 0) + Number(source.length > 0 && !source.endsWith("\n"));
  }
  return lines;
}

let production = 0;
let tests = count("e2e");
for (const dir of globSync(["apps/*", "packages/*"]).sort()) {
  const lines = count(dir + "/src");
  const testLines = count(dir + "/test");
  production += lines;
  tests += testLines;
  console.log(dir, lines, "production,", testLines, "test");
}
console.log("Total", production, "production (limit < 100000),", tests, "test including e2e");
if (production >= 100_000) process.exitCode = 1;
