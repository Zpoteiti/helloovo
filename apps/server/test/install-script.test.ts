import { once } from "node:events";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createHealthRoutes, healthRoutes } from "../src/routes/health.js";
import {
  DAEMON_BUNDLE_FILENAME,
  DAEMON_NODE_VERSION,
  renderInstallScript,
  resolveDaemonBundleDir,
  shellSingleQuote,
} from "../src/lib/install-script.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ovo-install-test-"));
  tempDirs.push(dir);
  return dir;
}

function runBash(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-s", "--", ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(script);
  });
}

function runCmd(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("headless daemon installer endpoints", () => {
  it("serves GET /install.sh with shellscript headers, valid bash syntax, and baked-in server URL", async () => {
    const res = await healthRoutes.request("http://localhost/install.sh");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/x-shellscript; charset=utf-8",
    );
    expect(res.headers.get("content-disposition")).toBe(
      'inline; filename="install.sh"',
    );
    expect(res.headers.get("cache-control")).toBe("no-store");

    const script = await res.text();
    expect(script.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(script).not.toContain("`");
    expect(script).not.toContain("\0");
    expect(script).toContain(`NODE_VERSION="${DAEMON_NODE_VERSION}"`);
    expect(script).toContain("node-${NODE_VERSION}-linux-arm64-musl.tar.xz");
    expect(script).toContain("node-${NODE_VERSION}-linux-x64-glibc-217.tar.xz");
    expect(script).toContain("dl-cdn.alpinelinux.org/alpine/v3.21/main/aarch64");
    expect(script).toContain("ld-musl-aarch64.so.1");
    expect(script).toContain("--max-old-space-size=96");
    expect(script).toContain("/install/ovo.mjs");
    expect(script).toContain("/install/ovo.mjs.sha256");
    expect(script).toContain("~/.helloovo/mcp.json");
    expect(script).not.toContain("Authorized workspace root(s)");
    expect(script).toContain("Default directory: ${HOME} (file tools follow user OS permissions)");
    expect(script).toContain("Restricted roots: ${FINAL_ROOTS_DISPLAY}");

    const syntax = spawnSync("bash", ["-n", "-c", script], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it("safely single-quotes malicious URLs without breaking bash syntax or executing commands", async () => {
    const marker = path.join(await makeTempDir(), "should-not-exist");
    const nastyUrl = `https://evil.example/'$(touch ${marker})';echo pwned`;
    expect(shellSingleQuote(nastyUrl)).toBe(
      `'https://evil.example/'\\''$(touch ${marker})'\\'';echo pwned'`,
    );

    const script = renderInstallScript(nastyUrl);
    const syntax = spawnSync("bash", ["-n", "-c", script], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(syntax.status, syntax.stderr).toBe(0);

    const help = spawnSync("bash", ["-c", script, "bash", "--help"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("Usage: install.sh [options]");
    expect(help.stdout).toContain("--skip-pair");

    const check = spawnSync("bash", ["-c", `test ! -e ${shellSingleQuote(marker)}`]);
    expect(check.status).toBe(0);
  });

  it("exits non-zero cleanly in non-interactive mode without --code or --skip-pair", async () => {
    const fakeHome = await makeTempDir();
    const script = renderInstallScript("https://helloovo.example.com");
    const result = spawnSync("bash", ["-c", script, "bash", "--yes"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--code");
    expect(result.stderr).toContain("--skip-pair");
  });

  it("downloads, verifies SHA-256, writes launcher, and upgrades cleanly with --skip-pair --no-service", async () => {
    const fakeHome = await makeTempDir();
    const realBundlePath = path.join(
      resolveDaemonBundleDir(),
      DAEMON_BUNDLE_FILENAME,
    );
    const bundleBytes = existsSync(realBundlePath)
      ? await readFile(realBundlePath)
      : Buffer.from('#!/usr/bin/env node\nconsole.log(JSON.stringify({paired:false}));\n');
    const bundleSha = createHash("sha256").update(bundleBytes).digest("hex");

    const server = http.createServer((req, res) => {
      if (req.url === "/install/ovo.mjs") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        res.end(bundleBytes);
        return;
      }
      if (req.url === "/install/ovo.mjs.sha256") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(`${bundleSha}\n`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const script = renderInstallScript(baseUrl);
      const env = { ...process.env, HOME: fakeHome };
      const firstRun = await runBash(
        script,
        ["--skip-pair", "--no-service", "--yes"],
        env,
      );
      expect(firstRun.status, firstRun.stderr).toBe(0);
      expect(firstRun.stderr).toContain("helloovo daemon install complete");
      expect(firstRun.stderr).toContain("Device:     (not paired yet)");
      expect(firstRun.stderr).toContain("Default directory:");
      expect(firstRun.stderr).toContain("ovo pair --server");

      const launcher = path.join(fakeHome, ".local/bin/ovo");
      expect(existsSync(launcher)).toBe(true);
      const installedBundle = await readFile(
        path.join(fakeHome, ".local/share/helloovo-daemon/app/ovo.mjs"),
      );
      expect(createHash("sha256").update(installedBundle).digest("hex")).toBe(bundleSha);

      const profile = await readFile(path.join(fakeHome, ".profile"), "utf8");
      expect(profile).toContain(".local/bin");

      const status = await runCmd(launcher, ["status"], env);
      const parsed = JSON.parse(status.stdout) as { paired?: boolean };
      expect(parsed.paired).toBe(false);

      // Re-run to verify idempotent in-place upgrade doesn't duplicate ~/.profile block.
      const secondRun = await runBash(
        script,
        ["--skip-pair", "--no-service", "--yes"],
        env,
      );
      expect(secondRun.status, secondRun.stderr).toBe(0);
      const profileAfter = await readFile(path.join(fakeHome, ".profile"), "utf8");
      expect(profileAfter).toBe(profile);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serves GET /install/ovo.mjs and GET /install/ovo.mjs.sha256 with matching checksum", async () => {
    const bundleDir = await makeTempDir();
    const sample = Buffer.from("#!/usr/bin/env node\nconsole.log('ok');\n");
    const sampleSha = createHash("sha256").update(sample).digest("hex");
    await writeFile(path.join(bundleDir, "ovo.mjs"), sample);
    await writeFile(path.join(bundleDir, "ovo.mjs.sha256"), `${sampleSha}\n`);
    const routes = createHealthRoutes({ daemonBundleDir: bundleDir });

    const [bundleRes, shaRes] = await Promise.all([
      routes.request("http://localhost/install/ovo.mjs"),
      routes.request("http://localhost/install/ovo.mjs.sha256"),
    ]);

    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(bundleRes.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await bundleRes.arrayBuffer())).toEqual(sample);

    expect(shaRes.status).toBe(200);
    expect(shaRes.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(shaRes.headers.get("cache-control")).toBe("no-store");
    expect((await shaRes.text()).trim()).toBe(sampleSha);

    const realBundlePath = path.join(
      resolveDaemonBundleDir(),
      DAEMON_BUNDLE_FILENAME,
    );
    if (existsSync(realBundlePath)) {
      const [realBundleRes, realShaRes] = await Promise.all([
        healthRoutes.request("http://localhost/install/ovo.mjs"),
        healthRoutes.request("http://localhost/install/ovo.mjs.sha256"),
      ]);
      expect(realBundleRes.status).toBe(200);
      expect(realShaRes.status).toBe(200);
      const realBytes = Buffer.from(await realBundleRes.arrayBuffer());
      const realSha = (await realShaRes.text()).trim();
      expect(realSha).toMatch(/^[0-9a-f]{64}$/);
      expect(realSha).toBe(
        createHash("sha256").update(realBytes).digest("hex"),
      );
    }
  });

  it("returns 404 JSON when daemon bundle files are missing or checksum is invalid", async () => {
    const emptyDir = await makeTempDir();
    const routes = createHealthRoutes({ daemonBundleDir: emptyDir });

    const bundleRes = await routes.request("http://localhost/install/ovo.mjs");
    expect(bundleRes.status).toBe(404);
    const bundleJson = (await bundleRes.json()) as {
      error?: { code?: string };
    };
    expect(bundleJson.error?.code).toBe("not_found");

    const shaRes = await routes.request(
      "http://localhost/install/ovo.mjs.sha256",
    );
    expect(shaRes.status).toBe(404);

    await writeFile(path.join(emptyDir, "ovo.mjs.sha256"), "not-a-sha\n");
    const badShaRes = await routes.request(
      "http://localhost/install/ovo.mjs.sha256",
    );
    expect(badShaRes.status).toBe(404);
  });

  it("extracts concatenated multi-stream Alpine .apk archives via gzip -dc | tar -xif -", async () => {
    const work = await makeTempDir();
    const script = renderInstallScript("https://helloovo.example.com");
    expect(script).toContain('gzip -dc "$archive" | tar -xif - -C "$dest" "$@"');

    const match = script.match(/extract_apk_archive\(\) \{[\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const res = spawnSync(
      "bash",
      [
        "-euo",
        "pipefail",
        "-c",
        `
die() { echo "$*" >&2; exit 1; }
${match![0]}
mkdir -p "$1/s1" "$1/s2/lib" "$1/out"
printf 'pkgname = musl\\n' > "$1/s1/.PKGINFO"
printf 'ld-musl-stub\\n' > "$1/s2/lib/ld-musl-aarch64.so.1"
tar -czf "$1/s1.tgz" -C "$1/s1" .PKGINFO
tar -czf "$1/s2.tgz" -C "$1/s2" lib/ld-musl-aarch64.so.1
cat "$1/s1.tgz" "$1/s2.tgz" > "$1/musl.apk"
extract_apk_archive "$1/musl.apk" "$1/out"
test -f "$1/out/.PKGINFO"
test -f "$1/out/lib/ld-musl-aarch64.so.1"
`,
        "_",
        work,
      ],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
  });
});
