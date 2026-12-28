import { initActiveRunsCluster } from "../agent/active-runs.js";
import { initApprovalsCluster } from "../agent/approvals.js";
import { initBackgroundTasksCluster } from "../agent/background-tasks.js";
import { initEventBusCluster } from "../agent/event-bus.js";
import { initSandboxRegistryCluster } from "../agent/sandbox-registry.js";
import { initChannelManagerCluster } from "../channels/manager.js";
import { initDeviceGatewayCluster } from "../mcp/device-gateway.js";
import { initSkillsCluster } from "../skills/registry.js";
import { initVoiceRegistryCluster } from "../voice/registry.js";

/**
 * Bind all cross-replica Pub/Sub and RPC handlers.
 * Safe to call repeatedly (each module unsubscribes any previous binding).
 */
export function initClusterListeners(): void {
  initEventBusCluster();
  initChannelManagerCluster();
  initDeviceGatewayCluster();
  initActiveRunsCluster();
  initBackgroundTasksCluster();
  initSandboxRegistryCluster();
  initApprovalsCluster();
  initSkillsCluster();
  initVoiceRegistryCluster();
}
