import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DESKDIVE_SERVER_NAME,
  DESKDIVE_VERSION,
  getDeskDiveStatus,
  installDeskDive,
  isDeskDiveEnabledInConfig,
  managedDeskDiveBinaryPath,
  resolveDeskDiveAsset,
  setDeskDiveEnabledInConfig,
  verifySha256Hex,
} from "../src/main/deskdive";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ovo-deskdive-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("DeskDive managed installer & registrar", () => {
  it("resolves pinned v0.5.2 release assets for all supported OS/arch targets", () => {
    expect(resolveDeskDiveAsset("darwin", "arm64")?.assetName).toBe(
      "deskdive-aarch64-apple-darwin.tar.gz",
    );
    expect(resolveDeskDiveAsset("darwin", "x64")?.assetName).toBe(
      "deskdive-x86_64-apple-darwin.tar.gz",
    );
    expect(resolveDeskDiveAsset("linux", "arm64")?.assetName).toBe(
      "deskdive-aarch64-unknown-linux-gnu.tar.gz",
    );
    expect(resolveDeskDiveAsset("linux", "x64")?.assetName).toBe(
      "deskdive-x86_64-unknown-linux-gnu.tar.gz",
    );
    const win = resolveDeskDiveAsset("win32", "x64");
    expect(win?.assetName).toBe("deskdive-x86_64-pc-windows-msvc.zip");
    expect(win?.archiveKind).toBe("zip");
    expect(win?.binaryName).toBe("deskdive.exe");
    expect(win?.version).toBe(DESKDIVE_VERSION);
    expect(resolveDeskDiveAsset("win32", "arm64")).toBeNull();
    expect(resolveDeskDiveAsset("freebsd", "x64")).toBeNull();
  });

  it("verifies SHA-256 hex digests case-insensitively", () => {
    const payload = Buffer.from("deskdive-binary-payload");
    const expected = createHash("sha256").update(payload).digest("hex");
    expect(verifySha256Hex(payload, expected)).toBe(true);
    expect(verifySha256Hex(payload, expected.toUpperCase())).toBe(true);
    expect(verifySha256Hex(payload, "0".repeat(64))).toBe(false);
  });

  it("writes, toggles, and preserves unrelated servers in local mcp.json", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          github: { transport: "stdio", command: "npx", args: ["-y", "mcp-github"], enabled: true },
        },
      }),
      "utf8",
    );

    expect(await isDeskDiveEnabledInConfig(configPath)).toBe(false);

    const fakeBin = managedDeskDiveBinaryPath("linux", dir);
    await setDeskDiveEnabledInConfig(configPath, true, fakeBin);
    expect(await isDeskDiveEnabledInConfig(configPath)).toBe(true);

    const rawEnabled = JSON.parse(await readFile(configPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(rawEnabled.mcpServers.github?.command).toBe("npx");
    expect(rawEnabled.mcpServers[DESKDIVE_SERVER_NAME]).toEqual({
      transport: "stdio",
      command: fakeBin,
      args: ["mcp"],
      enabled: true,
    });

    await setDeskDiveEnabledInConfig(configPath, false);
    expect(await isDeskDiveEnabledInConfig(configPath)).toBe(false);
    const rawDisabled = JSON.parse(await readFile(configPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(rawDisabled.mcpServers[DESKDIVE_SERVER_NAME]?.enabled).toBe(false);
  });

  it("reports status accurately when binary is missing vs present", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "mcp.json");

    const before = await getDeskDiveStatus({
      localMcpConfigPath: configPath,
      platform: "linux",
      arch: "x64",
      homeDir: dir,
      includeDoctor: false,
    });
    expect(before.supported).toBe(true);
    expect(before.installed).toBe(false);
    expect(before.enabled).toBe(false);
    expect(before.binaryPath).toBeNull();

    const binPath = managedDeskDiveBinaryPath("linux", dir);
    await mkdir(path.dirname(binPath), { recursive: true });
    await writeFile(binPath, "#!/bin/sh\n", "utf8");
    await setDeskDiveEnabledInConfig(configPath, true, binPath);

    const after = await getDeskDiveStatus({
      localMcpConfigPath: configPath,
      platform: "linux",
      arch: "x64",
      homeDir: dir,
      includeDoctor: false,
    });
    expect(after.installed).toBe(true);
    expect(after.enabled).toBe(true);
    expect(after.binaryPath).toBe(binPath);
  });

  it("fails closed on SHA-256 mismatch without installing binary or enabling config", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "mcp.json");
    const fakeFetcher: typeof fetch = async () =>
      new Response(Buffer.from("tampered archive bytes"), { status: 200 });

    const status = await installDeskDive({
      localMcpConfigPath: configPath,
      platform: "linux",
      arch: "x64",
      homeDir: dir,
      fetcher: fakeFetcher,
      enableAfterInstall: true,
    });

    expect(status.installed).toBe(false);
    expect(status.enabled).toBe(false);
    expect(status.error).toMatch(/SHA-256 checksum mismatch/i);
    expect(await isDeskDiveEnabledInConfig(configPath)).toBe(false);
  });
});
