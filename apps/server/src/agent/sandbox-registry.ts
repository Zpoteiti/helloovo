import {
  REDIS_CHANNELS,
  REPLICA_ID,
  isRedisEnabled,
  publishJson,
  subscribeJson,
} from "../infra/redis.js";

export interface ActiveSandboxEntry {
  runId: string;
  userId: string;
  mountedWorkspaceIds: ReadonlySet<string>;
  evict: () => Promise<void>;
}

interface EvictSandboxMessage {
  scope: "workspace" | "user";
  workspaceId?: string;
  userId?: string;
  excludeUserIds?: string[];
  onlyUserIds?: string[];
  originReplicaId: string;
}

const activeSandboxes = new Map<string, ActiveSandboxEntry>();
let unsubscribeEvict: (() => void) | null = null;

async function evictLocalSandboxesForWorkspace(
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

async function evictLocalSandboxesForUser(userId: string): Promise<number> {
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

export function initSandboxRegistryCluster(): void {
  unsubscribeEvict?.();
  unsubscribeEvict = subscribeJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, (payload) => {
    const msg = payload as Partial<EvictSandboxMessage> | null;
    if (!msg || msg.originReplicaId === REPLICA_ID) return;
    if (msg.scope === "workspace" && typeof msg.workspaceId === "string" && msg.workspaceId) {
      void evictLocalSandboxesForWorkspace(msg.workspaceId, {
        excludeUserIds: Array.isArray(msg.excludeUserIds)
          ? new Set(msg.excludeUserIds)
          : undefined,
        onlyUserIds: Array.isArray(msg.onlyUserIds) ? new Set(msg.onlyUserIds) : undefined,
      });
    } else if (msg.scope === "user" && typeof msg.userId === "string" && msg.userId) {
      void evictLocalSandboxesForUser(msg.userId);
    }
  });
}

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
  const localCount = await evictLocalSandboxesForWorkspace(workspaceId, opts);
  if (isRedisEnabled()) {
    await publishJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, {
      scope: "workspace",
      workspaceId,
      excludeUserIds: opts.excludeUserIds ? [...opts.excludeUserIds] : undefined,
      onlyUserIds: opts.onlyUserIds ? [...opts.onlyUserIds] : undefined,
      originReplicaId: REPLICA_ID,
    } satisfies EvictSandboxMessage);
  }
  return localCount;
}

export async function evictSandboxesForUser(userId: string): Promise<number> {
  const localCount = await evictLocalSandboxesForUser(userId);
  if (isRedisEnabled()) {
    await publishJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, {
      scope: "user",
      userId,
      originReplicaId: REPLICA_ID,
    } satisfies EvictSandboxMessage);
  }
  return localCount;
}

export function activeSandboxCount(): number {
  return activeSandboxes.size;
}
