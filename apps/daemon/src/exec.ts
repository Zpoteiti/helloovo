import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { buildSanitizedEnv } from "./security.js";

export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface ShellSpawnSpec {
  file: string;
  args: string[];
  detached: boolean;
}

export function buildShellSpawnSpec(
  command: string,
  platform: NodeJS.Platform = process.platform,
): ShellSpawnSpec {
  if (platform === "win32") {
    // Switch cmd.exe to UTF-8 (65001) so non-ASCII output isn't garbled as CP936/ANSI,
    // and avoid `detached: true` on Windows where it can defeat `windowsHide: true`
    // (killProcessTree already uses `taskkill /T /F` on win32).
    return {
      file: "cmd.exe",
      args: ["/d", "/s", "/c", `chcp 65001 >nul 2>nul & ${command}`],
      detached: false,
    };
  }
  return {
    file: "/bin/sh",
    args: ["-c", command],
    detached: true,
  };
}

function spawnShell(command: string, cwd?: string) {
  const env = buildSanitizedEnv();
  const spec = buildShellSpawnSpec(command);
  return spawn(spec.file, spec.args, {
    env,
    cwd,
    detached: spec.detached,
    windowsHide: true,
  });
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // fall through to child.kill
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

export type JobStatus = "running" | "exited" | "killed";
export interface JobPollOffset {
  stdout?: number;
  stderr?: number;
}
export interface JobPollResult extends RunResult {
  jobId: string;
  status: JobStatus;
  offsets: { stdout: number; stderr: number };
}

interface Job {
  child: ChildProcess | null;
  status: JobStatus;
  result: RunResult;
}

function initialResult(stderr = ""): RunResult {
  return { exitCode: null, signal: null, stdout: "", stderr, timedOut: false, truncated: false };
}

function startJob(command: string, opts: RunOptions, onFinish?: (result: RunResult) => void): Job {
  const child = spawnShell(command, opts.cwd ?? process.cwd());
  const result = initialResult();
  const job: Job = { child, status: "running", result };
  const limit = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const remaining = { stdout: limit, stderr: limit };
  const append = (stream: "stdout" | "stderr", chunk: string) => {
    if (!job.child) return;
    const available = remaining[stream];
    if (available > 0) {
      const size = Buffer.byteLength(chunk);
      if (size <= available) {
        result[stream] += chunk;
        remaining[stream] -= size;
        return;
      }
      // Buffer.write stops before an incomplete UTF-8 character. Once the
      // prefix ends, later chunks must not fill the skipped character's space.
      const prefix = Buffer.alloc(available);
      const written = prefix.write(chunk);
      result[stream] += prefix.toString("utf8", 0, written);
    }
    remaining[stream] = 0;
    result.truncated = true;
  };
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream]?.setEncoding("utf8").on("data", (chunk: string) => append(stream, chunk));
  }

  const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
    if (job.status !== "running") return;
    result.timedOut = true;
    killProcessTree(child);
  }, opts.timeoutMs);
  if (!onFinish) timer?.unref();

  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    // A failed spawn emits both error and close. Keep the first outcome.
    if (!job.child) return;
    job.child = null;
    clearTimeout(timer);
    if (job.status === "running") job.status = "exited";
    result.exitCode = code;
    result.signal = signal;
    onFinish?.(result);
  };
  child.on("error", (error) => {
    append("stderr", error.message);
    finish(null, null);
  });
  child.once("close", finish);
  return job;
}

export function runCommand(command: string, opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    try {
      startJob(command, { ...opts, timeoutMs: opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS }, resolve);
    } catch (err) {
      resolve(initialResult(err instanceof Error ? err.message : String(err)));
    }
  });
}

export class JobManager {
  private jobs = new Map<string, Job>();

  start(command: string, opts: RunOptions = {}): { jobId: string } {
    const jobId = randomUUID();
    this.jobs.set(jobId, startJob(command, opts));
    // Bound retained jobs by evicting oldest completed jobs first.
    if (this.jobs.size > 100) {
      for (const [id, candidate] of this.jobs) {
        if (this.jobs.size <= 100) break;
        if (candidate.status === "running") continue;
        this.jobs.delete(id);
      }
    }
    return { jobId };
  }

  poll(jobId: string, offset: number | JobPollOffset = 0): JobPollResult {
    const { status, result } = this.require(jobId);
    const outOff = typeof offset === "number" ? offset : offset.stdout ?? 0;
    const errOff = typeof offset === "number" ? offset : offset.stderr ?? 0;
    return {
      ...result,
      jobId,
      status,
      stdout: result.stdout.slice(Math.max(0, outOff)),
      stderr: result.stderr.slice(Math.max(0, errOff)),
      offsets: { stdout: result.stdout.length, stderr: result.stderr.length },
    };
  }

  kill(jobId: string): { jobId: string; killed: boolean; status: JobStatus } {
    const job = this.require(jobId);
    if (!job.child || job.status !== "running") return { jobId, killed: false, status: job.status };
    job.status = "killed";
    killProcessTree(job.child);
    return { jobId, killed: true, status: job.status };
  }

  killAll(): void {
    for (const id of this.jobs.keys()) this.kill(id);
  }

  private require(jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown job: ${jobId}`);
    return job;
  }
}
