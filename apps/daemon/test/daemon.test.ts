import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultConfig, loadConfig, resolvePairRoots, saveConfig } from "../src/config";
import { JobManager, runCommand } from "../src/exec";
import { editFileTool, globTool, grepTool, readFileTool } from "../src/fs-tools";
import { buildSanitizedEnv, resolveSafePath, validateDeviceName, verifyServerHandshake } from "../src/security";

describe("buildSanitizedEnv", () => {
  it("keeps only whitelisted variables and strips secrets", () => {
    const env = buildSanitizedEnv({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      USER: "tester",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      TMPDIR: "/tmp",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      GITHUB_TOKEN: "ghp_secret",
      OPENAI_API_KEY: "sk-secret",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      DATABASE_URL: "postgres://secret",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      USER: "tester",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      TMPDIR: "/tmp",
    });
    expect(Object.keys(env).every((k) => !/TOKEN|KEY|SECRET|SSH|AWS|DATABASE/.test(k))).toBe(true);
  });
});

describe("resolveSafePath", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), "ovo-sec-"));
    root = path.join(base, "root");
    outside = path.join(base, "outside");
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "secret");
    await writeFile(path.join(root, "ok.txt"), "ok");
    await symlink(path.join(outside, "secret.txt"), path.join(root, "escape-file.txt"));
    await symlink(outside, path.join(root, "escape-dir"));
    await symlink(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
    await mkdir(path.join(root, "sub"), { recursive: true });
    await symlink(path.join(root, "ok.txt"), path.join(root, "inside-link.txt"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("allows targets inside the root and blocks traversal", async () => {
    expect(await resolveSafePath(root, "ok.txt")).toBe(path.join(root, "ok.txt"));
    expect(await resolveSafePath(root, "new-dir/new-file.txt")).toBe(path.join(root, "new-dir", "new-file.txt"));
    await expect(resolveSafePath(root, "../outside/secret.txt")).rejects.toMatchObject({ code: "path_escape" });
    await expect(resolveSafePath(root, "/etc/passwd")).rejects.toMatchObject({ code: "path_escape" });
    await expect(resolveSafePath(root, "sub/../../outside/secret.txt")).rejects.toMatchObject({ code: "path_escape" });
  });

  it("blocks symlink escapes including dangling symlinks", async () => {
    await expect(resolveSafePath(root, "escape-file.txt")).rejects.toMatchObject({ code: "path_escape" });
    await expect(resolveSafePath(root, "escape-dir/secret.txt")).rejects.toMatchObject({ code: "path_escape" });
    await expect(resolveSafePath(root, "dangling.txt")).rejects.toMatchObject({ code: "path_escape" });
    expect(await resolveSafePath(root, "inside-link.txt")).toBe(path.join(root, "ok.txt"));
  });

  it("allows absolute and symlink paths outside root when restrict is false while keeping relative base and null-byte checks", async () => {
    const outsideFile = path.join(outside, "secret.txt");
    expect(await resolveSafePath(root, outsideFile, { restrict: false })).toBe(outsideFile);
    expect(await resolveSafePath(root, "escape-file.txt", { restrict: false })).toBe(outsideFile);
    expect(await resolveSafePath(root, "ok.txt", { restrict: false })).toBe(path.join(root, "ok.txt"));
    expect(await resolveSafePath(root, "new-dir/new-file.txt", { restrict: false })).toBe(
      path.join(root, "new-dir", "new-file.txt"),
    );
    await expect(resolveSafePath(root, `${outsideFile}\0`, { restrict: false })).rejects.toMatchObject({
      code: "path_escape",
    });
    expect(await readFileTool(root, { path: outsideFile }, { restrict: false })).toMatchObject({
      format: "text",
      content: expect.stringContaining("secret"),
    });
    // Default glob/grep path still anchors at root (not `/`).
    const globbed = await globTool(root, { pattern: "*.txt" }, { restrict: false });
    expect(globbed).toContain("ok.txt");
    expect(globbed).toContain("escape-file.txt");
    expect(globbed).not.toContain(outsideFile);
  });

  it("blocks ReDoS patterns, oversized edits, and binary/oversized single-file grep", async () => {
    await expect(
      grepTool(root, { pattern: "(a+)+$" }),
    ).rejects.toMatchObject({ code: "invalid_pattern" });
    await expect(
      grepTool(root, { pattern: "a".repeat(300) }),
    ).rejects.toMatchObject({ code: "invalid_pattern" });

    const binPath = path.join(root, "bin.dat");
    await writeFile(binPath, Buffer.from([0x61, 0x00, 0x62]));
    expect(await grepTool(root, { pattern: "a", path: "bin.dat" })).toEqual([]);

    const bigPath = path.join(root, "big.txt");
    await writeFile(bigPath, Buffer.alloc(6 * 1024 * 1024, "x"));
    await expect(
      editFileTool(root, { path: "big.txt", oldString: "x", newString: "y" }),
    ).rejects.toMatchObject({ code: "file_too_large" });
    await expect(
      grepTool(root, { pattern: "x", path: "big.txt" }),
    ).rejects.toMatchObject({ code: "file_too_large" });
  });
});

describe("validateDeviceName", () => {
  it("rejects reserved cloud device names", () => {
    for (const name of ["server", "cloud", "sandbox", " Cloud ", "SANDBOX"]) {
      expect(() => validateDeviceName(name)).toThrowError(/reserved/i);
      try {
        validateDeviceName(name);
      } catch (err) {
        expect((err as { code?: string }).code).toBe("reserved_device_name");
      }
    }
    expect(validateDeviceName("  my-laptop  ")).toBe("my-laptop");
  });
});

describe("exec", () => {
  const jobs = new JobManager();

  it("runs a foreground command with sanitized env", async () => {
    const result = await runCommand(`node -e "console.log(process.env.GITHUB_TOKEN ?? 'sanitized')"`);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("sanitized");
    expect(result.timedOut).toBe(false);
  });

  it("times out and kills the process group", async () => {
    const started = Date.now();
    const result = await runCommand(`node -e "setInterval(() => {}, 1000)"`, { timeoutMs: 150 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("starts, polls incrementally, and kills background jobs", async () => {
    const { jobId } = jobs.start(`node -e "console.log('first'); setTimeout(() => console.error('second'), 100); setTimeout(() => process.exit(3), 250)"`);
    let poll = jobs.poll(jobId);
    expect(poll.status).toBe("running");
    const firstOut = poll.stdout;
    await new Promise((r) => setTimeout(r, 500));
    poll = jobs.poll(jobId, { stdout: poll.offsets.stdout, stderr: poll.offsets.stderr });
    expect(poll.status).toBe("exited");
    expect(poll.exitCode).toBe(3);
    expect(firstOut + poll.stdout).toBe("first\n");
    expect(poll.stderr).toBe("second\n");
    const empty = jobs.poll(jobId, poll.offsets);
    expect(empty.stdout).toBe("");
    expect(empty.stderr).toBe("");

    const longJob = jobs.start(`node -e "setInterval(() => {}, 1000)"`);
    const killed = jobs.kill(longJob.jobId);
    expect(killed.killed).toBe(true);
    expect(jobs.poll(longJob.jobId).status).toBe("killed");
  });
});

describe("TOFU Ed25519 verification", () => {
  function makeKeyPair() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ format: "der", type: "spki" });
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const raw = der.subarray(der.length - 32);
    return { publicKey, privateKey, pem, raw, fingerprint: createHash("sha256").update(der).digest("hex") };
  }

  function makeAck(keys: ReturnType<typeof makeKeyPair>, nonce = "nonce-abc", deviceId = "dev-1") {
    const payload = `${deviceId}:${nonce}:${keys.fingerprint}`;
    const signature = sign(null, Buffer.from(payload, "utf8"), keys.privateKey).toString("base64url");
    return {
      deviceId,
      serverPublicKey: keys.pem,
      serverFingerprint: keys.fingerprint,
      serverSignature: signature,
      nonce,
    };
  }

  it("pins on first contact and accepts the pinned fingerprint", () => {
    const keys = makeKeyPair();
    const ack = makeAck(keys);
    const first = verifyServerHandshake(ack, null, "nonce-abc");
    expect(first.fingerprint).toBe(keys.fingerprint);
    expect(verifyServerHandshake(ack, first.fingerprint, "nonce-abc").fingerprint).toBe(keys.fingerprint);
    expect(verifyServerHandshake(ack, keys.raw.toString("base64"), "nonce-abc").fingerprint).toBe(keys.fingerprint);
  });

  it("rejects a mismatched pin, nonce replay mismatch, and a forged signature", () => {
    const serverKeys = makeKeyPair();
    const otherKeys = makeKeyPair();
    const ack = makeAck(serverKeys);
    expect(() => verifyServerHandshake(ack, otherKeys.fingerprint)).toThrowError(/pinned/i);
    try {
      verifyServerHandshake(ack, otherKeys.fingerprint);
    } catch (err) {
      expect((err as { code?: string }).code).toBe("server_fingerprint_mismatch");
    }
    expect(() => verifyServerHandshake(ack, null, "different-expected-nonce")).toThrowError(/nonce/i);
    const forged = { ...ack, serverSignature: Buffer.alloc(64).toString("base64url") };
    expect(() => verifyServerHandshake(forged)).toThrowError(/signature/i);
    const wrongNonce = { ...ack, nonce: "different-nonce" };
    expect(() => verifyServerHandshake(wrongNonce)).toThrowError(/signature/i);
  });
});

describe("config", () => {
  it("saves config with mode 0600 and loads it back", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ovo-cfg-"));
    try {
      const configPath = path.join(dir, ".helloovo", "config.json");
      const config = {
        ...defaultConfig(),
        serverUrl: "https://example.test",
        deviceId: "dev-1",
        deviceToken: "tok-secret",
        deviceName: "laptop",
        workspaceRoots: [dir],
      };
      await saveConfig(config, configPath);
      const info = await stat(configPath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await loadConfig(configPath)).toEqual(config);
      expect(config.restrictToWorkspaceRoots).toBe(false);
      expect(JSON.parse(await readFile(configPath, "utf8")).serverFingerprint).toBeNull();

      // Legacy config omitting restrictToWorkspaceRoots defaults to false.
      const legacy = { ...config } as Record<string, unknown>;
      delete legacy.restrictToWorkspaceRoots;
      await writeFile(configPath, JSON.stringify(legacy));
      expect((await loadConfig(configPath)).restrictToWorkspaceRoots).toBe(false);

      // Explicit --root enables whitelist restriction; omitting --root defaults to homedir() unrestricted.
      expect(resolvePairRoots(undefined)).toEqual({
        workspaceRoots: [homedir()],
        restrictToWorkspaceRoots: false,
      });
      expect(resolvePairRoots(["./sub"])).toEqual({
        workspaceRoots: [path.resolve("./sub")],
        restrictToWorkspaceRoots: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("readFileTool PDF and binary document handling", () => {
  it("returns native PDF bytes, rejects encrypted PDFs, and rejects Office binaries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ovo-read-"));
    try {
      await writeFile(path.join(dir, "sample.pdf"), "%PDF-1.4\nhello\n%%EOF\n");
      await writeFile(
        path.join(dir, "locked.pdf"),
        "%PDF-1.7\ntrailer << /Size 5 /Root 1 0 R /Encrypt 4 0 R >>\n%%EOF\n",
      );
      await writeFile(path.join(dir, "sheet.xlsx"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

      const pdfRes = await readFileTool(dir, { path: "sample.pdf" });
      expect(pdfRes).toMatchObject({
        ok: true,
        type: "pdf",
        format: "pdf",
        mime: "application/pdf",
      });

      await expect(readFileTool(dir, { path: "locked.pdf" })).rejects.toMatchObject({
        code: "pdf_encrypted",
      });

      await expect(readFileTool(dir, { path: "sheet.xlsx" })).rejects.toMatchObject({
        code: "binary_file",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
