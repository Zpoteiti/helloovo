import { readFile, rm } from "node:fs/promises";
import { writeFileAtomic } from "./security.js";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { z } from "zod";

export interface DeviceConfig {
  serverUrl: string | null;
  deviceId: string | null;
  deviceToken: string | null;
  deviceName: string;
  /** Ed25519 TOFU pin (SHA-256 hex of the server's raw public key). */
  serverFingerprint: string | null;
  workspaceRoots: string[];
  /** When true, restrict file tools strictly to `workspaceRoots`; defaults to false (follow OS user permissions). */
  restrictToWorkspaceRoots?: boolean;
  localMcpConfigPath: string;
}

export function defaultConfigDir(): string {
  return path.join(homedir(), ".helloovo");
}

export function defaultConfigPath(): string {
  return path.join(defaultConfigDir(), "config.json");
}

export function defaultLocalMcpConfigPath(): string {
  return path.join(defaultConfigDir(), "mcp.json");
}

export function defaultOAuthTokensPath(): string {
  return path.join(defaultConfigDir(), "mcp-oauth-tokens.json");
}

export function defaultConfig(): DeviceConfig {
  return {
    serverUrl: null,
    deviceId: null,
    deviceToken: null,
    deviceName: hostname() || "helloovo-device",
    serverFingerprint: null,
    workspaceRoots: [process.cwd()],
    restrictToWorkspaceRoots: false,
    localMcpConfigPath: defaultLocalMcpConfigPath(),
  };
}

const DeviceConfigSchema = z.object({
  serverUrl: z.string().url().nullable().default(null),
  deviceId: z.string().nullable().default(null),
  deviceToken: z.string().nullable().default(null),
  deviceName: z.string().min(1).default(hostname() || "helloovo-device"),
  serverFingerprint: z.string().nullable().default(null),
  workspaceRoots: z.array(z.string().min(1)).default([process.cwd()]),
  restrictToWorkspaceRoots: z.boolean().default(false),
  localMcpConfigPath: z.string().min(1).default(defaultLocalMcpConfigPath()),
});

export function resolvePairRoots(rootArgs?: string[]): {
  workspaceRoots: string[];
  restrictToWorkspaceRoots: boolean;
} {
  if (rootArgs && rootArgs.length > 0) {
    return {
      workspaceRoots: rootArgs.map((r) => path.resolve(r)),
      restrictToWorkspaceRoots: true,
    };
  }
  return {
    workspaceRoots: [homedir()],
    restrictToWorkspaceRoots: false,
  };
}

export async function loadConfig(configPath = defaultConfigPath()): Promise<DeviceConfig> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig();
    throw err;
  }
  const parsed = DeviceConfigSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`Invalid config at ${configPath}: ${parsed.error.message}`);
  }
  return parsed.data;
}

export async function saveConfig(config: DeviceConfig, configPath = defaultConfigPath()): Promise<void> {
  const data = `${JSON.stringify(DeviceConfigSchema.parse(config), null, 2)}\n`;
  await writeFileAtomic(configPath, data, { mode: 0o600, dirMode: 0o700 });
}

export async function deleteConfig(configPath = defaultConfigPath()): Promise<void> {
  await rm(configPath, { force: true });
}
