import { CLOUD_HOME } from "@helloovo/shared";
import { config } from "../config.js";
import { AccessDeniedError, listAccessibleWorkspacesForUser } from "../security/access.js";
import { invalidateSkillsIndex, shouldInvalidateSkillsForPath } from "../skills/registry.js";
import type { WorkspaceStorage } from "../storage/index.js";
import type { SandboxInstance, SandboxProvider } from "./sandbox.js";
import {
  acquireWarmSandboxLock,
  assertWarmSandboxLease,
  evictOneLruWarmSandboxOnNodes,
  getWarmSandboxForConversation,
  isSandboxNotFoundError,
  isRetiredBinding,
  parkWarmSandbox,
  markAwake,
  registerActiveSandbox,
  registerWarmSandbox,
  releaseWarmSandboxLock,
  removeWarmSandbox,
  setSandboxLeaseKeepAlive,
  teardownIdleRecord,
  unregisterActiveSandbox,
  type WarmSandboxRecord,
} from "./sandbox-registry.js";
import {
  SandboxSyncSession,
  resolveSandboxMountPlans,
} from "./sandbox-sync.js";
import { getRedisClient, withRedisLock } from "../infra/redis.js";
import { checkMountAccess, computerKey, mountSignature, type ComputerScope } from "./computer-scope.js";
import { privateHome } from "./computer-home.js";
import { computeUsage, leaseTimeout, requireComputeTime, timedComputer } from "./compute-usage.js";
import { HOME_ENV } from "./home-script.js";

export { isSandboxNotFoundError };

/** Personal environment only. Workspace files are hydrated and committed separately. */
export interface ComputerLifecycle {
  current?(instance: SandboxInstance, scope: ComputerScope): Promise<boolean>;
  restore?(instance: SandboxInstance, scope: ComputerScope): Promise<void>;
  checkpoint?(instance: SandboxInstance, scope: ComputerScope, verify?: () => Promise<void>): Promise<void>;
}

export interface ManagedSandbox {
  getSandbox: () => Promise<SandboxInstance>;
  getWarmSandbox: () => SandboxInstance | null;
  invalidateSandbox: () => Promise<void>;
  onCloudFileWrite: (relPath: string, data: string | Buffer, storagePrefix?: string) => Promise<void>;
  afterSandboxExec: () => Promise<void>;
  refreshFromRemote: () => Promise<void>;
  holdLease: () => () => Promise<void>;
  cleanup: () => Promise<void>;
  forceKill: () => Promise<void>;
}

function sameSortedIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface SharedSandboxController {
  bindingKey?: string;
  ready: boolean;
  userId: string;
  warmEligible: boolean;
  warmForThisRun: boolean;
  useGlobalCap: boolean;
  warmTtlSeconds: number;
  maxActive: number;
  targetTimeoutSeconds: number;
  sandbox: SandboxInstance | null;
  /** Set only after acquiring the shared lease for this instance. */
  warmRecord: WarmSandboxRecord | null;
  mountedWorkspaceIds: string[];
  sandboxEvicted: boolean;
  syncSession: SandboxSyncSession | null;
  sandboxPromise: Promise<SandboxInstance> | null;
  pushMutex: Promise<void>;
  activeLeases: number;
  holderRunIds: Set<string>;
  lastRenewedAt: number;
  teardownPromise: Promise<void> | null;
  lockToken: string;
}

const sharedControllers = new Map<string, SharedSandboxController>();
const SANDBOX_KEEPALIVE_RENEW_INTERVAL_MS = 5 * 60 * 1000;

/** One local controller per authorized computer. Redis coordinates its leases across replicas. */
export function createManagedSandbox(input: {
  computer?: ComputerScope;
  lifecycle?: ComputerLifecycle;
  userId: string;
  conversationId?: string;
  warm?: boolean;
  workspaceId: string;
  workspacePrefix: string;
  storage: WorkspaceStorage;
  sandboxProvider: SandboxProvider;
  registerRunId?: string;
  logPrefix?: string;
}): ManagedSandbox {
  const scope = input.computer && structuredClone(input.computer);
  const lifecycle = scope?.audience === "personal" ? input.lifecycle ?? (config.openSandbox && privateHome(input.storage))
    : scope?.audience === "automation" && config.openSandbox ? privateHome(input.storage) : undefined;
  if (scope && (scope.userId !== input.userId || scope.workspaceId !== input.workspaceId ||
      scope.workspacePrefix !== input.workspacePrefix)) throw new Error("Invalid computer scope");
  const bindingKey = scope ? computerKey(scope) : input.conversationId;
  const logPrefix = input.logPrefix ?? "[sandbox-sync]";
  const warmTtlSeconds = input.sandboxProvider.warmTtlSeconds ?? 0;
  const maxActive = input.sandboxProvider.maxActive ?? 0;
  const supportsConnect = typeof input.sandboxProvider.connect === "function";
  const warmEligible = Boolean(
    input.warm && bindingKey && warmTtlSeconds > 0 && supportsConnect,
  );
  // Cold instances occupy the same node slots as reusable ones.
  const useGlobalCap = maxActive > 0 && supportsConnect;
  const targetTimeoutSeconds = Math.max(
    config.openSandbox?.timeoutSeconds ?? 600,
    warmTtlSeconds + (warmEligible ? 180 : 0),
  );
  const holderId = input.registerRunId ?? crypto.randomUUID();
  const parkTimeoutSeconds = warmTtlSeconds > 0 ? warmTtlSeconds + 180 : targetTimeoutSeconds;

  const existingShared =
    warmEligible && bindingKey
      ? sharedControllers.get(bindingKey)
      : undefined;
  const canReuseShared =
    existingShared &&
    !existingShared.sandboxEvicted &&
    !existingShared.teardownPromise &&
    existingShared.userId === input.userId;

  const ctrl: SharedSandboxController = canReuseShared
    ? existingShared
    : {
        bindingKey, ready: false,
        userId: input.userId,
        warmEligible,
        warmForThisRun: warmEligible,
        useGlobalCap,
        warmTtlSeconds,
        maxActive,
        targetTimeoutSeconds,
        sandbox: null,
        warmRecord: null,
        mountedWorkspaceIds: [],
        sandboxEvicted: false,
        syncSession: null,
        sandboxPromise: null,
        pushMutex: Promise.resolve(),
        activeLeases: 0,
        holderRunIds: new Set(),
        lastRenewedAt: 0,
        teardownPromise: null,
        // The first run can finish (or be reaped) while the controller serves siblings.
        lockToken: scope ? "controller:" + crypto.randomUUID() : holderId,
      };

  const isShared = warmEligible && Boolean(bindingKey);
  if (isShared && bindingKey && !canReuseShared) {
    sharedControllers.set(bindingKey, ctrl);
  }
  ctrl.activeLeases += 1;
  ctrl.holderRunIds.add(holderId);

  // Optional per-holder fallback ephemeral sandbox when mounted workspaces change
  // while another lease still actively holds the shared conversation container.
  let fallbackManaged: ManagedSandbox | null = null;
  let holderReleased = false;
  let cleanupPromise: Promise<void> | null = null;

  const removeFromSharedMap = () => {
    if (
      isShared &&
      bindingKey &&
      sharedControllers.get(bindingKey) === ctrl
    ) {
      sharedControllers.delete(bindingKey);
    }
  };

  const assertAccess = async (record = ctrl.warmRecord) => {
    if (!scope) return;
    if (ctrl.sandboxEvicted) throw new AccessDeniedError("This computer has been retired.");
    await checkMountAccess(scope);
    if (record) await assertWarmSandboxLease(record.sandboxId, ctrl.lockToken);
    if (ctrl.sandboxEvicted) throw new AccessDeniedError("This computer has been retired.");
  };

  const invalidateSkillsIfNeeded = async (skillsChanged: boolean, prefix?: string) => {
    if (!skillsChanged) return;
    const targetPrefix = prefix ?? input.workspacePrefix;
    await invalidateSkillsIndex(input.userId, input.storage, targetPrefix);
  };

  const killById = async (sandboxId: string, nodeId?: string) => {
    if (input.sandboxProvider.control) return input.sandboxProvider.control("kill", sandboxId, nodeId);
    if (!input.sandboxProvider.connect) return;
    const handle = await input.sandboxProvider.connect(sandboxId, nodeId);
    try {
      await handle.kill();
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  const runSerializedPush = async (
    session: SandboxSyncSession, warnLabel: string, instance = ctrl.sandbox, record = ctrl.warmRecord,
  ) => {
    const task = ctrl.pushMutex
      .catch(() => undefined)
      .then(async () => {
        await assertAccess(record);
        if (ctrl.sandboxEvicted) return;
        const pushed = await session.pushAll();
        const defaultPlan = session.plans.find((p) => p.isDefault);
        await invalidateSkillsIfNeeded(
          Boolean(pushed.skillsChanged),
          defaultPlan?.storagePrefix,
        );
        if (pushed.warnings.length > 0) {
          console.warn(`${logPrefix} ${warnLabel} warnings`, pushed.warnings);
        }
        if (instance && scope && lifecycle?.checkpoint) {
          await assertAccess(record);
          await lifecycle.checkpoint(instance, scope, () => assertAccess(record));
        }
        if (scope && pushed.incomplete) {
          throw Object.assign(new Error("Some files could not be saved. Check the computer before retrying."), {
            code: "sync_failed", warnings: pushed.warnings, conflictCopies: pushed.conflictCopies,
          });
        }
      });
    ctrl.pushMutex = task;
    await task;
  };

  const discardWarmRecord = async (record: WarmSandboxRecord) => {
    setSandboxLeaseKeepAlive(record.sandboxId, null, ctrl.lockToken);
    await removeWarmSandbox(record.sandboxId, record.conversationId);
    await releaseWarmSandboxLock(record.sandboxId, ctrl.lockToken);
  };

  const stopInstance = async (
    instance: SandboxInstance | null, record: WarmSandboxRecord | null, revoke = false,
  ) => {
    if (scope && record && !record.ephemeral && !revoke) {
      // A failed local handle, cancellation or failed renew is not a revocation.
      // Retire the physical computer only if the distributed idle guard still wins.
      await releaseWarmSandboxLock(record.sandboxId, ctrl.lockToken);
      try {
        await teardownIdleRecord(record, crypto.randomUUID(),
          instance ? () => instance.kill() : killById, "mount-change");
      } finally {
        await instance?.close().catch((err) => console.warn(`${logPrefix} close failed`, err));
      }
      return;
    }
    // Detach reconnectable instances first. Ephemeral records have no lookup
    // key, so keep their capacity lease until the node finishes stopping them.
    if (record && !record.ephemeral) await discardWarmRecord(record);
    if (instance) {
      try {
        await instance.kill();
      } catch (err) {
        console.warn(`${logPrefix} sandbox kill failed sandbox=${instance.id}`, err);
        if (record?.ephemeral) {
          setSandboxLeaseKeepAlive(record.sandboxId, null, ctrl.lockToken);
          await releaseWarmSandboxLock(record.sandboxId, ctrl.lockToken);
          return; // Let the idle sweeper retry this node.
        }
      } finally {
        await instance.close().catch((err) => {
          console.warn(`${logPrefix} sandbox close failed sandbox=${instance.id}`, err);
        });
      }
    }
    if (record?.ephemeral) await discardWarmRecord(record);
  };

  const forceKill = async (revoke = false) => {
    ctrl.sandboxEvicted = true;
    ctrl.ready = false;
    removeFromSharedMap();
    const currentWarm = ctrl.warmRecord;
    const currentSandbox = ctrl.sandbox;
    ctrl.warmRecord = null;
    ctrl.sandbox = null;
    ctrl.syncSession = null;
    ctrl.sandboxPromise = null;
    for (const rid of ctrl.holderRunIds) {
      unregisterActiveSandbox(rid);
    }
    ctrl.holderRunIds.clear();
    if (scope) unregisterActiveSandbox(ctrl.lockToken);
    await stopInstance(currentSandbox, currentWarm, revoke);
  };

  const registerLocalEviction = (mountedWorkspaceIds: ReadonlySet<string>) => {
    registerActiveSandbox({
      // A background hold can outlive the user turn that acquired it.
      runId: scope ? ctrl.lockToken : holderId,
      userId: input.userId,
      mountedWorkspaceIds,
      evict: () => forceKill(true),
    });
  };

  const teardownIfIdle = async () => {
    if (ctrl.teardownPromise) return ctrl.teardownPromise;
    ctrl.teardownPromise = (async () => {
      removeFromSharedMap();
      if (scope && !ctrl.ready && ctrl.sandboxPromise) {
        await ctrl.sandboxPromise.catch((err) => console.info(`${logPrefix} cancelled during startup`, err));
      }
      const currentSync = ctrl.syncSession;
      const currentSandbox = ctrl.sandbox;
      const currentWarm = ctrl.warmRecord;
      const initialized = ctrl.ready;
      const allowance = currentWarm && scope ? await computeUsage(scope.userId, currentWarm.sandboxId)
        .catch(error => { console.warn("[computer] final usage sample unavailable", error); return undefined; }) : undefined;
      ctrl.syncSession = null;
      ctrl.sandbox = null;
      ctrl.warmRecord = null;
      ctrl.sandboxPromise = null;

      ctrl.ready = false;
      if (initialized && currentSync && !ctrl.sandboxEvicted) {
        try {
          await runSerializedPush(currentSync, "final push", currentSandbox, currentWarm);
        } catch (err) {
          console.warn(`${logPrefix} final push failed`, err);
        }
      }
      if (!currentSandbox) {
        if (currentWarm) await stopInstance(null, currentWarm);
        return;
      }
      if (initialized && ctrl.warmForThisRun && currentWarm && !ctrl.sandboxEvicted && ctrl.warmTtlSeconds > 0) {
        setSandboxLeaseKeepAlive(currentWarm.sandboxId, null, ctrl.lockToken);
        try {
          await assertAccess(currentWarm);
          await currentSandbox.renew(leaseTimeout(parkTimeoutSeconds, allowance?.remainingMs));
          await parkWarmSandbox(currentWarm, ctrl.lockToken, ctrl.warmTtlSeconds);
          await currentSandbox.close().catch(() => undefined);
          return;
        } catch (err) {
          console.warn(
            `${logPrefix} warm sandbox park failed sandbox=${currentWarm.sandboxId}; tearing down`,
            err,
          );
        }
      }
      await stopInstance(currentSandbox, currentWarm);
    })().finally(() => { if (scope) unregisterActiveSandbox(ctrl.lockToken); });
    return ctrl.teardownPromise;
  };

  const releaseOneLease = async (opts?: { runIdToUnregister?: string; flushIfShared?: boolean }) => {
    if (opts?.runIdToUnregister) {
      if (!scope) unregisterActiveSandbox(opts.runIdToUnregister);
      ctrl.holderRunIds.delete(opts.runIdToUnregister);
    }
    ctrl.activeLeases = Math.max(0, ctrl.activeLeases - 1);
    if (ctrl.activeLeases > 0) {
      if (opts?.flushIfShared && ctrl.syncSession && !ctrl.sandboxEvicted) {
        try {
          await runSerializedPush(ctrl.syncSession, "incremental push");
        } catch (err) {
          console.warn(`${logPrefix} incremental push failed`, err);
        }
      }
      return;
    }
    await teardownIfIdle();
  };

  return {
    // Also honor mounted-workspace mismatch when a concurrent holder's getSandbox()
    // runs in parallel with the first holder before ctrl.sandbox is populated.
    getSandbox: async () => {
      if (fallbackManaged) return fallbackManaged.getSandbox();
      if (scope) {
        await requireComputeTime(scope.userId, ctrl.warmRecord?.sandboxId);
        if (ctrl.teardownPromise) throw new Error("This computer lease has ended");
        if (input.computer && mountSignature(input.computer.plans) !== mountSignature(scope.plans)) {
          // A self-management operation changed the caller's file view. Never
          // widen an existing controller or give a new task stale mounts.
          fallbackManaged = createManagedSandbox(input);
          return fallbackManaged.getSandbox();
        }
        await assertAccess();
        if (ctrl.teardownPromise) throw new Error("This computer lease has ended");
      }
      if (ctrl.sandbox && ctrl.ready) {
        const handle = ctrl.sandbox;
        if (scope) {
          const refreshed = await ctrl.syncSession?.refreshFromRemote();
          if (refreshed?.incomplete) throw Object.assign(new Error("Cloud file refresh incomplete."), { code: "sync_failed" });
          await assertAccess();
          await requireComputeTime(scope.userId, handle.id);
          if (!ctrl.ready || ctrl.sandbox !== handle) throw new Error("This computer lease has ended");
        }
        if (!scope && isShared && canReuseShared) {
          const accessibleNow = await listAccessibleWorkspacesForUser(input.userId);
          const nowIds = [...new Set(accessibleNow.map((ws) => ws.id))].sort();
          if (
            ctrl.mountedWorkspaceIds.length > 0 &&
            !sameSortedIds(ctrl.mountedWorkspaceIds, nowIds)
          ) {
            console.info(
              `${logPrefix} mounted workspaces changed while shared sandbox busy; running ephemerally`,
            );
            fallbackManaged = createManagedSandbox({
              ...input,
              warm: false,
            });
            return fallbackManaged.getSandbox();
          }
        }
        if (ctrl.warmRecord) registerLocalEviction(new Set(ctrl.warmRecord.mountedWorkspaceIds));
        return scope ? timedComputer(handle, scope.userId) : handle;
      }
      if (!ctrl.sandboxPromise) {
        const start = async () => {
          const sandboxPlans = scope?.plans ?? resolveSandboxMountPlans(await listAccessibleWorkspacesForUser(input.userId));
          const mountedIds = [...new Set(sandboxPlans.map((p) => p.workspaceId))].sort();
          await assertAccess();
          if (scope && ctrl.teardownPromise) throw new Error("This computer lease has ended");
          // Waiting for a cross-replica boot lock may outlast the remaining allowance.
          if (scope) {
            await requireComputeTime(scope.userId);
            registerLocalEviction(new Set(mountedIds));
          }
          let instance: SandboxInstance | null = null;
          let reconnectedWarm = false;

          if (ctrl.warmEligible && ctrl.bindingKey) {
            const existing = await getWarmSandboxForConversation(ctrl.bindingKey);
            if (existing) {
              const matches =
                existing.userId === input.userId &&
                sameSortedIds(existing.mountedWorkspaceIds, mountedIds);
              if (!matches) {
                ctrl.warmForThisRun = await teardownIdleRecord(existing, ctrl.lockToken, killById, "mount-change");
                if (scope && !ctrl.warmForThisRun) throw new Error("Computer mounts changed. Please retry.");
              } else {
                const locked = await acquireWarmSandboxLock(existing.sandboxId, ctrl.lockToken, scope ? existing : undefined);
                if (!locked && scope) throw new Error("Computer is being retired. Please retry shortly.");
                if (!locked) {
                  console.info(
                    `${logPrefix} warm sandbox ${existing.sandboxId} busy (teardown in progress); running ephemerally`,
                  );
                  ctrl.warmForThisRun = false;
                } else {
                  let active = existing;
                  try {
                    if (scope && input.sandboxProvider.control) {
                      // A sweep may have frozen the instance between lookup and lease acquisition.
                      const held = await getWarmSandboxForConversation(ctrl.bindingKey);
                      if (held?.sandboxId !== existing.sandboxId) throw new Error("Computer binding changed");
                      active = held;
                      if (held.sleep) {
                        await assertAccess(held);
                        await requireComputeTime(scope.userId);
                        // Sleep is only published after a successful checkpoint. If Redis
                        // lost the baseline, cold restore is safer than diffing a stale disk.
                        if (!await getRedisClient().exists(`ovo:sandbox:baseline:${held.sandboxId}`)) {
                          throw Object.assign(new Error("Sleeping computer baseline expired"), { code: "baseline_expired" });
                        }
                        await input.sandboxProvider.control("resume", held.sandboxId, held.nodeId);
                        active = await markAwake(held, ctrl.lockToken);
                      }
                    }
                    const remaining = scope ? await requireComputeTime(scope.userId, active.sandboxId) : undefined;
                    const reconnected = await input.sandboxProvider.connect!(
                      existing.sandboxId,
                      existing.nodeId,
                    );
                    try {
                      if (scope && lifecycle?.current && !await lifecycle.current(reconnected, scope)) {
                        throw Object.assign(new Error("Newer environment published"), { code: "home_conflict" });
                      }
                      await reconnected.renew(leaseTimeout(ctrl.targetTimeoutSeconds, remaining));
                      instance = reconnected;
                      ctrl.warmRecord = active;
                      reconnectedWarm = true;
                    } catch (renewErr) {
                      if (!scope) await reconnected.kill().catch(() => undefined);
                      await reconnected.close().catch(() => undefined);
                      throw renewErr;
                    }
                  } catch (err) {
                    console.warn(`${logPrefix} could not reconnect to computer ${existing.sandboxId}`,
                      isRetiredBinding(err) ? "retired binding" : err);
                    if (scope) {
                      await releaseWarmSandboxLock(existing.sandboxId, ctrl.lockToken);
                      const stale = err instanceof Error && "code" in err &&
                        (err.code === "home_conflict" || err.code === "baseline_expired");
                      if (!(stale || isRetiredBinding(err)) ||
                          !await teardownIdleRecord(active, crypto.randomUUID(), stale ? killById : async () => {}, "mount-change")) throw err;
                    } else await discardWarmRecord(existing);
                    instance = null;
                  }
                }
              }
            }
          }

          if (!instance) {
            let releaseReservation: (() => Promise<void>) | null = null;
            let reservationToken: string | undefined;
            try {
              const remaining = scope ? await requireComputeTime(scope.userId) : undefined;
              instance = await input.sandboxProvider.create({
                workspaceId: input.workspaceId,
                env: { ...HOME_ENV },
                ...(ctrl.warmForThisRun || remaining !== undefined
                  ? { timeoutSeconds: leaseTimeout(ctrl.targetTimeoutSeconds, remaining) } : {}),
                skipLocalLimit: ctrl.useGlobalCap,
                ...(ctrl.useGlobalCap
                  ? {
                      onReserved: (release, token) => {
                        releaseReservation = release;
                        reservationToken = token;
                      },
                      evictIdleOnNodes: (nodeIds) =>
                        evictOneLruWarmSandboxOnNodes({
                          nodeIds,
                          warmTtlSeconds: ctrl.warmTtlSeconds,
                          killById,
                        }),
                    }
                  : {}),
              });
              if (scope) {
                try {
                  await assertAccess();
                  if (ctrl.teardownPromise) throw new Error("This computer lease has ended");
                } catch (err) {
                  await stopInstance(instance, null);
                  throw err;
                }
              }
              if (ctrl.useGlobalCap || (ctrl.warmForThisRun && ctrl.bindingKey)) {
                const now = Date.now();
                const isEphemeral = !(ctrl.warmForThisRun && ctrl.bindingKey);
                const rec: WarmSandboxRecord = {
                  sandboxId: instance.id,
                  ...(instance.nodeId ? { nodeId: instance.nodeId } : {}),
                  conversationId: isEphemeral ? "" : ctrl.bindingKey!,
                  userId: input.userId,
                  mountedWorkspaceIds: mountedIds,
                  createdAt: now,
                  lastUsedAt: now,
                  ...(scope?.audience === "personal" ? { permissionMode: scope.permissionMode } : {}),
                  ...(isEphemeral ? { ephemeral: true } : {}),
                };
                if (await registerWarmSandbox(rec, ctrl.lockToken, ctrl.warmTtlSeconds, reservationToken)) {
                  ctrl.warmRecord = rec;
                  releaseReservation = null;
                } else if (releaseReservation || scope) {
                  // Do not let a running instance escape the pool's shared cap.
                  await stopInstance(instance, null);
                  throw new Error("OpenSandbox could not register the node capacity lease");
                } else {
                  ctrl.warmForThisRun = false;
                  removeFromSharedMap();
                }
              }
            } finally {
              if (releaseReservation) {
                await (releaseReservation as () => Promise<void>)();
              }
            }
          }

          if (ctrl.sandboxEvicted || (scope && ctrl.teardownPromise)) {
            const currentWarm = ctrl.warmRecord;
            ctrl.warmRecord = null;
            await stopInstance(instance, currentWarm);
            throw new Error("Sandbox was evicted before initialization completed");
          }

          ctrl.sandbox = instance;
          ctrl.mountedWorkspaceIds = mountedIds;
          ctrl.lastRenewedAt = Date.now();
          if (ctrl.warmRecord) {
            const sbxRef = instance;
            const sbxId = ctrl.warmRecord.sandboxId;
            setSandboxLeaseKeepAlive(sbxId, async () => {
              if (ctrl.sandboxEvicted || ctrl.activeLeases <= 0) return;
              if (Date.now() - ctrl.lastRenewedAt < SANDBOX_KEEPALIVE_RENEW_INTERVAL_MS) return;
              const allowance = await computeUsage(ctrl.userId, sbxId);
              if (allowance && (!allowance.active || !allowance.remainingMs)) return;
              ctrl.lastRenewedAt = Date.now();
              await sbxRef.renew(leaseTimeout(ctrl.targetTimeoutSeconds, allowance?.remainingMs)).catch((err) => {
                console.warn(`${logPrefix} keep-alive renew failed sandbox=${sbxId}`, err);
              });
            }, ctrl.lockToken);
          }
          registerLocalEviction(new Set(mountedIds));
          const sessionRecord = ctrl.warmRecord;
          const session = new SandboxSyncSession(instance, input.storage, sandboxPlans, {
            warmTtlSeconds: ctrl.warmTtlSeconds,
            shareBaseline: Boolean(scope && ctrl.warmForThisRun),
            ...(scope && { userId: scope.userId, assertAccess: () => assertAccess(sessionRecord) }),
          });
          ctrl.syncSession = session;
          try {
            await assertAccess(sessionRecord);
            if (!reconnectedWarm && scope) await lifecycle?.restore?.(instance, scope);
            if (scope?.audience === "group") {
              const mkdir = await instance.exec(`mkdir -p ${CLOUD_HOME}`, { workingDirectory: "/" });
              if (mkdir.exitCode !== 0) throw new Error("Cannot initialize isolated group directory");
            }
            const syncRes = await session.initialize(reconnectedWarm);
            if (syncRes.warnings.length > 0) {
              console.warn(`${logPrefix} pull warnings`, syncRes.warnings);
            }
          } catch (err) {
            if (ctrl.warmRecord && reconnectedWarm && !(err instanceof AccessDeniedError)) {
              await releaseWarmSandboxLock(ctrl.warmRecord.sandboxId, ctrl.lockToken);
              await instance.close().catch((error) => console.warn("Sandbox close failed", error));
              ctrl.sandbox = null;
              ctrl.warmRecord = null;
              ctrl.syncSession = null;
            } else await forceKill(err instanceof AccessDeniedError);
            throw err;
          }
          if (ctrl.sandboxEvicted || (scope && ctrl.teardownPromise)) throw new Error("Computer access revoked during initialization");
          ctrl.ready = true;
          return instance;
        };
        const boot = scope && ctrl.warmEligible
          ? withRedisLock(`ovo:sandbox:boot:${bindingKey}`, start, { ttlSeconds: 90, renew: true, waitMs: 360_000 })
          : start();
        ctrl.sandboxPromise = boot.catch((error) => {
          ctrl.sandboxPromise = null;
          throw error;
        });
      }
      const inst = await ctrl.sandboxPromise;
      if (!scope && isShared && canReuseShared && ctrl.mountedWorkspaceIds.length > 0) {
        const accessibleNow = await listAccessibleWorkspacesForUser(input.userId);
        const nowIds = [...new Set(accessibleNow.map((ws) => ws.id))].sort();
        if (!sameSortedIds(ctrl.mountedWorkspaceIds, nowIds)) {
          console.info(
            `${logPrefix} mounted workspaces changed during shared sandbox init; running ephemerally`,
          );
          fallbackManaged = createManagedSandbox({
            ...input,
            warm: false,
          });
          return fallbackManaged.getSandbox();
        }
      }
      await assertAccess();
      if (scope && (ctrl.teardownPromise || !ctrl.ready || ctrl.sandbox !== inst)) {
        throw new Error("This computer lease has ended");
      }
      if (ctrl.warmRecord) registerLocalEviction(new Set(ctrl.warmRecord.mountedWorkspaceIds));
      if (scope) await requireComputeTime(scope.userId, inst.id);
      return scope ? timedComputer(inst, scope.userId) : inst;
    },

    getWarmSandbox: () =>
      fallbackManaged
        ? fallbackManaged.getWarmSandbox()
        : ctrl.sandboxEvicted || !ctrl.ready
          ? null
          : ctrl.sandbox && scope ? timedComputer(ctrl.sandbox, scope.userId) : ctrl.sandbox,

    invalidateSandbox: async () => {
      if (fallbackManaged) {
        await fallbackManaged.invalidateSandbox();
        return;
      }
      // Do not tear down syncSession/warm record while a sibling lease (e.g. bg exec)
      // still holds this shared container; only evict/invalidate if we're the sole holder.
      if (ctrl.activeLeases > 1) {
        console.warn(
          `${logPrefix} skipping invalidateSandbox while ${ctrl.activeLeases} shared leases are active`,
        );
        return;
      }
      ctrl.ready = false;
      const currentWarm = ctrl.warmRecord;
      const currentSandbox = ctrl.sandbox;
      ctrl.warmRecord = null;
      ctrl.sandbox = null;
      ctrl.mountedWorkspaceIds = [];
      ctrl.syncSession = null;
      ctrl.sandboxPromise = null;
      if (scope) {
        unregisterActiveSandbox(ctrl.lockToken);
        await stopInstance(currentSandbox, currentWarm);
      } else if (currentWarm) await discardWarmRecord(currentWarm);
      if (!scope && currentSandbox) {
        await currentSandbox.close().catch(() => undefined);
      }
    },

    onCloudFileWrite: async (relPath, data, storagePrefix) => {
      if (fallbackManaged) {
        await fallbackManaged.onCloudFileWrite(relPath, data, storagePrefix);
        return;
      }
      const session = ctrl.syncSession;
      if (!session || !ctrl.ready) return;
      await assertAccess();
      if (!ctrl.ready || ctrl.syncSession !== session) return;
      const targetPrefix = storagePrefix ?? input.workspacePrefix;
      await session.mirrorWrite(targetPrefix, relPath, data);
      if (targetPrefix === input.workspacePrefix && shouldInvalidateSkillsForPath(relPath)) {
        await invalidateSkillsIndex(input.userId, input.storage, input.workspacePrefix);
      }
    },

    afterSandboxExec: async () => {
      if (fallbackManaged) {
        await fallbackManaged.afterSandboxExec();
        return;
      }
      if (scope && ctrl.sandboxEvicted) throw new AccessDeniedError("Computer access was revoked.");
      if (!ctrl.syncSession) return;
      await runSerializedPush(ctrl.syncSession, "push");
    },

    refreshFromRemote: async () => {
      if (fallbackManaged) {
        await fallbackManaged.refreshFromRemote();
        return;
      }
      const session = ctrl.syncSession;
      if (!session || ctrl.sandboxEvicted || !ctrl.ready) return;
      await assertAccess();
      if (!ctrl.ready || ctrl.syncSession !== session) return;
      const res = await session.refreshFromRemote();
      if (res.incomplete) throw Object.assign(new Error("Cloud file refresh incomplete."), { code: "sync_failed" });
      if (res.warnings.length > 0) {
        console.warn(`${logPrefix} refresh warnings`, res.warnings);
      }
    },

    holdLease: () => {
      if (fallbackManaged) return fallbackManaged.holdLease();
      if (scope && (ctrl.sandboxEvicted || ctrl.teardownPromise)) throw new Error("This computer lease has ended");
      ctrl.activeLeases += 1;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await releaseOneLease({ flushIfShared: false });
      };
    },

    forceKill: async () => {
      if (fallbackManaged) {
        await fallbackManaged.forceKill();
        return;
      }
      if (scope && ctrl.activeLeases > 1) return;
      await forceKill();
    },

    cleanup: async () => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        if (holderReleased) return;
        holderReleased = true;
        if (fallbackManaged) {
          await fallbackManaged.cleanup().catch(() => undefined);
          fallbackManaged = null;
        }
        await releaseOneLease({
          runIdToUnregister: holderId,
          flushIfShared: true,
        });
      })();
      return cleanupPromise;
    },
  };
}
