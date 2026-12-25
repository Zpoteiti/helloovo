export interface ActiveRunHandle {
  abort: AbortController;
  leaseTimer: NodeJS.Timeout;
  killSandbox?: () => Promise<void>;
}

const activeRunHandles = new Map<string, ActiveRunHandle>();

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

export function activeRunCount(): number {
  return activeRunHandles.size;
}
