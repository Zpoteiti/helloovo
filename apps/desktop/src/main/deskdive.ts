/**
 * Managed DeskDive (lymvista/DeskDive) binary installer & local-MCP registrar.
 *
 * Downloads the pinned official MIT/Apache-2.0 Rust release binary for the host
 * OS/arch, verifies its SHA-256 checksum before extraction, clears macOS
 * quarantine if applicable, and registers/toggles `deskdive mcp` in the
 * daemon's local MCP config (`~/.helloovo/mcp.json`).
 *
 * Pure Node + injectable fetch/exec — no Electron imports, fully unit-testable.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DESKDIVE_VERSION = "v0.5.2";
export const DESKDIVE_SERVER_NAME = "deskdive";
const DESKDIVE_RELEASE_BASE = `https://github.com/lymvista/DeskDive/releases/download/${DESKDIVE_VERSION}`;

export interface DeskDiveReleaseAsset {
  version: string;
  assetName: string;
  archiveKind: "tar.gz" | "zip";
  binaryName: string;
  downloadUrl: string;
  sha256: string;
}

/**
 * Verified official release assets from `lymvista/DeskDive` `v0.5.2/SHA256SUMS`.
 */
const PINNED_ASSETS: Record<string, Omit<DeskDiveReleaseAsset, "version" | "downloadUrl">> = {
  "darwin:arm64": {
    assetName: "deskdive-aarch64-apple-darwin.tar.gz",
    archiveKind: "tar.gz",
    binaryName: "deskdive",
    sha256: "39b7b4b2f4fc6ee54da388e56c8c6b6402d407b6d9d515e7a324ca4485aea660",
  },
  "darwin:x64": {
    assetName: "deskdive-x86_64-apple-darwin.tar.gz",
    archiveKind: "tar.gz",
    binaryName: "deskdive",
    sha256: "da8342d9b557eac54a4fb33fe9269ab3785e5fabfff35c1ecfdcd38ab3b09b1c",
  },
  "linux:arm64": {
    assetName: "deskdive-aarch64-unknown-linux-gnu.tar.gz",
    archiveKind: "tar.gz",
    binaryName: "deskdive",
    sha256: "77a6618c8ab9582ea781f0b810acf1bae6b96976a5f5be42e274575368e75295",
  },
  "linux:x64": {
    assetName: "deskdive-x86_64-unknown-linux-gnu.tar.gz",
    archiveKind: "tar.gz",
    binaryName: "deskdive",
    sha256: "7d0dbf0ce487d5c3bfec9e60d16b667a182611da053cceac690e192612a143ab",
  },
  "win32:x64": {
    assetName: "deskdive-x86_64-pc-windows-msvc.zip",
    archiveKind: "zip",
    binaryName: "deskdive.exe",
    sha256: "87f4403df4c82e10c890abe1c32ebd64fa3e3fb4b57b97002eb52a923bbed8b1",
  },
};

export function resolveDeskDiveAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): DeskDiveReleaseAsset | null {
  const entry = PINNED_ASSETS[`${platform}:${arch}`];
  if (!entry) return null;
  return {
    version: DESKDIVE_VERSION,
    ...entry,
    downloadUrl: `${DESKDIVE_RELEASE_BASE}/${entry.assetName}`,
  };
}

export function managedDeskDiveBinaryPath(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string {
  const binName = platform === "win32" ? "deskdive.exe" : "deskdive";
  return path.join(homeDir, ".helloovo", "bin", binName);
}

export function verifySha256Hex(buffer: Uint8Array, expectedHex: string): boolean {
  const actual = createHash("sha256").update(buffer).digest("hex").toLowerCase();
  return actual === expectedHex.trim().toLowerCase();
}

export interface DeskDiveStatus {
  supported: boolean;
  installed: boolean;
  enabled: boolean;
  version: string;
  binaryPath: string | null;
  doctor: Record<string, unknown> | null;
  error?: string;
}

interface LocalMcpConfigShape {
  mcpServers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

async function readLocalMcpConfig(configPath: string): Promise<LocalMcpConfigShape> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as LocalMcpConfigShape;
    }
  } catch {
    // Missing or unreadable — start clean.
  }
  return {};
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await writeFile(tempPath, text, { encoding: "utf8", mode: 0o600 });
    await chmod(tempPath, 0o600).catch(() => undefined);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        await rename(tempPath, filePath);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || attempt >= 4) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 25 * attempt));
      }
    }
    await chmod(filePath, 0o600).catch(() => undefined);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function isDeskDiveEnabledInConfig(localMcpConfigPath: string): Promise<boolean> {
  const cfg = await readLocalMcpConfig(localMcpConfigPath);
  const entry = cfg.mcpServers?.[DESKDIVE_SERVER_NAME];
  if (!entry || typeof entry !== "object") return false;
  return entry.enabled !== false && typeof entry.command === "string" && entry.command.length > 0;
}

export async function setDeskDiveEnabledInConfig(
  localMcpConfigPath: string,
  enabled: boolean,
  binaryPath?: string,
): Promise<void> {
  const cfg = await readLocalMcpConfig(localMcpConfigPath);
  const servers: Record<string, Record<string, unknown>> = {
    ...(cfg.mcpServers && typeof cfg.mcpServers === "object" ? cfg.mcpServers : {}),
  };
  if (enabled) {
    const command = binaryPath || managedDeskDiveBinaryPath();
    servers[DESKDIVE_SERVER_NAME] = {
      transport: "stdio",
      command,
      args: ["mcp"],
      enabled: true,
    };
  } else if (servers[DESKDIVE_SERVER_NAME]) {
    servers[DESKDIVE_SERVER_NAME] = {
      ...servers[DESKDIVE_SERVER_NAME],
      enabled: false,
    };
  }
  await writeJsonAtomic(localMcpConfigPath, { ...cfg, mcpServers: servers });
}

async function findBinaryRecursive(dir: string, binaryName: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === binaryName.toLowerCase()) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = await findBinaryRecursive(full, binaryName);
      if (nested) return nested;
    }
  }
  return null;
}

export async function runDeskDiveDoctor(
  binaryPath: string,
): Promise<Record<string, unknown> | null> {
  try {
    const { stdout } = await execFileAsync(binaryPath, ["doctor", "--json"], {
      timeout: 10_000,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout.trim()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function getDeskDiveStatus(options: {
  localMcpConfigPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  includeDoctor?: boolean;
}): Promise<DeskDiveStatus> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const asset = resolveDeskDiveAsset(platform, arch);
  const binPath = managedDeskDiveBinaryPath(platform, options.homeDir);
  const installed = existsSync(binPath);
  const enabled = await isDeskDiveEnabledInConfig(options.localMcpConfigPath);
  const doctor =
    installed && options.includeDoctor ? await runDeskDiveDoctor(binPath) : null;
  return {
    supported: asset !== null,
    installed,
    enabled: installed && enabled,
    version: DESKDIVE_VERSION,
    binaryPath: installed ? binPath : null,
    doctor,
  };
}

export async function installDeskDive(options: {
  localMcpConfigPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  fetcher?: (input: string, init?: RequestInit) => Promise<Response>;
  enableAfterInstall?: boolean;
}): Promise<DeskDiveStatus> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const asset = resolveDeskDiveAsset(platform, arch);
  if (!asset) {
    return {
      supported: false,
      installed: false,
      enabled: false,
      version: DESKDIVE_VERSION,
      binaryPath: null,
      doctor: null,
      error: `DeskDive prebuilt binaries are not available for ${platform}/${arch}`,
    };
  }

  const fetcher = options.fetcher ?? fetch;
  const binPath = managedDeskDiveBinaryPath(platform, options.homeDir);
  const binDir = path.dirname(binPath);
  await mkdir(binDir, { recursive: true, mode: 0o700 });

  const stageDir = path.join(binDir, `.deskdive-stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  await mkdir(stageDir, { recursive: true, mode: 0o700 });

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    let archiveBytes: Buffer;
    try {
      const response = await fetcher(asset.downloadUrl, {
        redirect: "follow",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Download failed (HTTP ${response.status}) from ${asset.downloadUrl}`);
      }
      archiveBytes = Buffer.from(await response.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }

    if (!verifySha256Hex(archiveBytes, asset.sha256)) {
      throw new Error(
        `SHA-256 checksum mismatch for ${asset.assetName}; aborting installation`,
      );
    }

    const archivePath = path.join(stageDir, asset.assetName);
    const extractDir = path.join(stageDir, "extract");
    await mkdir(extractDir, { recursive: true, mode: 0o700 });
    await writeFile(archivePath, archiveBytes);

    if (asset.archiveKind === "tar.gz") {
      await execFileAsync("tar", ["-xzf", archivePath, "-C", extractDir], {
        timeout: 30_000,
        windowsHide: true,
      });
    } else {
      // Windows 10/11 ships bsdtar (`tar -xf`) which natively extracts .zip without PowerShell overhead.
      await execFileAsync("tar", ["-xf", archivePath, "-C", extractDir], {
        timeout: 30_000,
        windowsHide: true,
      });
    }

    const extractedBinary = await findBinaryRecursive(extractDir, asset.binaryName);
    if (!extractedBinary) {
      throw new Error(`Archive ${asset.assetName} did not contain ${asset.binaryName}`);
    }

    const tempBin = `${binPath}.${process.pid}.tmp`;
    await copyFile(extractedBinary, tempBin);
    if (platform !== "win32") {
      await chmod(tempBin, 0o755);
    }
    await rename(tempBin, binPath);
    if (platform !== "win32") {
      await chmod(binPath, 0o755).catch(() => undefined);
    }
    if (platform === "darwin") {
      // Best-effort clear Gatekeeper quarantine after SHA-256 verification.
      await execFileAsync("xattr", ["-d", "com.apple.quarantine", binPath], {
        timeout: 5_000,
      }).catch(() => undefined);
    }

    if (options.enableAfterInstall !== false) {
      await setDeskDiveEnabledInConfig(options.localMcpConfigPath, true, binPath);
    }

    const doctor = await runDeskDiveDoctor(binPath);
    return {
      supported: true,
      installed: true,
      enabled: options.enableAfterInstall !== false,
      version: DESKDIVE_VERSION,
      binaryPath: binPath,
      doctor,
    };
  } catch (error) {
    return {
      supported: true,
      installed: existsSync(binPath),
      enabled: await isDeskDiveEnabledInConfig(options.localMcpConfigPath),
      version: DESKDIVE_VERSION,
      binaryPath: existsSync(binPath) ? binPath : null,
      doctor: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
