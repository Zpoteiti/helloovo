import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DAEMON_BUNDLE_FILENAME = "ovo.mjs";
export const DAEMON_BUNDLE_SHA256_FILENAME = "ovo.mjs.sha256";
export const DAEMON_NODE_VERSION = "v24.24.0";

const INSTALL_SCRIPT_TEMPLATE = readFileSync(
  new URL("./install.sh", import.meta.url),
  "utf8",
);

/** Safely single-quote any string for POSIX sh / Bash literal assignment. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Resolve `apps/daemon/dist-bundle` reliably from src/, dist/, or cwd. */
export function resolveDaemonBundleDir(overrideDir?: string): string {
  if (overrideDir) return overrideDir;
  const fromModule = fileURLToPath(
    new URL("../../../daemon/dist-bundle", import.meta.url),
  );
  if (existsSync(fromModule)) return fromModule;
  return path.resolve(process.cwd(), "apps/daemon/dist-bundle");
}

export async function readDaemonBundleAsset(
  filename: typeof DAEMON_BUNDLE_FILENAME | typeof DAEMON_BUNDLE_SHA256_FILENAME,
  overrideDir?: string,
): Promise<{ content: Uint8Array<ArrayBuffer> | string; contentType: string } | null> {
  const bundleDir = resolveDaemonBundleDir(overrideDir);
  const fullPath = path.join(bundleDir, filename);
  try {
    if (filename === DAEMON_BUNDLE_FILENAME) {
      const buf = await readFile(fullPath);
      return {
        content: new Uint8Array(buf),
        contentType: "text/javascript; charset=utf-8",
      };
    }
    const raw = (await readFile(fullPath, "utf8")).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(raw)) return null;
    return {
      content: `${raw}\n`,
      contentType: "text/plain; charset=utf-8",
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function renderInstallScript(publicBaseUrl: string): string {
  const quotedBaseUrl = shellSingleQuote(publicBaseUrl.replace(/\/$/, ""));
  return INSTALL_SCRIPT_TEMPLATE
    .replaceAll("__BAKED_SERVER_URL__", () => quotedBaseUrl)
    .replaceAll("__NODE_VERSION__", () => DAEMON_NODE_VERSION);
}
