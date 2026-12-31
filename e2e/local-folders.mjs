import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresFixture, storageFixture } from "./local-services.mjs";

const dir = await mkdtemp(join(tmpdir(), "ovo-storage-"));
let pg, s3;
try {
  pg = await postgresFixture();
  s3 = await storageFixture();
  const file = join(dir, "services.json");
  await writeFile(file, JSON.stringify({ DATABASE_URL: pg.url, ...s3.config }), { flag: "wx", mode: 0o600 });
  execFileSync(process.execPath, ["--import", "tsx", "e2e/folder-sharing.mjs", file], { stdio: "inherit" });
} finally {
  await rm(dir, { recursive: true, force: true });
  try { s3?.close(); }
  finally { pg?.close(); }
}
