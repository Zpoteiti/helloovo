import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { JobManager, runCommand, type RunOptions } from "../src/exec.js";

async function runBackground(command: string, opts: RunOptions) {
  const jobs = new JobManager();
  const { jobId } = jobs.start(command, opts);
  try {
    const result = await vi.waitFor(() => {
      const poll = jobs.poll(jobId);
      expect(poll.status).toBe("exited");
      return poll;
    }, { timeout: 3000, interval: 20 });
    expect(jobs.poll(jobId, result.offsets)).toMatchObject({ stdout: "", stderr: "" });
    return result;
  } finally {
    jobs.killAll();
  }
}

describe("daemon shell output and completion", () => {
  // Split two distinct UTF-8 characters across separate writes on each pipe.
  const splitOutput = [
    `node -e "const { writeSync } = require('node:fs');`,
    `const out = Buffer.from('a猫b'), err = Buffer.from('🍊c');`,
    `function send(start, end) {`,
    `  writeSync(1, out.subarray(start, end));`,
    `  writeSync(2, err.subarray(start, end));`,
    `}`,
    `send(0, 2); setTimeout(send, 20, 2, 4); setTimeout(send, 40, 4)"`,
  ].join(" ");

  it.each([
    { maxOutputBytes: 0, stdout: "", stderr: "", truncated: true },
    { maxOutputBytes: 2, stdout: "a", stderr: "", truncated: true },
    { maxOutputBytes: 4, stdout: "a猫", stderr: "🍊", truncated: true },
    { maxOutputBytes: 5, stdout: "a猫b", stderr: "🍊c", truncated: false },
  ])("keeps complete characters within each $maxOutputBytes-byte limit", async ({ maxOutputBytes, ...expected }) => {
    const opts = { maxOutputBytes, timeoutMs: 2500 };
    const [foreground, background] = await Promise.all([
      runCommand(splitOutput, opts),
      runBackground(splitOutput, opts),
    ]);
    expect(foreground).toEqual({ ...expected, exitCode: 0, signal: null, timedOut: false });
    expect(background).toMatchObject({
      ...foreground, offsets: { stdout: expected.stdout.length, stderr: expected.stderr.length },
    });
  });

  it("does not replace a spawn error with a later close code", async () => {
    const opts = { cwd: join(tmpdir(), randomUUID()) };
    const foreground = await runCommand("echo never-started", opts);
    expect(foreground).toMatchObject({ exitCode: null, signal: null, stderr: expect.stringContaining("ENOENT") });
    expect(await runBackground("echo never-started", opts)).toMatchObject(foreground);
  });

  it("reports a background timeout after killing the process", async () => {
    const result = await runBackground(`node -e "setInterval(() => {}, 1000)"`, { timeoutMs: 150 });
    expect(result).toMatchObject({ status: "exited", timedOut: true });
    expect(result.exitCode).not.toBe(0);
  });
});
