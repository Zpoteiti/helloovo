import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fingerprintLocalMcpConfig,
  removeLocalMcpEntry,
  upsertLocalMcpEntry,
  validateLocalMcpServerName,
} from "../src/local-mcp.js";
import { SAFE_ENV_WHITELIST, buildSanitizedEnv } from "../src/security.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("local MCP management & Windows env whitelist", () => {
  it("includes required Windows env keys in SAFE_ENV_WHITELIST", () => {
    for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "COMSPEC", "PATHEXT"]) {
      expect(SAFE_ENV_WHITELIST).toContain(key);
    }
    const env = buildSanitizedEnv({
      PATH: "/usr/bin",
      USERPROFILE: "C:\\Users\\demo",
      APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
      SECRET_TOKEN: "should-not-leak",
    });
    expect(env.USERPROFILE).toBe("C:\\Users\\demo");
    expect(env.APPDATA).toBe("C:\\Users\\demo\\AppData\\Roaming");
    expect(env.SECRET_TOKEN).toBeUndefined();
  });

  it("validates server names and rejects reserved prefixes", () => {
    expect(validateLocalMcpServerName("blender-mcp_1")).toBe("blender-mcp_1");
    expect(() => validateLocalMcpServerName("bad name!")).toThrow(/Invalid/);
    expect(() => validateLocalMcpServerName("local_mcp_hack")).toThrow(/Reserved/);
    expect(() => validateLocalMcpServerName("cobrowser_foo")).toThrow(/Reserved/);
    expect(() => validateLocalMcpServerName("exec")).toThrow(/Reserved/);
  });

  it("atomically upserts and removes entries in mcp.json and updates config fingerprint", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ovo-local-mcp-"));
    tempDirs.push(dir);
    const configPath = path.join(dir, "mcp.json");

    const first = await upsertLocalMcpEntry(configPath, {
      name: "blender",
      transport: "stdio",
      command: "uvx",
      args: ["blender-mcp"],
    });
    const second = await upsertLocalMcpEntry(configPath, {
      name: "blender",
      transport: "stdio",
      command: "uvx",
      args: ["blender-mcp", "--port", "9876"],
    });
    expect(fingerprintLocalMcpConfig(first)).not.toBe(fingerprintLocalMcpConfig(second));

    const mode = (await stat(configPath)).mode & 0o777;
    if (process.platform !== "win32") expect(mode).toBe(0o600);

    const parsed = JSON.parse(await readFile(configPath, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers.blender).toBeDefined();

    expect(await removeLocalMcpEntry(configPath, "blender")).toBe(true);
    expect(await removeLocalMcpEntry(configPath, "blender")).toBe(false);
  });
});
