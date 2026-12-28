import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildShellSpawnSpec } from "../src/exec.js";
import {
  buildSanitizedEnv,
  isPathInside,
  writeFileAtomic,
} from "../src/security.js";

describe("cross-platform daemon helpers", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("isPathInside", () => {
    it("matches Windows paths case-insensitively and handles drive roots", () => {
      expect(isPathInside("C:\\Users\\Alice", "c:\\users\\alice\\docs\\a.txt", "win32")).toBe(true);
      expect(isPathInside("C:\\Users\\Alice", "C:/Users/Alice/sub/file.md", "win32")).toBe(true);
      expect(isPathInside("C:\\Users\\Alice", "C:\\Users\\AliceEvil\\a.txt", "win32")).toBe(false);
      expect(isPathInside("C:\\", "c:\\Windows\\System32\\cmd.exe", "win32")).toBe(true);
      expect(isPathInside("C:\\", "D:\\secret.txt", "win32")).toBe(false);
    });

    it("preserves case sensitivity and handles root on POSIX", () => {
      expect(isPathInside("/home/alice", "/home/alice/file.txt", "linux")).toBe(true);
      expect(isPathInside("/home/alice/", "/home/alice/file.txt", "linux")).toBe(true);
      expect(isPathInside("/home/alice", "/home/alice2/file.txt", "linux")).toBe(false);
      expect(isPathInside("/home/alice", "/Home/Alice/file.txt", "linux")).toBe(false);
      expect(isPathInside("/", "/etc/hosts", "darwin")).toBe(true);
    });
  });

  describe("buildSanitizedEnv", () => {
    it("resolves mixed-case Windows environment variable names", () => {
      const env = buildSanitizedEnv(
        {
          Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          SystemRoot: "C:\\Windows",
          ProgramFiles: "C:\\Program Files",
          SECRET_TOKEN: "should-be-stripped",
        },
        { platform: "win32" },
      );

      expect(env.PATH).toBe("C:\\Windows\\System32;C:\\Program Files\\nodejs");
      expect(env.COMSPEC).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(env.SYSTEMROOT).toBe("C:\\Windows");
      expect(env.PROGRAMFILES).toBe("C:\\Program Files");
      expect(env.SECRET_TOKEN).toBeUndefined();
    });

    it("augments minimal macOS GUI launchd PATH without duplicating existing entries", () => {
      const env = buildSanitizedEnv(
        {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: "/Users/alice",
        },
        { platform: "darwin" },
      );

      const parts = env.PATH!.split(":");
      expect(parts[0]).toBe("/usr/local/bin");
      expect(parts.filter((p) => p === "/usr/local/bin")).toHaveLength(1);
      expect(parts).toContain("/opt/homebrew/bin");
      expect(parts).toContain("/opt/homebrew/sbin");
      expect(parts).toContain("/Users/alice/.local/bin");
      expect(parts).toContain("/Users/alice/.cargo/bin");
    });

    it("does not inject macOS Homebrew paths on Linux", () => {
      const env = buildSanitizedEnv(
        { PATH: "/usr/bin:/bin", HOME: "/home/alice" },
        { platform: "linux" },
      );
      expect(env.PATH).toBe("/usr/bin:/bin");
    });
  });

  describe("buildShellSpawnSpec", () => {
    it("uses UTF-8 codepage and non-detached spawn on Windows", () => {
      const spec = buildShellSpawnSpec("echo hello", "win32");
      expect(spec.file).toBe("cmd.exe");
      expect(spec.detached).toBe(false);
      expect(spec.args).toEqual(["/d", "/s", "/c", "chcp 65001 >nul 2>nul & echo hello"]);
    });

    it("uses /bin/sh with detached process group on POSIX", () => {
      const spec = buildShellSpawnSpec("echo hello", "darwin");
      expect(spec.file).toBe("/bin/sh");
      expect(spec.detached).toBe(true);
      expect(spec.args).toEqual(["-c", "echo hello"]);
    });
  });

  describe("writeFileAtomic", () => {
    it("writes and overwrites files cleanly", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ovo-atomic-"));
      tempDirs.push(dir);
      const target = path.join(dir, "nested", "secret.json");
      await writeFileAtomic(target, '{"ok":1}\n');
      expect(await readFile(target, "utf8")).toBe('{"ok":1}\n');
      await writeFileAtomic(target, '{"ok":2}\n');
      expect(await readFile(target, "utf8")).toBe('{"ok":2}\n');
    });
  });
});
