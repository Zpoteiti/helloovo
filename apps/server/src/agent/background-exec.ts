import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { CLOUD_TARGET, parseComputerTarget } from "@helloovo/shared";
import { db } from "../db/index.js";
import { backgroundTasks } from "../db/schema.js";
import {
  BACKGROUND_EXEC_TIMEOUT_MS, BG_EXEC_LOG_PREVIEW_BYTES, BG_EXEC_LOG_TAIL_BYTES,
  backgroundExecLogRelPath, backgroundExecWorkspaceLogPath, checkDueBackgroundTaskNotifications,
  clampNotifyAfterSeconds, extractUtf8Tail, registerBackgroundTask, reserveBackgroundTaskSlot,
  setBackgroundTaskNotifyTimer, trackTaskCompletion, unregisterBackgroundTask,
} from "./background-tasks.js";
import { saveToolArtifact } from "./computer-files.js";
import { unwrapMcpPayload } from "./execution-helpers.js";
import type { ManagedSandbox } from "./managed-sandbox.js";
import { createLiveOutputTail } from "./sandbox.js";
import { SANDBOX_DEFAULT_MOUNT_PATH } from "./sandbox-sync.js";
import { commandOutcome, settleTask, type CommandExit, type TaskOutcome } from "./task-completion.js";
import { formatKeepEndsPreview } from "./tool-output-persistence.js";
import type { ToolContext } from "./tools.js";

const REMOTE_EXEC_BUFFER_MAX_CHARS = 500_000;
type BackgroundExecHandler = NonNullable<ToolContext["runBackgroundExec"]>;
export type RunBackgroundExecInput = Parameters<BackgroundExecHandler>[0];
export type RunBackgroundExecResult = Awaited<ReturnType<BackgroundExecHandler>>;

type BackgroundContext = Pick<ToolContext, "userId" | "conversationId" | "runId" | "permissionMode" |
  "triggerSource" | "computer" | "workspacePrefix" | "storage" | "sandboxProvider" | "callDeviceBuiltin" | "isGroupChannel">;

/** Both an uninterrupted turn and its authenticated approval continuation own the same task lifecycle. */
export function createBackgroundExec(
  run: BackgroundContext, managedSandbox: Pick<ManagedSandbox, "holdLease" | "getSandbox" | "afterSandboxExec">,
  onBackgroundWakeup: (conversationId: string) => Promise<void>, parentSignal?: AbortSignal,
): BackgroundExecHandler {
  const { runId, storage, workspacePrefix, computer, sandboxProvider, isGroupChannel } = run;
  const taskOwner = { runId, conversationId: run.conversationId, onBackgroundWakeup };
  return async execInput => {
    const target = parseComputerTarget(execInput.targetDevice);
    if (!target) {
      return { ok: false, error: { code: "validation_error", message: "Background exec requires an explicit computer target." } };
    }
    const isCloud = target === CLOUD_TARGET;
    if (isCloud && !sandboxProvider.enabled) {
      return {
        ok: false,
        error: {
          code: "sandbox_disabled",
          message: "Cloud sandbox is not configured; pass ovo_target_device for a paired device.",
        },
      };
    }
    if (!isCloud && (!run.callDeviceBuiltin || isGroupChannel)) {
      return { ok: false, error: { code: "device_offline", message: "No authorized client computer." } };
    }
    const taskId = crypto.randomUUID();
    const notifyAfterSeconds = clampNotifyAfterSeconds(execInput.notifyAfterSeconds);
    const notifyAt =
      notifyAfterSeconds !== null
        ? new Date(Date.now() + notifyAfterSeconds * 1000)
        : null;
    const logRelPath = backgroundExecLogRelPath(taskId);
    const workspaceLogPath = backgroundExecWorkspaceLogPath(taskId);
    const commandSummary = execInput.command.trim().replace(/\s+/g, " ").slice(0, 200);
    const reserved = await reserveBackgroundTaskSlot({
      taskId,
      conversationId: run.conversationId,
      parentRunId: runId,
      userId: run.userId,
      kind: "exec",
      role: "Shell Exec",
      label: commandSummary || "exec",
      targetDevice: target,
      commandSummary,
      notifyAt,
      permissionMode: run.permissionMode,
      triggerSource: run.triggerSource,
    });
    if (!reserved.ok) {
      return {
        ok: false,
        error: { code: reserved.code, message: reserved.message },
      };
    }
    const taskAbort = execInput.adopted?.abort ?? new AbortController();
    // A cancellation may have run its child-task sweep while this reservation waited.
    if (parentSignal?.aborted) taskAbort.abort(parentSignal.reason);
    // Synchronously hold a sandbox lease before returning so parent run cleanup
    // never tears down or nulls syncSession while this cloud command runs.
    const releaseSandboxLease = isCloud ? managedSandbox.holdLease() : null;
    const timeoutMs = Math.min(BACKGROUND_EXEC_TIMEOUT_MS, execInput.timeoutSeconds * 1000);
    const liveOutput = createLiveOutputTail(REMOTE_EXEC_BUFFER_MAX_CHARS);
    registerBackgroundTask({
      taskId,
      conversationId: run.conversationId,
      parentRunId: runId,
      userId: run.userId,
      abort: taskAbort,
      getLogTail: () => {
        const joined = execInput.adopted?.getOutput?.() || liveOutput.joined();
        return joined ? extractUtf8Tail(joined, BG_EXEC_LOG_TAIL_BYTES) : "";
      },
    });
    if (notifyAfterSeconds !== null) {
      const timer = setTimeout(() => {
        void checkDueBackgroundTaskNotifications({ taskId }).catch((err) => { console.warn(`[tasks] notify check failed task=${taskId}`, err); return 0; });
      }, notifyAfterSeconds * 1000);
      timer.unref?.();
      setBackgroundTaskNotifyTimer(taskId, timer);
    }
    const finishExec = async (
      status: TaskOutcome["status"],
      summaryText: string,
      errorCode: string | null,
      errorMessage: string | null,
    ) => {
      unregisterBackgroundTask(taskId);
      let savedLogPath: string | null = null;
      if (summaryText.length > 0 && !isGroupChannel) {
        try {
          await saveToolArtifact({ storage, workspacePrefix, computer }, logRelPath, summaryText);
          savedLogPath = workspaceLogPath;
        } catch (err) {
          console.warn(`[tasks] failed to persist bg exec log task=${taskId}`, err);
          savedLogPath = null;
        }
      }
      let finalSummary = summaryText;
      if (Buffer.byteLength(summaryText, "utf8") > BG_EXEC_LOG_PREVIEW_BYTES) {
        finalSummary = savedLogPath
          ? formatKeepEndsPreview(summaryText, savedLogPath, {
              headBytes: 1024,
              tailBytes: 4000,
            })
          : extractUtf8Tail(summaryText, 6000);
      }
      const logTail = summaryText
        ? extractUtf8Tail(summaryText, BG_EXEC_LOG_TAIL_BYTES)
        : null;
      await settleTask(
        taskOwner,
        taskId,
        {
          status,
          errorCode,
          errorMessage,
          ...(status === "cancelled" ? {} : { resultSummary: finalSummary || null }),
          ...(status !== "cancelled" || savedLogPath ? { logPath: savedLogPath } : {}),
        },
        { kind: "exec", role: `exec (${target})`, logTail },
      );
    };
    const finishCommand = (exit: CommandExit, stdout: string, stderr: string) => {
      const { status, errorCode, errorMessage } = commandOutcome(exit);
      const combined = [
        typeof exit.exitCode === "number" ? `exit_code: ${exit.exitCode}` : errorMessage,
        stdout ? `stdout:\n${stdout}` : "",
        stderr ? `stderr:\n${stderr}` : "",
      ].filter(Boolean).join("\n\n");
      return finishExec(status, combined, errorCode, errorMessage);
    };

    const completion = (async () => {
      let activeRemoteJobId: string | null = null;
      const stopRemote = async () => {
        if (!activeRemoteJobId) return;
        const jobId = activeRemoteJobId;
        activeRemoteJobId = null;
        await run.callDeviceBuiltin!(target, "exec_kill", { jobId })
          .catch((err) => console.warn(`[tasks] remote stop failed task=${taskId}`, err));
      };
      try {
        taskAbort.signal.throwIfAborted();
        if (isCloud) {
          const sbx = await managedSandbox.getSandbox();
          await sbx.renew(Math.ceil(timeoutMs / 1000) + 120).catch((err) => console.warn(`[tasks] sandbox renew failed task=${taskId}`, err));
          taskAbort.signal.throwIfAborted();
          let onAbort: (() => void) | undefined;
          const abortPromise = new Promise<never>((_, reject) => {
            onAbort = () =>
              reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
            if (taskAbort.signal.aborted) {
              onAbort();
              return;
            }
            taskAbort.signal.addEventListener("abort", onAbort, { once: true });
          });
          const execCall = execInput.adopted
            ? execInput.adopted.promise
            : sbx.exec(execInput.command, {
                workingDirectory: execInput.cwd ?? SANDBOX_DEFAULT_MOUNT_PATH,
                timeoutSeconds: Math.ceil(timeoutMs / 1000),
                signal: taskAbort.signal,
                onStdout: liveOutput.appendStdout,
                onStderr: liveOutput.appendStderr,
              });
          let res;
          try {
            res = await Promise.race([execCall, abortPromise]);
          } finally {
            if (onAbort) taskAbort.signal.removeEventListener("abort", onAbort);
          }
          try {
            await managedSandbox.afterSandboxExec();
          } catch (error) {
            console.warn(`[tasks] post-exec sandbox sync failed task=${taskId}`, error);
            await finishExec("failed", [res.stdout, res.stderr].filter(Boolean).join("\n"), "sync_failed",
              "The command ran but some changes may not have been saved. Check the computer before retrying.");
            return;
          }
          await finishCommand(res, res.stdout, res.stderr);
          return;
        }
        const startedRaw = await run.callDeviceBuiltin!(
          target,
          "exec",
          {
            command: execInput.command,
            ...(execInput.cwd ? { cwd: execInput.cwd } : {}),
            background: true,
            timeoutMs,
          },
        );
        const started = unwrapMcpPayload(startedRaw);
        const jobId = typeof started.jobId === "string" ? started.jobId : null;
        if (!jobId) {
          await finishExec("failed", "", "missing_job_id", "Device did not return a background jobId");
          return;
        }
        activeRemoteJobId = jobId;
        await db
          .update(backgroundTasks)
          .set({ remoteJobId: jobId, updatedAt: new Date() })
          .where(eq(backgroundTasks.id, taskId))
          .catch((err) => console.warn(`[tasks] failed to record remoteJobId task=${taskId}`, err));
        let outOffset = 0;
        let errOffset = 0;
        const deadline = Date.now() + timeoutMs + 30_000;
        let delayMs = 1500;
        let consecutivePollErrors = 0;
        const MAX_CONSECUTIVE_POLL_ERRORS = 5;
        for (;;) {
          taskAbort.signal.throwIfAborted();
          if (Date.now() > deadline) {
            await stopRemote();
            await finishExec("failed", liveOutput.joined(), "timeout", "Background exec timed out");
            return;
          }
          await delay(delayMs, undefined, { signal: taskAbort.signal });
          delayMs = Math.min(5000, Math.round(delayMs * 1.4));
          let pollRaw: unknown;
          try {
            pollRaw = await run.callDeviceBuiltin!(
              target,
              "exec_poll",
              { jobId, offset: { stdout: outOffset, stderr: errOffset } },
            );
            consecutivePollErrors = 0;
          } catch (pollErr) {
            consecutivePollErrors += 1;
            if (consecutivePollErrors < MAX_CONSECUTIVE_POLL_ERRORS) {
              continue;
            }
            await stopRemote();
            const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
            await finishExec(
              "failed",
              liveOutput.joined().trim(),
              "poll_failed",
              `Failed polling remote exec after ${consecutivePollErrors} attempts: ${msg}`,
            );
            return;
          }
          taskAbort.signal.throwIfAborted();
          const poll = unwrapMcpPayload(pollRaw) as CommandExit & {
            stdout?: string;
            stderr?: string;
            offsets?: { stdout?: number; stderr?: number };
          };
          if (poll.stdout) liveOutput.appendStdout(poll.stdout);
          if (poll.stderr) liveOutput.appendStderr(poll.stderr);
          if (typeof poll.offsets?.stdout === "number") outOffset = poll.offsets.stdout;
          if (typeof poll.offsets?.stderr === "number") errOffset = poll.offsets.stderr;
          if (poll.status === "exited" || poll.status === "killed") {
            activeRemoteJobId = null;
            await finishCommand(poll, liveOutput.stdout, liveOutput.stderr);
            return;
          }
        }
      } catch (error) {
        await stopRemote();
        if (taskAbort.signal.aborted) {
          await finishExec("cancelled", "", "cancelled", "Background exec was cancelled");
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        await finishExec("failed", "", "exec_error", msg);
      } finally {
        if (releaseSandboxLease) {
          await releaseSandboxLease().catch((err) => {
            console.warn(`[tasks] sandbox lease release failed task=${taskId}`, err);
          });
        }
      }
    })().catch((err) => console.warn(`[tasks] background exec failed task=${taskId}`, err));

    trackTaskCompletion(completion);
    return {
      ok: true,
      taskId,
      status: "running" as const,
      ...(!isGroupChannel && { logPath: workspaceLogPath }),
      ...(notifyAt ? { notifyAt: notifyAt.toISOString() } : {}),
      note: "The task is running. Continue other work until the automatic notification." +
        (notifyAt ? " Progress check in " + notifyAfterSeconds + " seconds." : "") +
        (!isGroupChannel ? " Log destination is " + workspaceLogPath + "." : ""),
    };
  };
}
