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

export function runCommand(command: string, opts: RunOptions = {}): Promise<RunResult> {
  const maxBytes = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnShell(command, opts.cwd ?? process.cwd());
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        truncated: false,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const append = (stream: "out" | "err", chunk: string) => {
      if (stream === "out") {
        if (stdoutBytes >= maxBytes) return void (truncated = true);
        const remaining = maxBytes - stdoutBytes;
        const buf = Buffer.from(chunk);
        const take = Math.min(buf.length, remaining);
        stdout += buf.subarray(0, take).toString("utf8");
        stdoutBytes += take;
        if (take < buf.length) truncated = true;
      } else {
        if (stderrBytes >= maxBytes) return void (truncated = true);
        const remaining = maxBytes - stderrBytes;
        const buf = Buffer.from(chunk);
        const take = Math.min(buf.length, remaining);
        stderr += buf.subarray(0, take).toString("utf8");
        stderrBytes += take;
        if (take < buf.length) truncated = true;
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => append("out", chunk));
    child.stderr?.on("data", (chunk: string) => append("err", chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, signal, stdout, stderr, timedOut, truncated });
    };
    child.on("error", (err) => {
      append("err", err.message);
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

export type JobStatus = "running" | "exited" | "killed";
export interface JobPollOffset {
  stdout?: number;
  stderr?: number;
}
export interface JobPollResult {
  jobId: string;
  status: JobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  offsets: { stdout: number; stderr: number };
  timedOut: boolean;
  truncated: boolean;
}

interface Job {
  id: string;
  child: ChildProcess;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  status: JobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  truncated: boolean;
  maxBytes: number;
}

export class JobManager {
  private jobs = new Map<string, Job>();

  start(command: string, opts: RunOptions = {}): { jobId: string } {
    const maxBytes = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    const child = spawnShell(command, opts.cwd ?? process.cwd());
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const job: Job = {
      id: randomUUID(),
      child,
      stdout: "",
      stderr: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      status: "running",
      exitCode: null,
      signal: null,
      timedOut: false,
      truncated: false,
      maxBytes,
    };
    const append = (stream: "out" | "err", chunk: string) => {
      const bytesKey = stream === "out" ? "stdoutBytes" : "stderrBytes";
      const textKey = stream === "out" ? "stdout" : "stderr";
      if (job[bytesKey] >= job.maxBytes) {
        job.truncated = true;
        return;
      }
      const buf = Buffer.from(chunk);
      const take = Math.min(buf.length, job.maxBytes - job[bytesKey]);
      job[textKey] += buf.subarray(0, take).toString("utf8");
      job[bytesKey] += take;
      if (take < buf.length) job.truncated = true;
    };
    child.stdout?.on("data", (chunk: string) => append("out", chunk));
    child.stderr?.on("data", (chunk: string) => append("err", chunk));
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (job.status === "running") job.status = "exited";
      job.exitCode = code;
      job.signal = signal;
    };
    child.on("error", (err) => {
      append("err", err.message);
      finish(null, null);
    });
    child.on("close", finish);
    if (opts.timeoutMs !== undefined) {
      const timer = setTimeout(() => {
        if (job.status === "running") {
          job.timedOut = true;
          killProcessTree(child);
        }
      }, opts.timeoutMs);
      timer.unref();
      child.once("close", () => clearTimeout(timer));
    }
    this.jobs.set(job.id, job);
    // Bound retained jobs by evicting oldest completed jobs first.
    if (this.jobs.size > 100) {
      for (const [id, candidate] of this.jobs) {
        if (this.jobs.size <= 100) break;
        if (candidate.status === "running") continue;
        this.jobs.delete(id);
      }
    }
    return { jobId: job.id };
  }

  poll(jobId: string, offset: number | JobPollOffset = 0): JobPollResult {
    const job = this.require(jobId);
    const outOff = typeof offset === "number" ? offset : offset.stdout ?? 0;
    const errOff = typeof offset === "number" ? offset : offset.stderr ?? 0;
    const stdout = job.stdout.slice(Math.max(0, outOff));
    const stderr = job.stderr.slice(Math.max(0, errOff));
    return {
      jobId: job.id,
      status: job.status,
      exitCode: job.exitCode,
      signal: job.signal,
      stdout,
      stderr,
      offsets: { stdout: job.stdout.length, stderr: job.stderr.length },
      timedOut: job.timedOut,
      truncated: job.truncated,
    };
  }

  kill(jobId: string): { jobId: string; killed: boolean; status: JobStatus } {
    const job = this.require(jobId);
    if (job.status !== "running") return { jobId, killed: false, status: job.status };
    job.status = "killed";
    killProcessTree(job.child);
    return { jobId, killed: true, status: job.status };
  }

  killAll(): void {
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        job.status = "killed";
        killProcessTree(job.child);
      }
    }
  }

  private require(jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown job: ${jobId}`);
    return job;
  }
}
