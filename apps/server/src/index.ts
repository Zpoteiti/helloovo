import { upgradeCloudHomes } from "./workspaces/upgrade-home.js";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { app } from "./app.js";
import { config } from "./config.js";
import { closeDb } from "./db/index.js";
import { runMigrations } from "./db/migrate.js";
import { initLangfuse, shutdownLangfuse } from "./observability/langfuse.js";
import { startCatalogRefreshTimer, stopCatalogRefreshTimer } from "./models/catalog.js";
import { syncGlobalFreeProviderFromEnv } from "./models/system-free.js";
import { startScheduler, stopScheduler } from "./scheduler/boss.js";
import { cloudMcpHub } from "./mcp/cloud-hub.js";
import { channelManager } from "./channels/manager.js";
import { drainComputerTerminals } from "./routes/computer.js";
import { interruptBackgroundTasksForShutdown, reapStaleBackgroundTasks } from "./agent/background-tasks.js";
import {
  interruptActiveRunsForShutdown,
  releaseOwnedRunLeases,
  reapStaleRuns,
} from "./agent/runtime.js";
import { createSandboxProvider } from "./agent/sandbox.js";
import { computerKey, checkMountAccess, type ComputerScope } from "./agent/computer-scope.js";
import { privateHome } from "./agent/computer-home.js";
import { invalidateSkillsIndex } from "./skills/registry.js";
import { SandboxSyncSession } from "./agent/sandbox-sync.js";
import {
  setBeforeIdleKillHook,
  setWarmSandboxIdleTtlSeconds,
  setWarmSandboxKiller,
  setSandboxSleep,
} from "./agent/sandbox-registry.js";
import {
  packDirtyWorkspacesOnIdle,
  resolveSandboxMountPlans,
} from "./agent/sandbox-sync.js";
import { listAccessibleWorkspacesForUser } from "./security/access.js";
import { reapStaleVoiceCalls } from "./voice/registry.js";
import { S3WorkspaceStorage, workspaceStorage } from "./storage/index.js";
import {
  closeRedis,
  hasAnyOtherAliveReplica,
  initRedis,
  withRedisLock,
} from "./infra/redis.js";
import { initClusterListeners } from "./infra/cluster.js";

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
if (nodeMajor < 24) {
  console.error(`helloovo requires Node.js >= 24 (found ${process.versions.node})`);
  process.exit(1);
}

try {
  await initRedis(config.redisUrl);
} catch (error) {
  console.error("[redis] initialization failed — refusing to start", error);
  process.exit(1);
}

const warmSandboxProvider = createSandboxProvider();
if (warmSandboxProvider.connect) {
  const connect = warmSandboxProvider.connect.bind(warmSandboxProvider);
  setWarmSandboxIdleTtlSeconds(warmSandboxProvider.warmTtlSeconds ?? 0);
  const control = warmSandboxProvider.control?.bind(warmSandboxProvider);
  setSandboxSleep(control, config.openSandbox?.sleepTtlSeconds);
  setWarmSandboxKiller(async (sandboxId, nodeId) => {
    if (control) return control("kill", sandboxId, nodeId);
    const handle = await connect(sandboxId, nodeId);
    try {
      await handle.kill();
    } finally {
      await handle.close().catch(() => undefined);
    }
  });
  const home = privateHome(workspaceStorage);
  setBeforeIdleKillHook(async (record, verify) => {
    if (!record.userId || record.mountedWorkspaceIds.length === 0) return "retire";
    const accessible = await listAccessibleWorkspacesForUser(record.userId);
    const mountedSet = new Set(record.mountedWorkspaceIds);
    const plans = resolveSandboxMountPlans(accessible.filter((ws) => mountedSet.has(ws.id)));
    if (!plans.length || plans.length !== mountedSet.size) return "retire";
    const root = plans.find(plan => plan.isDefault);
    const scope: ComputerScope | undefined = root && record.permissionMode ? {
      userId: record.userId, permissionMode: record.permissionMode, audience: "personal",
      workspaceId: root.workspaceId, workspacePrefix: root.storagePrefix, plans,
    } : undefined;
    if (scope && computerKey(scope) !== record.conversationId) return "retire";
    const handle = await connect(record.sandboxId, record.nodeId);
    try {
      if (scope) {
        const assertAccess = async () => { await verify(); await checkMountAccess(scope); };
        const sync = new SandboxSyncSession(handle, workspaceStorage, plans, {
          shareBaseline: true, userId: record.userId, assertAccess,
        });
        const pushed = await sync.pushAll();
        if (pushed.skillsChanged) await invalidateSkillsIndex(scope.userId, workspaceStorage, scope.workspacePrefix);
        if (pushed.incomplete) throw new Error("Idle computer still has unsaved changes");
        if (home?.current && !await home.current(handle, scope)) return "retire";
        try {
          await home?.checkpoint?.(handle, scope, verify);
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
          if (code !== "home_conflict" && code !== "home_quota") throw error;
          console.warn("[computer] retaining previous environment after failed idle checkpoint", code);
          return "retire";
        }
      }
      await packDirtyWorkspacesOnIdle(handle, workspaceStorage, plans);
    } finally {
      await handle.close().catch(() => undefined);
    }
  });
}

if (config.databaseUrl) {
  try {
    // Drizzle reads the latest migration before starting its transaction.
    // Booting several API replicas on an empty database must serialize that read too.
    await withRedisLock("ovo:db:migrate", async verify => {
      await runMigrations();
      await upgradeCloudHomes(verify);
    }, { renew: true, waitMs: 300_000 });
    console.log("[db] migrations applied");
    const freeStatus = await syncGlobalFreeProviderFromEnv();
    if (freeStatus.synced > 0) {
      const summary = config.freeModels
        .map((p) => `${p.provider}:[${p.models.map((m) => m.id).join(",")}]`)
        .join(", ");
      console.log(`[models] synced ${freeStatus.synced} global free provider(s): ${summary}`);
    }
    if (freeStatus.removed > 0) {
      console.log(`[models] removed ${freeStatus.removed} stale global free provider row(s)`);
    }
    const peerAlive = await hasAnyOtherAliveReplica();
    const reapedTasks = await reapStaleBackgroundTasks({ startup: !peerAlive }).catch(() => 0);
    if (reapedTasks > 0) {
      console.log(`[tasks] marked ${reapedTasks} orphaned background task(s) interrupted`);
    }
    const reapedVoice = await reapStaleVoiceCalls({ startup: !peerAlive }).catch(() => 0);
    if (reapedVoice > 0) {
      console.log(`[voice] marked ${reapedVoice} orphaned voice call(s) failed`);
    }
  } catch (error) {
    console.error("[db] migration failed — refusing to start", error);
    process.exit(1);
  }
}

// Listeners register DB-backed heartbeat work. A fresh install has no tables before migrations.
initClusterListeners();

if (workspaceStorage instanceof S3WorkspaceStorage) {
  await workspaceStorage.ensureBucketExists().catch((error) => {
    console.warn("[s3] bucket check failed on startup", error instanceof Error ? error.message : String(error));
  });
}

initLangfuse();
startCatalogRefreshTimer();

const wss = new WebSocketServer({ noServer: true });
const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
    websocket: { server: wss },
  },
  (info) => {
    console.log(
      `[server] listening on http://${info.address}:${info.port} (${config.nodeEnv})`,
    );
  },
);

void startScheduler().then((result) => {
  if (result.started) console.log("[scheduler] pg-boss started");
  else console.warn(`[scheduler] disabled: ${result.reason ?? "unknown"}`);
});

void channelManager
  .start()
  .catch((error) => {
    console.warn("[channels] startup skipped", error instanceof Error ? error.name : "error");
  })
  .finally(() => {
    if (config.databaseUrl) {
      void reapStaleRuns()
        .then((count) => {
          if (count > 0) console.log(`[runs] reaped/resumed ${count} interrupted run(s)`);
        })
        .catch(() => 0);
    }
  });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, shutting down`);
  const forceTimer = setTimeout(() => process.exit(1), 22_000);
  forceTimer.unref();
  // Stop accepting requests before aborting long-lived SSE producers. Waiting for
  // server.close first could prevent the very tasks keeping it open from stopping.
  const drained = new Promise<void>(resolve => server.close(() => resolve()));
  const forceHttp = setTimeout(() => {
    if ("closeAllConnections" in server) server.closeAllConnections();
    for (const client of wss.clients) client.terminate();
  }, 10_000);
  forceHttp.unref();
  let failed = false;
  const finish = async (jobs: Promise<unknown>[]) => {
    for (const result of await Promise.allSettled(jobs)) {
      if (result.status !== "rejected") continue;
      failed = true;
      console.warn("[server] shutdown step failed", result.reason instanceof Error ? result.reason.name : "unknown");
    }
  };
  stopCatalogRefreshTimer();
  const terminals = drainComputerTerminals();
  await finish([channelManager.stop(), stopScheduler(), interruptActiveRunsForShutdown(10_000),
    interruptBackgroundTasksForShutdown(), terminals]);
  for (const client of wss.clients) client.close(1012, "server_restart");
  await finish([drained, releaseOwnedRunLeases(), cloudMcpHub.closeAll()]);
  await finish([closeRedis(), closeDb(), shutdownLangfuse()]);
  clearTimeout(forceHttp);
  clearTimeout(forceTimer);
  process.exit(failed ? 1 : 0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
