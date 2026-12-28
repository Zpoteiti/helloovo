import { REDIS_CHANNELS, subscribeJson } from "../infra/redis.js";

export interface ActiveRunHandle {
  abort: AbortController;
  leaseTimer: NodeJS.Timeout;
  killSandbox?: () => Promise<void>;
}

const activeRunHandles = new Map<string, ActiveRunHandle>();
let unsubscribeCancelRun: (() => void) | null = null;

export function initActiveRunsCluster(): void {
  unsubscribeCancelRun?.();
  unsubscribeCancelRun = subscribeJson(REDIS_CHANNELS.CTRL_CANCEL_RUN, (payload) => {
    const runId = (payload as { runId?: unknown } | null)?.runId;
    if (typeof runId !== "string" || !runId) return;
    activeRunHandles.get(runId)?.abort.abort(new Error("cancelled"));
  });
}

export function registerActiveRun(runId: string, handle: ActiveRunHandle): void {
  activeRunHandles.set(runId, handle);
}

export function unregisterActiveRun(runId: string): void {
  const handle = activeRunHandles.get(runId);
  if (handle) clearInterval(handle.leaseTimer);
  activeRunHandles.delete(runId);
}

export function getActiveRunHandle(runId: string): ActiveRunHandle | undefined {
  return activeRunHandles.get(runId);
}

export function hasActiveRunHandle(runId: string): boolean {
  return activeRunHandles.has(runId);
}

export function listActiveRunHandles(): Array<[string, ActiveRunHandle]> {
  return [...activeRunHandles.entries()];
}
