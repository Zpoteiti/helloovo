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
import { reapStaleBackgroundTasks } from "./agent/background-tasks.js";
import {
  interruptActiveRunsForShutdown,
  releaseOwnedRunLeases,
  reapStaleRuns,
} from "./agent/runtime.js";
import { createSandboxProvider } from "./agent/sandbox.js";
import {
  setBeforeIdleKillHook,
  setWarmSandboxIdleTtlSeconds,
  setWarmSandboxKiller,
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
} from "./infra/redis.js";
import { initClusterListeners } from "./infra/cluster.js";

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
if (nodeMajor < 24) {
  console.error(`helloovo requires Node.js >= 24 (found ${process.versions.node})`);
  process.exit(1);
}

try {
  await initRedis(config.redisUrl);
  initClusterListeners();
} catch (error) {
  console.error("[redis] initialization failed — refusing to start", error);
  process.exit(1);
}

const warmSandboxProvider = createSandboxProvider();
if (warmSandboxProvider.connect) {
  const connect = warmSandboxProvider.connect.bind(warmSandboxProvider);
  setWarmSandboxIdleTtlSeconds(warmSandboxProvider.warmTtlSeconds ?? 0);
  setWarmSandboxKiller(async (sandboxId, nodeId) => {
    const handle = await connect(sandboxId, nodeId);
    try {
      await handle.kill();
    } finally {
      await handle.close().catch(() => undefined);
    }
  });
  setBeforeIdleKillHook(async (record) => {
    if (!record.userId || record.mountedWorkspaceIds.length === 0) return;
    const accessible = await listAccessibleWorkspacesForUser(record.userId);
    const mountedSet = new Set(record.mountedWorkspaceIds);
    const plans = resolveSandboxMountPlans(accessible.filter((ws) => mountedSet.has(ws.id)));
    if (plans.length === 0) return;
    const handle = await connect(record.sandboxId, record.nodeId);
    try {
      await packDirtyWorkspacesOnIdle(handle, workspaceStorage, plans);
    } finally {
      await handle.close().catch(() => undefined);
    }
  });
}

if (config.databaseUrl) {
  try {
    await runMigrations();
    console.log("[db] migrations applied");
    const freeStatus = await syncGlobalFreeProviderFromEnv();
    if (freeStatus === "synced" && config.freeModel) {
      console.log(
        `[models] global free provider synced (${config.freeModel.provider}/${config.freeModel.modelId})`,
      );
    } else if (freeStatus === "removed") {
      console.log("[models] global free provider disabled; removed row");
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
  const forceTimer = setTimeout(() => process.exit(1), 10_000);
  forceTimer.unref();
  try {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await interruptActiveRunsForShutdown(2_500).catch(() => undefined);
    await releaseOwnedRunLeases().catch(() => 0);
    await stopScheduler();
    stopCatalogRefreshTimer();
    await channelManager.stop();
    await cloudMcpHub.closeAll();
    await closeRedis().catch(() => undefined);
    await closeDb();
    await shutdownLangfuse();
  } catch (error) {
    console.error("[server] shutdown error", error);
  } finally {
    clearTimeout(forceTimer);
    process.exit(0);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
