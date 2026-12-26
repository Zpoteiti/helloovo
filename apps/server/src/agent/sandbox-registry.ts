export interface ActiveSandboxEntry {
  runId: string;
  userId: string;
  mountedWorkspaceIds: ReadonlySet<string>;
  evict: () => Promise<void>;
}

const activeSandboxes = new Map<string, ActiveSandboxEntry>();

export function registerActiveSandbox(entry: ActiveSandboxEntry): void {
  activeSandboxes.set(entry.runId, entry);
}

export function unregisterActiveSandbox(runId: string): void {
  activeSandboxes.delete(runId);
}

export async function evictSandboxesForWorkspace(
  workspaceId: string,
  opts: { excludeUserIds?: ReadonlySet<string>; onlyUserIds?: ReadonlySet<string> } = {},
): Promise<number> {
  const targets: ActiveSandboxEntry[] = [];
  for (const entry of activeSandboxes.values()) {
    if (!entry.mountedWorkspaceIds.has(workspaceId)) continue;
    if (opts.excludeUserIds?.has(entry.userId)) continue;
    if (opts.onlyUserIds && !opts.onlyUserIds.has(entry.userId)) continue;
    targets.push(entry);
  }
  await Promise.all(
    targets.map(async (entry) => {
      activeSandboxes.delete(entry.runId);
      await entry.evict().catch(() => undefined);
    }),
  );
  return targets.length;
}

export async function evictSandboxesForUser(userId: string): Promise<number> {
  const targets: ActiveSandboxEntry[] = [];
  for (const entry of activeSandboxes.values()) {
    if (entry.userId === userId) targets.push(entry);
  }
  await Promise.all(
    targets.map(async (entry) => {
      activeSandboxes.delete(entry.runId);
      await entry.evict().catch(() => undefined);
    }),
  );
  return targets.length;
}

export function activeSandboxCount(): number {
  return activeSandboxes.size;
}
